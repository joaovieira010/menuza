const { randomUUID } = require("node:crypto");
const express = require("express");
const { z } = require("zod");
const { rateLimit } = require("express-rate-limit");
const { parse } = require("../middlewares/validation");
const pool = require("../database/pool");
const env = require("../config/env");
const cloud = require("../services/whatsapp-cloud");
const queue = require("../services/whatsapp-queue");
const expenses = require("../services/expense-whatsapp");
const router = express.Router();

const tenant = (req) => req.user.estabelecimento_id;
const assetId = z.string().refine(cloud.id);
const conversationId = z
  .string()
  .refine(
    (id) => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n,
  );
const signup = z.object({
  waba: assetId,
  phone: assetId,
  code: z.string().min(1).max(4096),
  pin: z.string().regex(/^\d{6}$/),
});

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

const limited = (limit) =>
  rateLimit({
    windowMs: 60000,
    limit,
    keyGenerator: (req) => String(tenant(req)),
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { erro: "Muitas ações no WhatsApp. Aguarde um minuto." },
  });

async function getConnection(db, id, lock = false) {
  const {
    rows: [row],
  } = await db.query(
    "SELECT * FROM whatsapp_conexoes WHERE estabelecimento_id=$1" +
      (lock ? " FOR UPDATE" : ""),
    [id],
  );
  return row;
}

const mask = (value) => "•••• " + value.slice(-4);

function testSetup() {
  const {
    WHATSAPP_TEST_STORE_SLUG: slug,
    WHATSAPP_TEST_WABA_ID: waba,
    WHATSAPP_TEST_PHONE_ID: phone,
    WHATSAPP_TEST_ACCESS_TOKEN: token,
  } = process.env;
  if (!env.production && slug && cloud.id(waba) && cloud.id(phone) && token)
    return { slug, waba, phone, token };
}

async function testSetupFor(id) {
  const setup = testSetup();
  if (!setup) return null;
  const { rowCount } = await pool.query(
    "SELECT 1 FROM estabelecimentos WHERE id=$1 AND slug=$2",
    [id, setup.slug],
  );
  return rowCount ? setup : null;
}

router.get("/", async (req, res) => {
  const { ready, appId, configId, version, groqKey, model } = cloud.config();
  const connection = await getConnection(pool, tenant(req));
  const {
    rows: [waiting],
  } = await pool.query(
    `SELECT count(*)::int AS total FROM whatsapp_conversas
     WHERE estabelecimento_id=$1 AND versao=$2 AND estado='waiting_human'`,
    [tenant(req), connection?.versao || null],
  );
  const onboarding = ready && cloud.id(configId);
  res.json({
    estado: connection?.estado || (onboarding ? "not_connected" : "pending"),
    modo: connection?.modo || "off",
    numero: connection?.numero ? mask(connection.numero) : null,
    ultimoWebhook: connection?.ultimo_webhook_em || null,
    orientacoes: connection?.orientacoes || "",
    aguardando: waiting.total,
    iaDisponivel: Boolean(ready && groqKey && model),
    meta: onboarding ? { appId, configId, version } : null,
    teste: Boolean(ready && (await testSetupFor(tenant(req)))),
  });
});

async function connect(id, waba, phone, obtainToken, pin) {
  if (!cloud.config().ready)
    fail(503, "A configuração do WhatsApp está pendente.");
  const personal = expenses.config();
  if (personal.phone === phone || personal.waba === waba)
    fail(409, "Este WhatsApp está reservado para o Assistente de gastos da Menuza.");
  try {
    await queue.transaction(pool, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('menuza:whatsapp:' || $1, 0))",
        [String(id)],
      );
      const prior = await getConnection(client, id, true);
      const version =
        prior?.waba_id === waba && prior?.phone_number_id === phone
          ? prior.versao
          : randomUUID();
      // Reservar os ativos antes de qualquer operação de escrita na Meta.
      await client.query(
        `INSERT INTO whatsapp_conexoes(estabelecimento_id,waba_id,phone_number_id,numero,versao,estado)
         VALUES($1,$2,$3,'',$4,'disconnected')
         ON CONFLICT(estabelecimento_id) DO UPDATE SET waba_id=EXCLUDED.waba_id,
           phone_number_id=EXCLUDED.phone_number_id, versao=EXCLUDED.versao, estado='disconnected',
          modo='off', credencial=NULL, ultimo_webhook_em=NULL,
          revisao_ia=whatsapp_conexoes.revisao_ia+1`,
        [id, waba, phone, version],
      );
      const token = await obtainToken();
      const number = await cloud.ownedNumber(token, waba, phone);
      if (
        !(await cloud.graph(waba + "/subscribed_apps", { token, body: {} }))
          .success
      )
        throw new cloud.MetaError(400);
      if (number.status !== "CONNECTED") {
        if (
          !pin ||
          !(
            await cloud.graph(phone + "/register", {
              token,
              body: { messaging_product: "whatsapp", pin },
            })
          ).success
        )
          throw new cloud.MetaError(400);
      }
      const cred = cloud.seal(
        token,
        cloud.scope({
          estabelecimento_id: id,
          waba_id: waba,
          phone_number_id: phone,
          versao: version,
        }),
      );
      await client.query(
        `UPDATE whatsapp_conexoes SET estado='connected', numero=$2, credencial=$3,
           conectado_em=clock_timestamp() WHERE estabelecimento_id=$1`,
        [id, number.display_phone_number.slice(0, 32), cred],
      );
      await cancel(client, id);
      await client.query(
        "UPDATE whatsapp_conversas SET revisao=revisao+1 WHERE estabelecimento_id=$1 AND versao=$2",
        [id, version],
      );
    });
  } catch (error) {
    if (error.code === "23505")
      fail(409, "Esse ativo do WhatsApp já está vinculado.");
    if (
      error instanceof cloud.MetaError ||
      ["TimeoutError", "TypeError", "SyntaxError"].includes(error.name)
    )
      fail(
        502,
        "Não foi possível conectar. Confira a conta, as permissões da Meta e o PIN do número.",
      );
    throw error;
  }
}

router.post("/conectar", limited(5), async (req, res) => {
  const { waba, phone, code, pin } = parse(signup, req.body);
  if (!cloud.id(cloud.config().configId))
    fail(503, "Configure o Embedded Signup da Meta.");
  await connect(
    tenant(req),
    waba,
    phone,
    () => cloud.exchangeCode(code, waba),
    pin,
  );
  res.json({ ok: true });
});

router.post("/conectar-teste", limited(5), async (req, res) => {
  const setup = await testSetupFor(tenant(req));
  if (!setup) fail(404, "Conexão de teste indisponível.");
  await connect(tenant(req), setup.waba, setup.phone, () => setup.token);
  res.json({ ok: true });
});

async function cancel(db, id, conversation = null, includeHuman = true) {
  await db.query(
    `UPDATE whatsapp_mensagens SET estado='skipped'
     WHERE estabelecimento_id=$1 AND ($2::bigint IS NULL OR conversa_id=$2)
       AND estado IN ('queued','preparing') AND ($3 OR tipo <> 'human')`,
    [id, conversation, includeHuman],
  );
}

router.patch("/modo", async (req, res) => {
  const { modo } = parse(
    z.object({ modo: z.enum(["on", "off", "paused"]) }),
    req.body,
  );
  const { ready, groqKey, model } = cloud.config();
  if (modo === "on" && !(ready && groqKey && model))
    fail(503, "Configure o provedor de IA no servidor.");
  await queue.transaction(pool, async (client) => {
    const connection = await getConnection(client, tenant(req), true);
    if (connection?.estado !== "connected")
      fail(409, "Conecte o WhatsApp primeiro.");
    if (connection.modo === modo) return;
    await client.query(
      "UPDATE whatsapp_conexoes SET modo=$2, revisao_ia=revisao_ia+1 WHERE estabelecimento_id=$1",
      [tenant(req), modo],
    );
    if (modo !== "on") await cancel(client, tenant(req), null, false);
  });
  res.json({ ok: true });
});

router.put("/orientacoes", async (req, res) => {
  const { orientacoes } = parse(
    z.object({
      orientacoes: z
        .string()
        .trim()
        .max(1000)
        .refine((value) => !value.includes("\0")),
    }),
    req.body,
  );
  const update = await pool.query(
    "UPDATE whatsapp_conexoes SET orientacoes=$2 WHERE estabelecimento_id=$1",
    [tenant(req), orientacoes],
  );
  if (!update.rowCount) fail(409, "Conecte o WhatsApp primeiro.");
  res.json({ ok: true });
});

router.delete("/conexao", async (req, res) => {
  await queue.transaction(pool, async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('menuza:whatsapp:' || $1, 0))",
      [String(tenant(req))],
    );
    await client.query(
      "UPDATE whatsapp_conexoes SET estado='disconnected', modo='off', credencial=NULL, revisao_ia=revisao_ia+1 WHERE estabelecimento_id=$1",
      [tenant(req)],
    );
    await cancel(client, tenant(req));
  });
  res.json({ ok: true });
});

router.get("/conversas", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id,c.contato,c.estado,c.ultima_entrada FROM whatsapp_conversas c
     JOIN whatsapp_conexoes n ON n.estabelecimento_id=c.estabelecimento_id AND n.versao=c.versao
     WHERE c.estabelecimento_id=$1 ORDER BY (c.estado='waiting_human') DESC, c.ultima_entrada DESC
     LIMIT 50`,
    [tenant(req)],
  );
  res.json(rows.map((row) => ({ ...row, contato: mask(row.contato) })));
});

async function findConversation(db, req, lock = false) {
  const id = parse(conversationId, req.params.id);
  const connection = await getConnection(db, tenant(req), lock);
  const {
    rows: [conversation],
  } = await db.query(
    `SELECT * FROM whatsapp_conversas WHERE estabelecimento_id=$1 AND id=$2 AND versao=$3${lock ? " FOR UPDATE" : ""}`,
    [tenant(req), id, connection?.versao || null],
  );
  if (!conversation) fail(404, "Conversa não encontrada.");
  return { connection, conversation };
}

router.get("/conversas/:id", async (req, res) => {
  const { connection, conversation } = await findConversation(pool, req);
  const { rows } = await pool.query(
    `SELECT tipo, entrada, resposta, estado, entrega, criado_em FROM whatsapp_mensagens
     WHERE estabelecimento_id=$1 AND conversa_id=$2 ORDER BY id DESC LIMIT 50`,
    [tenant(req), conversation.id],
  );
  res.json({
    mensagens: rows.reverse(),
    estado: conversation.estado,
    podeResponder:
      cloud.config().ready &&
      connection.estado === "connected" &&
      conversation.estado === "human_takeover" &&
      Date.now() - conversation.ultima_entrada.getTime() < 86400000,
  });
});

router.patch("/conversas/:id", async (req, res) => {
  const { estado } = parse(
    z.object({ estado: z.enum(["ai_active", "human_takeover"]) }),
    req.body,
  );
  await queue.transaction(pool, async (client) => {
    const { conversation } = await findConversation(client, req, true);
    if (conversation.estado === "opted_out")
      fail(409, "O cliente pediu para não receber mensagens.");
    if (conversation.estado === estado) return;
    await client.query(
      "UPDATE whatsapp_conversas SET estado=$2, revisao=revisao+1 WHERE id=$1",
      [conversation.id, estado],
    );
    await cancel(client, tenant(req), conversation.id);
  });
  res.json({ ok: true });
});

router.post("/conversas/:id/respostas", limited(20), async (req, res) => {
  const { texto, chave } = parse(
    z.object({
      texto: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .refine((value) => !value.includes("\0")),
      chave: z.uuid(),
    }),
    req.body,
  );
  await queue.transaction(pool, async (client) => {
    const { connection, conversation } = await findConversation(
      client,
      req,
      true,
    );
    if (
      !cloud.config().ready ||
      connection.estado !== "connected" ||
      conversation.estado !== "human_takeover"
    )
      fail(409, "Conecte o WhatsApp e assuma esta conversa para responder.");
    if (Date.now() - conversation.ultima_entrada.getTime() >= 86400000)
      fail(
        409,
        "A janela de 24 horas terminou. Aguarde uma nova mensagem do cliente.",
      );
    await queue.enqueueHuman(client, conversation, texto, chave);
  });
  queue.wake();
  res.status(202).json({ ok: true });
});

module.exports = router;
