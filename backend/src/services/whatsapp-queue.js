const pool = require("../database/pool");
const billing = require("./billing");
const cloud = require("./whatsapp-cloud");
const assistant = require("./whatsapp-assistant");
const expenses = require("./expense-whatsapp");

async function transaction(db, work) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function allowed(db, tenant) {
  try {
    await billing.assertAccess(db, tenant);
    return true;
  } catch (error) {
    if (error.status === 423) return false;
    throw error;
  }
}

const list = (value) => (Array.isArray(value) ? value : []);
const wamid = (value) =>
  typeof value === "string" && /^wamid\.[\w+/=-]{1,249}$/.test(value);
const ref = (version, jobId) => version + ":" + jobId;
const normalize = (text) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
const stops =
  /^(stop|unsubscribe|parar|sair|cancelar inscricao|baja)[.! ]*$|\b(pare de (me )?(enviar|mandar)|nao (quero|desejo) (mais )?(receber|ser contatad[oa])|stop (sending|messaging|contacting)|no (me )?(envie|mande|escriba) mas)\b/;
const resumes =
  /^(voltar a receber mensagens|quero voltar a receber mensagens|resume messages|reanudar mensajes)[.! ]*$/;

async function recordMessage(db, connection, message) {
  if (
    !wamid(message?.id) ||
    !cloud.id(message.from) ||
    !/^\d{10}$/.test(message.timestamp)
  )
    return;
  const timestamp = Number(message.timestamp) * 1000;
  if (
    timestamp > Date.now() + 5 * 60 * 1000 ||
    timestamp < Date.now() - 7 * 86400000
  )
    return;
  const time = new Date(Math.min(timestamp, Date.now()));
  if (timestamp < Math.floor(connection.conectado_em.getTime() / 1000) * 1000)
    return;
  const tenant = connection.estabelecimento_id;
  const seen = await db.query(
    "SELECT 1 FROM whatsapp_mensagens WHERE estabelecimento_id=$1 AND meta_id=$2",
    [tenant, message.id],
  );
  if (seen.rowCount) return;
  const {
    rows: [conversation],
  } = await db.query(
    `INSERT INTO whatsapp_conversas(estabelecimento_id,versao,contato,ultima_entrada)
     VALUES($1,$2,$3,$4) ON CONFLICT(estabelecimento_id,versao,contato) DO UPDATE
     SET ultima_entrada=GREATEST(whatsapp_conversas.ultima_entrada, EXCLUDED.ultima_entrada)
     RETURNING id, estado, revisao`,
    [tenant, connection.versao, message.from, time],
  );
  const text =
    message.type === "text" &&
    typeof message.text?.body === "string" &&
    message.text.body.trim().slice(0, 2000).replaceAll("\0", "");
  const kind = text ? "text" : "unsupported";
  const preference = text && normalize(text);
  if (
    preference &&
    (stops.test(preference) ||
      (conversation.estado === "opted_out" && resumes.test(preference)))
  ) {
    conversation.estado = stops.test(preference) ? "opted_out" : "ai_active";
    conversation.revisao += 1;
    await db.query(
      "UPDATE whatsapp_conversas SET estado=$2, revisao=$3 WHERE id=$1",
      [conversation.id, conversation.estado, conversation.revisao],
    );
  }
  const automatic =
    connection.modo === "on" &&
    conversation.estado === "ai_active" &&
    !resumes.test(preference || "") &&
    time.getTime() > Date.now() - 86400000;
  let queue = false;
  if (automatic) {
    const {
      rows: [limits],
    } = await db.query(
      `SELECT count(*) AS loja, count(*) FILTER (WHERE conversa_id=$2) AS conversa
       FROM whatsapp_mensagens WHERE estabelecimento_id=$1 AND estado <> 'skipped'
         AND tipo <> 'human' AND criado_em > now()-interval '1 hour'`,
      [tenant, conversation.id],
    );
    queue = Number(limits.loja) < 100 && Number(limits.conversa) < 12;
    if (!queue)
      await db.query(
        "UPDATE whatsapp_conversas SET estado='waiting_human', revisao=revisao+1 WHERE id=$1",
        [conversation.id],
      );
  }
  await db.query(
    `INSERT INTO whatsapp_mensagens
     (estabelecimento_id,conversa_id,meta_id,tipo,entrada,estado,revisao,prazo,revisao_ia)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::timestamptz+interval '24 hours',$9)
     ON CONFLICT(estabelecimento_id,meta_id) DO NOTHING`,
    [
      tenant,
      conversation.id,
      message.id,
      kind,
      text || null,
      queue ? "queued" : "skipped",
      conversation.revisao,
      time,
      connection.revisao_ia,
    ],
  );
}

async function recordStatus(db, connection, status) {
  if (
    !wamid(status?.id) ||
    !["sent", "delivered", "read", "failed"].includes(status.status)
  )
    return;
  const prefix = connection.versao + ":";
  const callback = status.biz_opaque_callback_data;
  const job =
    typeof callback === "string" && callback.startsWith(prefix)
      ? callback.slice(prefix.length)
      : "";
  await db.query(
    `UPDATE whatsapp_mensagens m SET
       saida_meta_id=COALESCE(m.saida_meta_id,$2),
       estado=CASE WHEN $4='failed' THEN 'failed' ELSE 'sent' END,
       entrega=$4
     FROM whatsapp_conversas c
     WHERE m.estabelecimento_id=$1 AND c.id=m.conversa_id AND c.versao=$5
       AND (m.saida_meta_id=$2 OR (m.id::text=$3 AND m.saida_meta_id IS NULL
         AND c.contato=$6 AND m.estado IN ('sending','uncertain','failed')))
       AND CASE m.entrega WHEN 'read' THEN 4 WHEN 'delivered' THEN 3
         WHEN 'failed' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END <
         CASE $4 WHEN 'read' THEN 4 WHEN 'delivered' THEN 3 WHEN 'failed' THEN 2 ELSE 1 END`,
    [
      connection.estabelecimento_id,
      status.id,
      job,
      status.status,
      connection.versao,
      status.recipient_id || "",
    ],
  );
}

async function ingest(payload, db = pool) {
  if (payload?.object !== "whatsapp_business_account") return;
  for (const entry of list(payload.entry)) {
    for (const change of list(entry?.changes)) {
      const value = change?.value;
      if (!value) continue;
      if (change.field === "account_update") {
        const waba = value.waba_info?.waba_id || entry.id;
        const uninstall =
          value.event === "PARTNER_APP_UNINSTALLED" &&
          value.waba_info?.partner_app_id === cloud.config().appId;
        if (
          cloud.id(waba) &&
          (uninstall ||
            value.event === "PARTNER_REMOVED" ||
            value.event === "ACCOUNT_DELETED")
        ) {
          await db.query(
            `UPDATE whatsapp_conexoes SET estado='disconnected', modo='off', credencial=NULL
             WHERE waba_id=$1 AND conectado_em <= to_timestamp($2::double precision)`,
            [waba, /^\d{10}$/.test(entry.time) ? Number(entry.time) + 1 : 0],
          );
        }
        continue;
      }
      const phone = value.metadata?.phone_number_id;
      const personal = expenses.config();
      if (
        personal.pilot &&
        change.field === "messages" &&
        ((cloud.id(personal.waba) && personal.waba === entry.id) ||
          (cloud.id(personal.phone) && personal.phone === phone)) &&
        (personal.waba !== entry.id ||
          personal.phone !== phone ||
          value.messaging_product !== "whatsapp")
      )
        console.warn("gastos.whatsapp_rota_incompativel");
      if (
        change.field !== "messages" ||
        value.messaging_product !== "whatsapp" ||
        !cloud.id(phone) ||
        !cloud.id(entry.id)
      )
        continue;
      await transaction(db, async (client) => {
        const {
          rows: [connection],
        } = await client.query(
          `SELECT * FROM whatsapp_conexoes
           WHERE phone_number_id=$1 AND waba_id=$2 AND estado='connected' FOR UPDATE`,
          [phone, entry.id],
        );
        const messages = list(value.messages)
          .filter(Boolean)
          .slice()
          .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
        if (!connection) {
          if (personal.phone === phone && personal.waba === entry.id) {
            const statuses = list(value.statuses);
            if (personal.pilot)
              console.info("gastos.whatsapp_webhook", {
                ativo: personal.enabled,
                mensagens: messages.length,
                avisos: statuses.length,
              });
            const conflicting = await client.query(
              "SELECT 1 FROM whatsapp_conexoes WHERE phone_number_id=$1 OR waba_id=$2",
              [phone, entry.id],
            );
            if (!conflicting.rowCount) {
              await expenses.recordDelivery(client, statuses, personal);
              if (personal.enabled)
                await expenses.ingest(client, messages, personal);
            }
          }
          return;
        }
        if (!(await allowed(client, connection.estabelecimento_id))) return;
        await client.query(
          "UPDATE whatsapp_conexoes SET ultimo_webhook_em=clock_timestamp() WHERE estabelecimento_id=$1",
          [connection.estabelecimento_id],
        );
        for (const status of list(value.statuses))
          await recordStatus(client, connection, status);
        for (const message of messages)
          await recordMessage(client, connection, message);
      });
    }
  }
}

async function claim(db) {
  // Vale também após reinício. Um envio iniciado e sem confirmação nunca volta à fila.
  await db.query(
    `UPDATE whatsapp_mensagens SET estado=CASE estado WHEN 'sending' THEN 'uncertain' ELSE 'failed' END
     WHERE disponivel_em <= now() AND (estado='sending' OR (estado='preparing' AND tentativas>=3))`,
  );
  const {
    rows: [job],
  } = await db.query(
    `WITH next AS (
       SELECT m.id FROM whatsapp_mensagens m
       WHERE m.estado IN ('queued','preparing') AND m.disponivel_em<=now()
         AND NOT EXISTS (SELECT 1 FROM whatsapp_mensagens p WHERE p.conversa_id=m.conversa_id
           AND p.id<m.id AND p.estado IN ('queued','preparing','sending'))
       ORDER BY m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
     )
     UPDATE whatsapp_mensagens m SET estado='preparing', tentativas=tentativas+1,
       disponivel_em=now()+interval '60 seconds'
     FROM next WHERE m.id=next.id RETURNING m.*`,
  );
  return job;
}

async function context(db, job, lock = false) {
  const {
    rows: [connection],
  } = await db.query(
    "SELECT * FROM whatsapp_conexoes WHERE estabelecimento_id=$1" +
      (lock ? " FOR UPDATE" : ""),
    [job.estabelecimento_id],
  );
  const {
    rows: [conversation],
  } = await db.query(
    "SELECT * FROM whatsapp_conversas WHERE estabelecimento_id=$1 AND id=$2" +
      (lock ? " FOR UPDATE" : ""),
    [job.estabelecimento_id, job.conversa_id],
  );
  if (
    connection?.estado !== "connected" ||
    conversation?.versao !== connection.versao ||
    conversation.revisao !== job.revisao ||
    (job.tipo === "human"
      ? conversation.estado !== "human_takeover"
      : connection.modo !== "on" ||
        conversation.estado !== "ai_active" ||
        connection.revisao_ia !== job.revisao_ia) ||
    job.prazo.getTime() <= Date.now() ||
    !(await allowed(db, job.estabelecimento_id))
  )
    return null;
  return { connection, conversation };
}

async function finish(db, job, from, state, delay = 0) {
  await db.query(
    `UPDATE whatsapp_mensagens SET estado=$4, disponivel_em=now()+$5::int*interval '1 second'
     WHERE id=$1 AND tentativas=$2 AND estado=$3`,
    [job.id, job.tentativas, from, state, delay],
  );
}

async function processOne(
  db = pool,
  { answer = assistant.respond, send = cloud.sendText } = {},
) {
  const job = await claim(db);
  if (!job) return false;
  const active = await context(db, job);
  if (!active) {
    await finish(db, job, "preparing", "skipped");
    return true;
  }
  let result = { text: job.resposta, handoff: job.encaminhar };
  if (!job.resposta) {
    try {
      const {
        rows: [shop],
      } = await db.query("SELECT * FROM estabelecimentos WHERE id=$1", [
        job.estabelecimento_id,
      ]);
      result = await answer(
        db,
        shop,
        job,
        undefined,
        active.connection.orientacoes,
      );
    } catch {
      console.warn("whatsapp.assistant_failed");
      if (job.tentativas < 3) {
        await finish(
          db,
          job,
          "preparing",
          "queued",
          10 * 2 ** (job.tentativas - 1),
        );
        return true;
      }
      result = assistant.fallback();
    }
  }
  // Registrar a intenção de envio antes de fazer a chamada externa.
  const reserved = await db.query(
    `UPDATE whatsapp_mensagens SET estado='sending', resposta=$3,
       encaminhar=$4, disponivel_em=now()+interval '60 seconds'
     WHERE id=$1 AND tentativas=$2 AND estado='preparing'`,
    [job.id, job.tentativas, result.text, Boolean(result.handoff)],
  );
  if (!reserved.rowCount) return true;

  await transaction(db, async (client) => {
    const active = await context(client, job, true);
    if (!active) return finish(client, job, "sending", "skipped");
    const {
      rows: [current],
    } = await client.query(
      "SELECT estado,tentativas FROM whatsapp_mensagens WHERE id=$1 FOR UPDATE",
      [job.id],
    );
    if (current?.estado !== "sending" || current.tentativas !== job.tentativas)
      return;
    const { connection, conversation } = active;
    let messageId;
    try {
      messageId = await send(
        connection,
        conversation.contato,
        result.text,
        ref(connection.versao, job.id),
      );
    } catch (error) {
      console.warn("whatsapp.cloud_send_failed");
      // Uma rejeição explícita por limite pode ser repetida. Timeout e 5xx são ambíguos.
      if (
        error instanceof cloud.MetaError &&
        (error.http === 429 || error.metaCode === 130429) &&
        job.tentativas < 3
      )
        return finish(client, job, "sending", "queued", 30 * job.tentativas);
      const known =
        error instanceof cloud.MetaError &&
        error.http >= 400 &&
        error.http < 500;
      if (
        known &&
        (error.http === 401 || [10, 190, 200].includes(error.metaCode))
      ) {
        await client.query(
          "UPDATE whatsapp_conexoes SET estado='error', modo='off', credencial=NULL WHERE estabelecimento_id=$1",
          [job.estabelecimento_id],
        );
      }
      await finish(client, job, "sending", known ? "failed" : "uncertain");
    }
    if (messageId)
      await client.query(
        "UPDATE whatsapp_mensagens SET estado='sent', saida_meta_id=$2 WHERE id=$1",
        [job.id, messageId],
      );
    if (job.tipo !== "human" && (result.handoff || !messageId))
      await client.query(
        "UPDATE whatsapp_conversas SET estado='waiting_human', revisao=revisao+1 WHERE id=$1",
        [conversation.id],
      );
  });
  return true;
}

async function enqueueHuman(client, conversation, text, key) {
  await client.query(
    `INSERT INTO whatsapp_mensagens
     (estabelecimento_id,conversa_id,meta_id,tipo,resposta,estado,revisao,prazo)
     VALUES($1,$2,$3,'human',$4,'queued',$5,$6::timestamptz+interval '24 hours')
     ON CONFLICT(estabelecimento_id,meta_id) DO NOTHING`,
    [
      conversation.estabelecimento_id,
      conversation.id,
      "manual:" + key,
      text,
      conversation.revisao,
      conversation.ultima_entrada,
    ],
  );
}

let wakeWorker = () => {};

function start() {
  if (!cloud.config().ready) return () => {};
  const idleDelay = 6 * 60000;
  let active,
    timer,
    stopping = false,
    wakeRequested = false,
    lastCleanup = 0;
  const schedule = (delay) => {
    clearTimeout(timer);
    if (!stopping) {
      timer = setTimeout(tick, delay);
      timer.unref();
    }
  };
  const tick = () => {
    if (active || stopping) return;
    wakeRequested = false;
    active = (async () => {
      if (Date.now() - lastCleanup > 3600000) {
        await pool.query(
          `UPDATE whatsapp_mensagens SET entrada=NULL, resposta=NULL
           WHERE criado_em<now()-interval '30 days' AND (entrada IS NOT NULL OR resposta IS NOT NULL)
             AND estado NOT IN ('queued','preparing','sending')`,
        );
        await expenses.cleanup(pool);
        lastCleanup = Date.now();
      }
      await expenses.clearStale(pool);
      for (let i = 0; i < 10 && !stopping; i++) {
        const merchant = await processOne();
        const personal = await expenses.processOne(pool);
        if (!merchant && !personal) break;
      }
      if (stopping) return idleDelay;
      const {
        rows: [next],
      } = await pool.query(
        `SELECT min(disponivel_em) AS em FROM whatsapp_mensagens
         WHERE estado IN ('queued','preparing','sending')`,
      );
      const personalConfig = expenses.config();
      if (personalConfig.enabled) {
        const {
          rows: [pending],
        } = await pool.query(
          `SELECT min(e.disponivel_em) AS em FROM gastos_whatsapp_eventos e
           JOIN gastos_assinantes a ON a.id=e.assinante_id
           WHERE e.estado IN ('queued','sending') AND a.ativo AND a.valido_ate>=${billing.todaySQL}
             AND e.phone_number_id=$1 AND ($2::text IS NULL OR a.telefone=$2)`,
          [personalConfig.phone, personalConfig.recipient],
        );
        if (pending.em && (!next.em || pending.em < next.em))
          next.em = pending.em;
      }
      return next.em
        ? Math.min(idleDelay, Math.max(2000, next.em.getTime() - Date.now()))
        : idleDelay;
    })()
      .catch((error) => {
        console.error("whatsapp.worker_failed", error.code || error.name);
        return 30000;
      })
      .then((delay) => {
        active = undefined;
        schedule(wakeRequested ? 0 : delay);
      });
  };
  wakeWorker = () => {
    if (active) wakeRequested = true;
    else schedule(0);
  };
  tick();
  return async () => {
    stopping = true;
    wakeWorker = () => {};
    clearTimeout(timer);
    await active;
  };
}

module.exports = {
  transaction,
  ingest,
  processOne,
  enqueueHuman,
  start,
  wake: () => wakeWorker(),
};
