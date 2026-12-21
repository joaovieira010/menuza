const { Router } = require("express");
const { z } = require("zod");
const pool = require("../database/pool");
const { parse } = require("../middlewares/validation");
const { fail, todaySQL } = require("../services/billing");
const { answerExpense } = require("../services/expense-assistant");

const router = Router();
const messages = Router();
const postSchema = z.strictObject({
  id: z.uuid(),
  mensagem: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((value) => !value.includes("\0")),
});
const fields = "id,mensagem,resposta,criado_em";
const emojiSequence =
  /[0-9#*]\uFE0F?\u20E3|(?:\p{Extended_Pictographic}|\p{Regional_Indicator})[\uFE0F\p{Emoji_Modifier}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)*/gu;

function pilotTarget() {
  const {
    GASTOS_CHAT_PILOTO_ADMIN_ID: adminId,
    GASTOS_CHAT_PILOTO_TELEFONE: phone,
  } = process.env;
  return /^[1-9]\d{0,18}$/.test(adminId || "") &&
    /^55\d{10,11}$/.test(phone || "")
    ? { adminId, phone }
    : null;
}

function pilotPhone(userId) {
  const target = pilotTarget();
  return target?.adminId === String(userId) ? target.phone : null;
}

function individualLinksEnabled() {
  return process.env.GASTOS_CHAT_LINKS_INDIVIDUAIS === "true";
}

function canManageLinks(userId) {
  return individualLinksEnabled() && Boolean(pilotPhone(userId));
}

async function inTransaction(work) {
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

async function lockSubscriber(db, { phone, id }) {
  if (!phone && !id) return null;
  const {
    rows: [subscriber],
  } = await db.query(
    `SELECT id,now() AS recebido_em FROM gastos_assinantes
     WHERE ($1::text IS NULL OR telefone=$1) AND ($2::bigint IS NULL OR id=$2)
       AND ativo AND valido_ate>=${todaySQL} FOR UPDATE`,
    [phone || null, id || null],
  );
  return subscriber;
}

router.use((req, res, next) => {
  const phone = pilotPhone(req.user.id);
  if (!phone) fail("O chat privado está indisponível para esta conta.", 404);
  req.expenseChatPhone = phone;
  next();
});

messages.get("/", async (req, res) => {
  const session = req.expenseChatSession || null;
  const { antes } = parse(
    z.strictObject({ antes: z.uuid().optional() }),
    req.query,
  );
  const { rows } = await pool.query(
    `SELECT recent.* FROM gastos_assinantes a
     LEFT JOIN LATERAL (
       SELECT ${fields} FROM gastos_chat_mensagens
       WHERE assinante_id=a.id AND ($3::uuid IS NULL OR (criado_em,id) < (
         SELECT marker.criado_em,marker.id FROM gastos_chat_mensagens marker
         WHERE marker.assinante_id=a.id AND marker.id=$3
       ))
       ORDER BY criado_em DESC,id DESC LIMIT 41
     ) recent ON true
     WHERE a.ativo AND a.valido_ate>=${todaySQL}
       AND ($1::text IS NULL OR a.telefone=$1)
       AND (($2::text IS NULL AND $1::text IS NOT NULL) OR a.id = (
         SELECT s.assinante_id FROM gastos_chat_sessoes s WHERE s.id_hash=$2 AND s.expira_em>now()
       ))
     ORDER BY recent.criado_em DESC,recent.id DESC`,
    [req.expenseChatPhone || null, session, antes || null],
  );
  if (!rows.length && session)
    fail("Sessão expirada. Abra seu link para entrar.", 401);
  if (!rows.length)
    fail("O cadastro do chat privado está inativo ou vencido.", 403);
  const history = rows.filter((row) => row.id);
  res.json({
    mensagens: history.slice(0, 40).reverse(),
    mais: history.length > 40,
  });
});

messages.post("/", async (req, res) => {
  const { id, mensagem } = parse(postSchema, req.body);
  const result = await inTransaction(async (db) => {
    const session = req.expenseChatSession;
    const phone = req.expenseChatPhone;
    let subscriber;
    if (session) {
      const {
        rows: [owner],
      } = await db.query(
        "SELECT assinante_id FROM gastos_chat_sessoes WHERE id_hash=$1 AND expira_em>now()",
        [session],
      );
      if (!owner) fail("Sessão expirada. Abra seu link para entrar.", 401);
      subscriber = await lockSubscriber(db, { phone, id: owner.assinante_id });
      const verified =
        subscriber &&
        (await db.query(
          "SELECT 1 FROM gastos_chat_sessoes WHERE id_hash=$1 AND assinante_id=$2 AND expira_em>now()",
          [session, subscriber.id],
        ));
      if (!verified?.rowCount)
        fail("Sessão expirada. Abra seu link para entrar.", 401);
    } else subscriber = await lockSubscriber(db, { phone });
    if (!subscriber)
      fail("O cadastro do chat privado está inativo ou vencido.", 403);
    const key = [subscriber.id, id];
    const {
      rows: [previous],
    } = await db.query(
      `SELECT ${fields} FROM gastos_chat_mensagens WHERE assinante_id=$1 AND id=$2`,
      key,
    );
    if (previous && previous.mensagem !== mensagem)
      fail("Essa mensagem já foi enviada com outro conteúdo.", 409);
    if (previous) return previous;
    const {
      rows: [rate],
    } = await db.query(
      `SELECT count(*)::int AS total FROM gastos_chat_mensagens
       WHERE assinante_id=$1 AND criado_em>now()-interval '1 minute'`,
      [subscriber.id],
    );
    if (rate.total >= 30)
      fail("Aguarde um minuto antes de enviar novamente.", 429);
    const reply = await answerExpense(
      db,
      subscriber.id,
      mensagem.replace(emojiSequence, " ").replace(/\s+/g, " ").trim(),
      subscriber.recebido_em,
      { poupi: true },
    );
    const {
      rows: [record],
    } = await db.query(
      `INSERT INTO gastos_chat_mensagens(assinante_id,id,mensagem,resposta)
       VALUES($1,$2,$3,$4) RETURNING ${fields}`,
      [...key, mensagem, reply],
    );
    return record;
  });
  res.json(result);
});

router.use(messages);
module.exports = {
  router,
  messages,
  pilotPhone,
  pilotTarget,
  individualLinksEnabled,
  canManageLinks,
  inTransaction,
  lockSubscriber,
};
