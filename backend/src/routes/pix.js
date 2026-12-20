const { Router } = require("express");
const { randomBytes } = require("node:crypto");
const { rateLimit } = require("express-rate-limit");
const { z } = require("zod");
const pool = require("../database/pool");
const env = require("../config/env");
const { parse } = require("../middlewares/validation");
const { assertAccess, fail } = require("../services/billing");
const mp = require("../services/mercado-pago");

const admin = Router(),
  callbacks = Router(),
  publicPix = Router({ mergeParams: true });
const cookieName = "menuza_mp_state";
const cookie = {
  path: "/api/mercado-pago/retorno",
  httpOnly: true,
  sameSite: "lax",
  secure: env.production,
};
const statuses = new Set([
  "pending",
  "in_process",
  "in_mediation",
  "approved",
  "rejected",
  "cancelled",
  "refunded",
  "charged_back",
]);
const limited = rateLimit({
  windowMs: 60000,
  limit: 40,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { erro: "Aguarde antes de tentar de novo." },
});

async function transact(work) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

async function availableForTenant(config, tenant) {
  if (!config.ready || config.live) return config.ready;
  const {
    rows: [store],
  } = await pool.query("SELECT slug FROM estabelecimentos WHERE id=$1", [
    tenant,
  ]);
  return mp.availableForStore(config, store?.slug);
}

admin.get("/", async (req, res) => {
  const config = mp.config();
  const {
    rows: [link],
  } = await pool.query(
    "SELECT ativo FROM mercado_pago_lojas WHERE estabelecimento_id=$1 AND producao=$2",
    [req.user.estabelecimento_id, config.live],
  );
  res.json({
    disponivel: await availableForTenant(config, req.user.estabelecimento_id),
    teste: !config.live,
    conectada: Boolean(link),
    ativa: link?.ativo ?? false,
    comissao_bps: config.live ? config.fee : 0,
  });
});

admin.post("/conectar", limited, async (req, res) => {
  const settings = mp.config();
  if (!(await availableForTenant(settings, req.user.estabelecimento_id)))
    fail("A configuração do Mercado Pago está pendente.", 503);
  const state = randomBytes(32).toString("base64url"),
    verifier = randomBytes(48).toString("base64url");
  await pool.query(
    `INSERT INTO mercado_pago_oauth(estabelecimento_id,sessao_id,estado_hash,verificador,expira_em)
     VALUES($1,$2,$3,$4,now()+interval '10 minutes') ON CONFLICT(estabelecimento_id) DO UPDATE SET
     sessao_id=EXCLUDED.sessao_id,estado_hash=EXCLUDED.estado_hash,verificador=EXCLUDED.verificador,expira_em=EXCLUDED.expira_em`,
    [req.user.estabelecimento_id, req.sessionId, mp.digest(state), verifier],
  );
  const url = new URL("https://auth.mercadopago.com/authorization");
  url.search = new URLSearchParams({
    client_id: settings.client,
    response_type: "code",
    platform_id: "mp",
    state,
    redirect_uri: settings.callback,
    code_challenge: mp.digest(verifier, "base64url"),
    code_challenge_method: "S256",
  });
  res
    .cookie(cookieName, state, { ...cookie, maxAge: 600000 })
    .json({ url: url.href });
});

callbacks.get("/retorno", limited, async (req, res) => {
  const config = mp.config();
  const { state, code } = req.query;
  res.clearCookie(cookieName, cookie);
  let etapa = "retorno";
  try {
    if (
      !config.ready ||
      typeof state !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/.test(state) ||
      state !== req.cookies[cookieName] ||
      typeof code !== "string" ||
      !code ||
      code.length > 1000
    )
      fail("A autorização expirou ou foi cancelada.", 400);
    etapa = "sessao";
    const {
      rows: [attempt],
    } = await pool.query(
      `DELETE FROM mercado_pago_oauth o USING sessoes s, usuarios u
       WHERE o.estado_hash=$1 AND o.expira_em>now() AND o.sessao_id=s.id AND s.expira_em>now()
       AND s.usuario_id=u.id AND u.estabelecimento_id=o.estabelecimento_id AND u.ativo AND u.papel='STORE_ADMIN'
       RETURNING o.estabelecimento_id,o.verificador`,
      [mp.digest(state)],
    );
    if (!attempt) fail("Vínculo expirado.", 400);
    const tid = attempt.estabelecimento_id;
    if (!(await availableForTenant(config, tid)))
      fail("A configuração do Mercado Pago está pendente.", 503);
    await assertAccess(pool, tid);
    etapa = "token";
    const token = await mp.oauth({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.callback,
      code_verifier: attempt.verificador,
    });
    etapa = "vinculo";
    await transact(async (db) => {
      await db.query("SELECT id FROM estabelecimentos WHERE id=$1 FOR UPDATE", [
        tid,
      ]);
      await assertAccess(db, tid);
      const {
        rows: [prior],
      } = await db.query(
        "SELECT vendedor_id,producao FROM mercado_pago_lojas WHERE estabelecimento_id=$1",
        [tid],
      );
      if (
        prior &&
        (prior.vendedor_id !== String(token.user_id) ||
          prior.producao !== config.live)
      ) {
        const used = await db.query(
          "SELECT 1 FROM pix_pagamentos WHERE estabelecimento_id=$1 LIMIT 1",
          [tid],
        );
        if (used.rowCount)
          fail(
            "Para preservar a conciliação, esta loja deve renovar a mesma conta e ambiente.",
            409,
          );
      }
      await db.query(
        `INSERT INTO mercado_pago_lojas(estabelecimento_id,vendedor_id,credenciais,expira_em,producao)
         VALUES($1,$2,$3,now()+$4::int*interval '1 second',$5)
         ON CONFLICT(estabelecimento_id) DO UPDATE SET vendedor_id=EXCLUDED.vendedor_id, credenciais=EXCLUDED.credenciais,
          expira_em=EXCLUDED.expira_em, producao=EXCLUDED.producao, ativo=false`,
        [
          tid,
          String(token.user_id),
          mp.pack(token, tid),
          token.expires_in,
          config.live,
        ],
      );
    });
    res.redirect(303, "/admin?pix=conectado");
  } catch (error) {
    console.warn("Vínculo do Mercado Pago interrompido", {
      etapa,
      status: Number.isInteger(error.status) ? error.status : 500,
    });
    res.redirect(303, "/admin?pix=erro");
  }
});

admin.patch("/", async (req, res) => {
  const ativa = parse(z.boolean(), req.body?.ativa);
  const config = mp.config();
  if (ativa && !(await availableForTenant(config, req.user.estabelecimento_id)))
    fail("A configuração do Mercado Pago está pendente.", 503);
  const updated = await pool.query(
    "UPDATE mercado_pago_lojas SET ativo=$2 WHERE estabelecimento_id=$1 AND producao=$3",
    [req.user.estabelecimento_id, ativa, config.live],
  );
  if (!updated.rowCount) fail("Conecte o Mercado Pago da loja primeiro.", 409);
  res.json({ ativa });
});

const validUuid = (value) => z.uuid().safeParse(value).success;
function paymentStatus(row) {
  return {
    estado:
      row.estado === "pendente" && row.expira_em < new Date()
        ? "expirado"
        : row.estado,
    qr: row.qr_codigo,
    imagem: row.qr_imagem,
    expira_em: row.expira_em,
    teste: !row.producao,
  };
}

async function load(db, reference) {
  return (
    await db.query("SELECT * FROM pix_pagamentos WHERE referencia=$1", [
      reference,
    ])
  ).rows[0];
}

async function reconcile(db, row, payment) {
  if (
    !mp.validId(payment.id) ||
    payment.external_reference !== row.referencia ||
    String(payment.collector_id) !== row.vendedor_id ||
    payment.currency_id !== "BRL" ||
    payment.payment_method_id !== "pix" ||
    typeof payment.transaction_amount !== "number" ||
    Math.round(payment.transaction_amount * 100) !== row.valor ||
    payment.live_mode !== row.producao ||
    (row.provedor_id && row.provedor_id !== String(payment.id))
  )
    return null;
  const updatedAt = new Date(payment.date_last_updated);
  if (!statuses.has(payment.status) || Number.isNaN(updatedAt.getTime()))
    return null;
  const details = payment.point_of_interaction?.transaction_data;
  const qr =
    typeof details?.qr_code === "string" && details.qr_code.length <= 4096
      ? details.qr_code
      : null;
  const image = /^iVBORw0KGgo[A-Za-z0-9+/=]{1,64000}$/.test(
    details?.qr_code_base64 || "",
  )
    ? details.qr_code_base64
    : null;
  const status = ["pending", "in_process", "in_mediation"].includes(
    payment.status,
  )
    ? "pendente"
    : payment.status;
  const {
    rows: [fresh],
  } = await db.query(
    `UPDATE pix_pagamentos SET provedor_id=$2,estado=$3,qr_codigo=COALESCE($4,qr_codigo),
       qr_imagem=COALESCE($5,qr_imagem),atualizado_provedor_em=$6,
       pago_em=CASE WHEN $3='approved' THEN COALESCE(pago_em,$6) ELSE pago_em END
     WHERE referencia=$1 AND (atualizado_provedor_em IS NULL OR atualizado_provedor_em<$6)
       AND (pago_em IS NULL OR $3 NOT IN ('pendente','rejected','cancelled')) RETURNING *`,
    [row.referencia, String(payment.id), status, qr, image, updatedAt],
  );
  if (fresh?.estado === "approved" && !row.pago_em && row.producao) {
    await db.query(
      `INSERT INTO impressao_fila(estabelecimento_id,pedido_id) SELECT $1,$2
       WHERE EXISTS (SELECT 1 FROM impressao_estacoes WHERE estabelecimento_id=$1 AND ativa) ON CONFLICT DO NOTHING`,
      [row.estabelecimento_id, row.pedido_id],
    );
  }
  return fresh || load(db, row.referencia);
}

async function start(reference, buyer) {
  const config = mp.config();
  if (!config.ready) fail("Pix online indisponível.", 503);
  return transact(async (db) => {
    const row = await load(db, reference);
    if (!row) fail("Pix do pedido não encontrado.", 404);
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('menuza:pix:' || $1,0))",
      [reference],
    );
    const fresh = await load(db, reference);
    if (fresh.provedor_id) return paymentStatus(fresh);
    if (fresh.expira_em.getTime() < Date.now() + 30 * 60000)
      return { ...paymentStatus(fresh), estado: "expirado" };
    const token = await mp.access(
      db,
      fresh.estabelecimento_id,
      fresh.vendedor_id,
    );
    const payment = await mp.request("/v1/payments", {
      token,
      idempotency: reference,
      body: {
        transaction_amount: fresh.valor / 100,
        payment_method_id: "pix",
        description: "Pedido Menuza",
        external_reference: reference,
        date_of_expiration: fresh.expira_em.toISOString(),
        ...(fresh.comissao > 0 && { application_fee: fresh.comissao / 100 }),
        payer: {
          email: buyer.email,
          identification: { type: "CPF", number: buyer.cpf },
        },
      },
    });
    const verified = await reconcile(db, fresh, payment);
    if (!verified) fail("Os dados do Pix não correspondem ao pedido.", 502);
    return paymentStatus(verified);
  });
}

publicPix.post("/status", limited, async (req, res) => {
  const reference = parse(z.uuid(), req.body?.referencia);
  const {
    rows: [row],
  } = await pool.query(
    "SELECT x.* FROM pix_pagamentos x JOIN estabelecimentos l ON l.id=x.estabelecimento_id WHERE x.referencia=$1 AND l.slug=$2",
    [reference, req.params.slug],
  );
  if (!row) fail("Pix não encontrado.", 404);
  res.json(paymentStatus(row));
});

callbacks.post("/webhook", async (req, res) => {
  const paymentId = req.query["data.id"];
  if (
    typeof paymentId !== "string" ||
    !mp.validId(paymentId) ||
    !mp.signed(req, paymentId)
  )
    return res.sendStatus(401);
  const config = mp.config();
  if (!config.ready) return res.sendStatus(503);
  if (req.body?.type !== "payment") return res.sendStatus(200);
  await transact(async (db) => {
    const provider = await db.query(
      "SELECT estabelecimento_id,vendedor_id FROM mercado_pago_lojas WHERE vendedor_id=$1 AND producao=$2",
      [String(req.body.user_id), config.live],
    );
    const device = provider.rows[0];
    if (!device) return;
    const token = await mp.access(
      db,
      device.estabelecimento_id,
      device.vendedor_id,
    );
    const payment = await mp.request(`/v1/payments/${paymentId}`, { token });
    if (
      String(payment.id) !== paymentId ||
      !validUuid(payment.external_reference)
    )
      return;
    const {
      rows: [row],
    } = await db.query(
      "SELECT * FROM pix_pagamentos WHERE referencia=$1 AND estabelecimento_id=$2 FOR UPDATE",
      [payment.external_reference, device.estabelecimento_id],
    );
    if (row) await reconcile(db, row, payment);
  });
  res.sendStatus(200);
});

module.exports = { admin, callbacks, publicPix, start };
