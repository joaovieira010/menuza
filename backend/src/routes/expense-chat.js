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

async function lockSubscriber(db, phone) {
  const {
    rows: [subscriber],
  } = await db.query(
    `SELECT id,now() AS recebido_em FROM gastos_assinantes
     WHERE telefone=$1 AND ativo AND valido_ate>=${todaySQL} FOR UPDATE`,
    [phone],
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
     WHERE a.telefone=$1 AND a.ativo AND a.valido_ate>=${todaySQL}
       AND ($2::text IS NULL OR EXISTS (
         SELECT 1 FROM gastos_chat_sessoes s WHERE s.assinante_id=a.id
           AND s.id_hash=$2 AND s.expira_em>now()
       ))
     ORDER BY recent.criado_em DESC,recent.id DESC`,
    [req.expenseChatPhone, session, antes || null],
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
    const subscriber = await lockSubscriber(db, req.expenseChatPhone);
    if (req.expenseChatSession) {
      const verified =
        subscriber &&
        (await db.query(
          "SELECT 1 FROM gastos_chat_sessoes WHERE id_hash=$1 AND assinante_id=$2 AND expira_em>now()",
          [req.expenseChatSession, subscriber.id],
        ));
      if (!verified?.rowCount)
        fail("Sessão expirada. Abra seu link para entrar.", 401);
    }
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
  inTransaction,
  lockSubscriber,
};
