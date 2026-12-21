const { createHash, randomBytes } = require("node:crypto");
const cloud = require("./whatsapp-cloud");
const { todaySQL } = require("./billing");
const { parseExpenseIntent } = require("./expense-intent");

const visibleMoney = new Intl.NumberFormat("pt-BR", {
  style: "currency",
  currency: "BRL",
});
const money = (cents) => visibleMoney.format(Number(cents) / 100);
const codeHash = (value) => createHash("sha256").update(value).digest("hex");
const makeCode = () => randomBytes(18).toString("base64url");
const help =
  "Envie um gasto por vez, por exemplo: 10 reais Uber ou mercado 82,90. Peça resumo do mês, resumo da semana, resumo de hoje ou últimos gastos.";
const wamid = (value) =>
  typeof value === "string" && /^wamid\.[\w+/=-]{1,249}$/.test(value);
const deliveryRank = { sent: 1, failed: 2, delivered: 3, read: 4 };
const metaErrorCode = (value) =>
  Number.isSafeInteger(value) && value > 0 && value <= 2147483647
    ? value
    : null;

function config() {
  const env = process.env;
  const pilot = env.GASTOS_WHATSAPP_PILOTO_ATIVO === "true";
  const prefix = pilot ? "GASTOS_WHATSAPP_PILOTO" : "GASTOS_WHATSAPP";
  const waba = env[prefix + "_WABA_ID"],
    phone = env[prefix + "_PHONE_ID"],
    number = env[prefix + "_NUMERO"],
    token = env[prefix + "_TOKEN"];
  const recipient = pilot ? env.GASTOS_WHATSAPP_PILOTO_DESTINATARIO : null;
  const configuredWaId = pilot ? env.GASTOS_WHATSAPP_PILOTO_WA_ID : null;
  const waId =
    configuredWaId &&
    /^55[1-9]\d9[6-9]\d{7}$/.test(recipient || "") &&
    configuredWaId === recipient.slice(0, 4) + recipient.slice(5)
      ? configuredWaId
      : null;
  const until = pilot
    ? Date.parse(env.GASTOS_WHATSAPP_PILOTO_EXPIRA_EM || "")
    : null;
  const pilotSafe =
    !pilot ||
    (/^55\d{10,11}$/.test(recipient || "") &&
      (!configuredWaId || waId) &&
      number !== recipient &&
      number !== env.GASTOS_WHATSAPP_NUMERO &&
      phone !== env.GASTOS_WHATSAPP_PHONE_ID &&
      waba !== env.GASTOS_WHATSAPP_WABA_ID &&
      until > Date.now() &&
      until <= Date.now() + 86400000);
  const ready = Boolean(
    cloud.config().ready &&
    cloud.id(waba) &&
    cloud.id(phone) &&
    (pilot ? /^[1-9]\d{7,14}$/ : /^55\d{10,11}$/).test(number || "") &&
    token &&
    pilotSafe,
  );
  return {
    waba,
    phone,
    number,
    token,
    ready,
    pilot,
    recipient,
    waId,
    enabled: ready && (pilot || env.GASTOS_WHATSAPP_ATIVO === "true"),
  };
}

async function replyFor(db, subscriber, text, timestamp) {
  if (!subscriber.vinculado_em) {
    const code = text.match(/^ativar\s+([\w-]{24})$/i)?.[1];
    if (
      !code ||
      !subscriber.convite_valido ||
      !cloud.same(codeHash(code), subscriber.convite_hash)
    )
      return "Abra o link de ativação fornecido pela Menuza e envie a mensagem que aparecer no WhatsApp.";
    await db.query(
      "UPDATE gastos_assinantes SET vinculado_em=now(),convite_hash=NULL,convite_expira_em=NULL,atualizado_em=now() WHERE id=$1",
      [subscriber.id],
    );
    return "Seu Assistente de gastos da Menuza está ativo. " + help;
  }
  const intent = parseExpenseIntent(text);
  if (intent.type === "expense") {
    const {
      rows: [record],
    } = await db.query(
      `INSERT INTO gastos_pessoais(assinante_id,dia,valor,descricao,categoria)
       VALUES($1,($2::timestamptz AT TIME ZONE 'America/Sao_Paulo')::date - $3::int,$4,$5,$6) RETURNING id`,
      [
        subscriber.id,
        timestamp,
        intent.yesterday ? 1 : 0,
        intent.value,
        intent.description,
        intent.category,
      ],
    );
    return `Registrei #${record.id}: ${money(intent.value)} · ${intent.description} · ${intent.category}${intent.yesterday ? " · ontem" : ""}. Para corrigir, envie desfazer ${record.id}.`;
  }
  if (intent.type === "undo") {
    const { rowCount } = await db.query(
      "UPDATE gastos_pessoais SET cancelado_em=now() WHERE assinante_id=$1 AND id=$2 AND cancelado_em IS NULL",
      [subscriber.id, intent.id],
    );
    return rowCount
      ? `Gasto #${intent.id} retirado do seu resumo.`
      : "Esse gasto não está nos seus registros ativos. Envie últimos gastos para consultar.";
  }
  if (intent.type === "recent") {
    const { rows } = await db.query(
      "SELECT id,to_char(dia,'DD/MM') AS data,descricao,valor FROM gastos_pessoais WHERE assinante_id=$1 AND cancelado_em IS NULL ORDER BY dia DESC,id DESC LIMIT 5",
      [subscriber.id],
    );
    return rows.length
      ? "Seus últimos gastos:\n" +
          rows
            .map(
              ({ id, data, descricao, valor }) =>
                `#${id} · ${data} · ${descricao} · ${money(valor)}`,
            )
            .join("\n")
      : "Você ainda não tem gastos registrados.";
  }
  if (intent.type === "summary") {
    const { rows } = await db.query(
      `SELECT categoria,sum(valor)::text AS total FROM gastos_pessoais
       WHERE assinante_id=$1 AND cancelado_em IS NULL AND dia BETWEEN
         CASE $2 WHEN 'today' THEN ${todaySQL} WHEN 'week' THEN ${todaySQL}-6
           ELSE date_trunc('month',${todaySQL}::timestamp)::date END AND ${todaySQL}
       GROUP BY categoria ORDER BY sum(valor) DESC,categoria`,
      [subscriber.id, intent.period],
    );
    if (!rows.length) return "Você ainda não tem gastos nesse período.";
    const label = { today: "Hoje", week: "Últimos 7 dias", month: "Este mês" }[
      intent.period
    ];
    const total = rows.reduce((sum, row) => sum + Number(row.total), 0);
    return (
      `${label} · ${money(total)}\n` +
      rows.map((row) => `${row.categoria}: ${money(row.total)}`).join("\n")
    );
  }
  return help;
}

async function ingest(db, messages, { phone, recipient, waId, pilot }) {
  const outcomes = {
    invalid: 0,
    outsidePilot: 0,
    inactive: 0,
    ignored: 0,
    queued: 0,
  };
  for (const message of messages) {
    if (
      !wamid(message.id) ||
      !/^55\d{10,11}$/.test(message.from || "") ||
      !/^\d{10}$/.test(message.timestamp)
    ) {
      outcomes.invalid++;
      continue;
    }
    if (recipient && message.from !== recipient && message.from !== waId) {
      outcomes.outsidePilot++;
      continue;
    }
    const time = Number(message.timestamp) * 1000;
    if (time <= Date.now() - 86400000 || time > Date.now() + 300000) {
      outcomes.invalid++;
      continue;
    }
    const {
      rows: [subscriber],
    } = await db.query(
      `SELECT id,vinculado_em,convite_hash,convite_expira_em>now() AS convite_valido FROM gastos_assinantes
       WHERE telefone=$1 AND ativo AND valido_ate>=${todaySQL} FOR UPDATE`,
      [recipient || message.from],
    );
    if (!subscriber) {
      outcomes.inactive++;
      continue;
    }
    const { rowCount } = await db.query(
      `INSERT INTO gastos_whatsapp_eventos(meta_id,assinante_id,prazo,phone_number_id)
       SELECT $1,$2,$3::timestamptz+interval '24 hours',$4 WHERE
        (SELECT count(*) FROM gastos_whatsapp_eventos WHERE assinante_id=$2 AND criado_em>now()-interval '1 hour')<24
       ON CONFLICT(meta_id) DO NOTHING`,
      [message.id, subscriber.id, new Date(Math.min(time, Date.now())), phone],
    );
    if (!rowCount) {
      outcomes.ignored++;
      continue;
    }
    const text =
      message.type === "text" && typeof message.text?.body === "string"
        ? message.text.body.replaceAll("\0", "").trim().slice(0, 500)
        : "";
    const reply = await replyFor(
      db,
      subscriber,
      text,
      new Date(Math.min(time, Date.now())),
    );
    await db.query(
      "UPDATE gastos_whatsapp_eventos SET resposta=$2 WHERE meta_id=$1",
      [message.id, reply],
    );
    outcomes.queued++;
  }
  if (pilot && messages.length)
    console.info("gastos.whatsapp_entrada", outcomes);
}

async function recordDelivery(db, statuses, { phone, recipient, waId, pilot }) {
  for (const status of statuses) {
    if (!wamid(status?.id) || !Object.hasOwn(deliveryRank, status.status))
      continue;
    const code =
      status.status === "failed"
        ? metaErrorCode(status.errors?.[0]?.code)
        : null;
    const job =
      typeof status.biz_opaque_callback_data === "string"
        ? /^gastos:([1-9]\d{0,18})$/.exec(status.biz_opaque_callback_data)?.[1]
        : null;
    const sender =
      typeof status.recipient_id === "string" &&
      /^\+?55\d{10,11}$/.test(status.recipient_id)
        ? status.recipient_id.replace(/^\+/, "")
        : null;
    if (
      (status.recipient_id != null && !sender) ||
      (recipient && sender && sender !== recipient && sender !== waId)
    )
      continue;
    if (pilot && status.status === "failed")
      console.warn("gastos.whatsapp_entrega_falhou", code);
    await db.query(
      `UPDATE gastos_whatsapp_eventos e SET
         saida_meta_id=COALESCE(e.saida_meta_id,$2),
         entrega=$4,codigo_falha_meta=$5
       FROM gastos_assinantes a
       WHERE e.assinante_id=a.id AND e.phone_number_id=$1
         AND ($7::text IS NULL OR a.telefone=$7)
         AND ($8::text IS NULL OR a.telefone=$8)
         AND (e.saida_meta_id=$2 OR (e.saida_meta_id IS NULL
           AND e.id::text=$3 AND e.estado IN ('sending','failed')))
         AND CASE e.entrega WHEN 'read' THEN 4 WHEN 'delivered' THEN 3
           WHEN 'failed' THEN 2 WHEN 'sent' THEN 1 ELSE 0 END < $6`,
      [
        phone,
        status.id,
        job || null,
        status.status,
        code,
        deliveryRank[status.status],
        recipient,
        sender && (recipient || sender),
      ],
    );
  }
}

async function processOne(db) {
  const { enabled, phone, token, recipient, pilot } = config();
  if (!enabled) return false;
  const {
    rows: [job],
  } = await db.query(
    `WITH next AS (
       SELECT e.meta_id FROM gastos_whatsapp_eventos e JOIN gastos_assinantes a ON a.id=e.assinante_id
       WHERE e.estado='queued' AND e.prazo>now() AND a.ativo AND a.valido_ate>=${todaySQL}
         AND e.phone_number_id=$1 AND ($2::text IS NULL OR a.telefone=$2)
         AND NOT EXISTS (SELECT 1 FROM gastos_whatsapp_eventos p WHERE p.assinante_id=e.assinante_id
          AND p.phone_number_id=e.phone_number_id AND p.id<e.id AND p.prazo>now() AND p.estado IN ('queued','sending'))
       ORDER BY e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED
     ) UPDATE gastos_whatsapp_eventos e SET estado='sending',disponivel_em=now()+interval '1 minute'
       FROM next,gastos_assinantes a WHERE e.meta_id=next.meta_id AND a.id=e.assinante_id
       RETURNING e.id,e.meta_id,e.resposta,a.telefone`,
    [phone, recipient],
  );
  if (!job) return false;
  let status = "failed";
  let messageId = null;
  let errorCode = null;
  try {
    const result = await cloud.graph(phone + "/messages", {
      token,
      body: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: pilot ? "+" + job.telefone : job.telefone,
        type: "text",
        text: { body: job.resposta, preview_url: false },
        biz_opaque_callback_data: "gastos:" + job.id,
      },
    });
    if (wamid(result.messages?.[0]?.id)) {
      messageId = result.messages[0].id;
      status = "sent";
    }
  } catch (error) {
    if (error instanceof cloud.MetaError)
      errorCode = metaErrorCode(error.metaCode);
    console.warn(
      "gastos.whatsapp_envio_falhou",
      error instanceof cloud.MetaError ? error.http : "rede",
      errorCode,
    );
  }
  await db.query(
    `UPDATE gastos_whatsapp_eventos SET
       estado=CASE WHEN saida_meta_id IS NULL THEN $2 ELSE 'sent' END,
       resposta=NULL,saida_meta_id=COALESCE(saida_meta_id,$3),
       codigo_falha_meta=CASE WHEN entrega IS NULL THEN $4 ELSE codigo_falha_meta END
     WHERE meta_id=$1`,
    [job.meta_id, status, messageId, errorCode],
  );
  return true;
}

async function clearStale(db) {
  if (!config().enabled) return;
  await db.query(`UPDATE gastos_whatsapp_eventos SET estado='failed',resposta=NULL
    WHERE (estado='queued' AND prazo<=now()) OR (estado='sending' AND disponivel_em<=now())`);
}

async function cleanup(db) {
  if (config().enabled)
    await db.query(
      "DELETE FROM gastos_whatsapp_eventos WHERE criado_em < now()-interval '8 days'",
    );
}

module.exports = {
  config,
  codeHash,
  makeCode,
  ingest,
  recordDelivery,
  processOne,
  clearStale,
  cleanup,
};
