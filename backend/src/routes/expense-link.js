const { Router } = require("express");
const { rateLimit } = require("express-rate-limit");
const { createHash, randomBytes } = require("node:crypto");
const bcrypt = require("bcrypt");
const { z } = require("zod");
const env = require("../config/env");
const pool = require("../database/pool");
const { id, parse } = require("../middlewares/validation");
const { fail, todaySQL } = require("../services/billing");
const {
  messages,
  pilotPhone,
  pilotTarget,
  individualLinksEnabled,
  canManageLinks,
  inTransaction,
  lockSubscriber,
} = require("./expense-chat");

const admin = Router();
const customer = Router();
const cookieName = "menuza_porquinho";
const cookie = {
  httpOnly: true,
  sameSite: "strict",
  secure: env.production,
  path: "/api/porquinho",
};
const sessionAge = 8 * 60 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const password = z
  .string()
  .min(12)
  .max(72)
  .refine(
    (value) => Buffer.byteLength(value) <= 72,
    "Senha deve ter até 72 bytes.",
  );
const token = () => randomBytes(32).toString("base64url");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const sessionHash = (req) => {
  const value = req.cookies[cookieName];
  return typeof value === "string" && tokenPattern.test(value)
    ? digest(value)
    : null;
};

admin.post(["/", "/:id"], async (req, res) => {
  const phone = pilotPhone(req.user.id);
  const individual = req.params.id !== undefined;
  if (!phone || (individual && !canManageLinks(req.user.id)))
    fail("Link individual indisponível para esta conta.", 404);
  const subscriberId = individual ? parse(id, req.params.id) : null;
  const { senha } = parse(z.strictObject({ senha: password }), req.body);
  const invite = token();
  const passwordHash = await bcrypt.hash(senha, 12);
  await inTransaction(async (db) => {
    const subscriber = await lockSubscriber(db, {
      phone: individual ? null : phone,
      id: subscriberId,
    });
    if (!subscriber) fail("O cadastro do chat está inativo ou vencido.", 403);
    await db.query(
      `INSERT INTO gastos_chat_acessos(assinante_id,link_hash,senha_hash)
       VALUES($1,$2,$3) ON CONFLICT(assinante_id)
       DO UPDATE SET link_hash=EXCLUDED.link_hash,senha_hash=EXCLUDED.senha_hash`,
      [subscriber.id, digest(invite), passwordHash],
    );
    await db.query("DELETE FROM gastos_chat_sessoes WHERE assinante_id=$1", [
      subscriber.id,
    ]);
  });
  const url = new URL("/assistente/poupi", env.origin);
  url.hash = invite;
  res.json({ url: url.href });
});

admin.delete("/:id", async (req, res) => {
  if (!canManageLinks(req.user.id))
    fail("Link individual indisponível para esta conta.", 404);
  const subscriberId = parse(id, req.params.id);
  await inTransaction(async (db) => {
    const subscriber = await db.query(
      "SELECT id FROM gastos_assinantes WHERE id=$1 FOR UPDATE",
      [subscriberId],
    );
    if (!subscriber.rowCount) fail("Assinante não encontrado.", 404);
    await db.query("DELETE FROM gastos_chat_sessoes WHERE assinante_id=$1", [
      subscriberId,
    ]);
    await db.query("DELETE FROM gastos_chat_acessos WHERE assinante_id=$1", [
      subscriberId,
    ]);
  });
  res.json({ ok: true });
});

customer.post(
  "/login",
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    message: {
      erro: "Muitas tentativas. Aguarde alguns minutos e tente novamente.",
    },
  }),
  async (req, res) => {
    const target = pilotTarget();
    if (!target) fail("Link ou senha inválidos.", 401);
    const phone = individualLinksEnabled() ? null : target.phone;
    const { link, senha } = parse(
      z.strictObject({ link: z.string().regex(tokenPattern), senha: password }),
      req.body,
    );
    const linkHash = digest(link);
    const {
      rows: [access],
    } = await pool.query(
      `SELECT g.assinante_id,g.senha_hash FROM gastos_chat_acessos g JOIN gastos_assinantes a ON a.id=g.assinante_id
       WHERE g.link_hash=$1 AND ($2::text IS NULL OR a.telefone=$2) AND a.ativo AND a.valido_ate>=${todaySQL}`,
      [linkHash, phone],
    );
    const verified = await bcrypt.compare(
      senha,
      access?.senha_hash ||
        "$2b$12$ybmpfgwwVoVmK1CFcLzJCudIqTzVMvWDB4HcARtpUv.7fOeIFV.gK",
    );
    if (!access || !verified) fail("Link ou senha inválidos.", 401);
    const session = token();
    await inTransaction(async (db) => {
      const subscriber = await lockSubscriber(db, {
        phone,
        id: access.assinante_id,
      });
      if (!subscriber) fail("Link ou senha inválidos.", 401);
      const result = await db.query(
        `INSERT INTO gastos_chat_sessoes(id_hash,assinante_id,expira_em)
         SELECT $1,assinante_id,now()+interval '8 hours' FROM gastos_chat_acessos
         WHERE assinante_id=$2 AND link_hash=$3 AND senha_hash=$4`,
        [digest(session), subscriber.id, linkHash, access.senha_hash],
      );
      if (!result.rowCount) fail("Link ou senha inválidos.", 401);
      await db.query(
        "DELETE FROM gastos_chat_sessoes WHERE assinante_id=$1 AND expira_em<=now()",
        [subscriber.id],
      );
    });
    res
      .cookie(cookieName, session, { ...cookie, maxAge: sessionAge })
      .json({ ok: true });
  },
);

customer.post("/logout", async (req, res) => {
  const hash = sessionHash(req);
  if (hash)
    await pool.query("DELETE FROM gastos_chat_sessoes WHERE id_hash=$1", [
      hash,
    ]);
  res.clearCookie(cookieName, cookie).json({ ok: true });
});

customer.use(
  "/chat",
  (req, res, next) => {
    const target = pilotTarget();
    const hash = sessionHash(req);
    if (!target || !hash)
      fail("Sessão expirada. Abra seu link para entrar.", 401);
    req.expenseChatPhone = individualLinksEnabled() ? null : target.phone;
    req.expenseChatSession = hash;
    next();
  },
  messages,
);

module.exports = { admin, customer };
