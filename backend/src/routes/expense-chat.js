const { Router } = require("express");
const { z } = require("zod");
const pool = require("../database/pool");
const { parse } = require("../middlewares/validation");
const { fail, todaySQL } = require("../services/billing");
const { answerExpense } = require("../services/expense-assistant");

const router = Router();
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

function pilotPhone(userId) {
  const {
    GASTOS_CHAT_PILOTO_ADMIN_ID: adminId,
    GASTOS_CHAT_PILOTO_TELEFONE: phone,
  } = process.env;
  return adminId === String(userId) &&
    /^[1-9]\d{0,18}$/.test(adminId) &&
    /^55\d{10,11}$/.test(phone || "")
    ? phone
    : null;
}

router.use((req, res, next) => {
  const phone = pilotPhone(req.user.id);
  if (!phone) fail("O chat privado está indisponível para esta conta.", 404);
  req.expenseChatPhone = phone;
  next();
});

router.get("/", async (req, res) => {
  const { rows } = await pool.query(
    `SELECT recent.* FROM gastos_assinantes a
     LEFT JOIN LATERAL (
       SELECT ${fields} FROM gastos_chat_mensagens
       WHERE assinante_id=a.id ORDER BY criado_em DESC,id DESC LIMIT 40
     ) recent ON true
     WHERE a.telefone=$1 AND a.ativo AND a.valido_ate>=${todaySQL}
     ORDER BY recent.criado_em,recent.id`,
    [req.expenseChatPhone],
  );
  if (!rows.length)
    fail("O cadastro do chat privado está inativo ou vencido.", 403);
  res.json({ mensagens: rows.filter((row) => row.id) });
});

router.post("/", async (req, res) => {
  const { id, mensagem } = parse(postSchema, req.body);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const {
      rows: [subscriber],
    } = await db.query(
      `SELECT id,now() AS recebido_em FROM gastos_assinantes
       WHERE telefone=$1 AND ativo AND valido_ate>=${todaySQL} FOR UPDATE`,
      [req.expenseChatPhone],
    );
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
    let result = previous;
    if (!result) {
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
        mensagem,
        subscriber.recebido_em,
      );
      const { rows } = await db.query(
        `INSERT INTO gastos_chat_mensagens(assinante_id,id,mensagem,resposta)
         VALUES($1,$2,$3,$4) RETURNING ${fields}`,
        [...key, mensagem, reply],
      );
      [result] = rows;
    }
    await db.query("COMMIT");
    res.json(result);
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
});

module.exports = { router, pilotPhone };
