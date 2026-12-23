const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { Router } = require("express");
const { rateLimit } = require("express-rate-limit");
const { z } = require("zod");
const pool = require("../database/pool");
const { parse, id } = require("../middlewares/validation");
const { assertAccess, fail } = require("../services/billing");
const { loadOrderItems } = require("../services/orders");
const { savedTicket, ticketRows } = require("../services/order-ticket");

const admin = Router();
const station = Router();
const hash = (key) => createHash("sha256").update(key).digest("hex");
const date = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "America/Sao_Paulo",
});
const printable = `p.status<>'cancelado' AND (NOT p.pix_online OR EXISTS (
  SELECT 1 FROM pix_pagamentos x WHERE x.estabelecimento_id=p.estabelecimento_id
    AND x.pedido_id=p.id AND x.producao AND x.estado='approved'))`;

async function transaction(work) {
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

admin.get("/", async (req, res) => {
  const tid = req.user.estabelecimento_id;
  const {
    rows: [device],
  } = await pool.query(
    "SELECT ativa, impressora, ultimo_contato, ultimo_contato > now() - interval '35 seconds' AS online FROM impressao_estacoes WHERE estabelecimento_id=$1",
    [tid],
  );
  const {
    rows: [counts],
  } = await pool.query(
    `SELECT count(*) FILTER (WHERE f.estado='pendente' AND ${printable})::int AS pendentes,
       count(*) FILTER (WHERE f.estado='incerto' OR (f.estado='em_envio' AND f.iniciada_em <= now()-interval '2 minutes'))::int AS revisar
     FROM impressao_fila f JOIN pedidos p ON (p.estabelecimento_id,p.id)=(f.estabelecimento_id,f.pedido_id)
     WHERE f.estabelecimento_id=$1 AND f.estado IN ('pendente','em_envio','incerto')`,
    [tid],
  );
  const { rows: revisar } = await pool.query(
    `SELECT p.numero FROM impressao_fila f JOIN pedidos p ON (p.estabelecimento_id,p.id)=(f.estabelecimento_id,f.pedido_id)
     WHERE f.estabelecimento_id=$1 AND (f.estado='incerto' OR (f.estado='em_envio' AND f.iniciada_em<=now()-interval '2 minutes'))
     ORDER BY f.pedido_id DESC LIMIT 10`,
    [tid],
  );
  res.json({
    ...counts,
    pedidosRevisar: revisar.map((row) => row.numero),
    vinculada: Boolean(device),
    ativa: device?.ativa ?? false,
    impressora: device?.impressora ?? null,
    online: device?.online ?? false,
  });
});

admin.post("/chave", async (req, res) => {
  const chave = randomBytes(32).toString("base64url");
  await transaction(async (db) => {
    const tid = req.user.estabelecimento_id;
    await db.query("SELECT id FROM estabelecimentos WHERE id=$1 FOR UPDATE", [
      tid,
    ]);
    await assertAccess(db, tid);
    await db.query(
      `INSERT INTO impressao_estacoes(estabelecimento_id,credencial_hash) VALUES($1,$2)
       ON CONFLICT(estabelecimento_id) DO UPDATE SET credencial_hash=EXCLUDED.credencial_hash,
         ativa=false, impressora=NULL, ultimo_contato=NULL`,
      [tid, hash(chave)],
    );
  });
  res.status(201).json({ chave });
});

admin.patch("/", async (req, res) => {
  const ativa = parse(z.boolean(), req.body?.ativa);
  await transaction(async (db) => {
    const tid = req.user.estabelecimento_id;
    await db.query("SELECT id FROM estabelecimentos WHERE id=$1 FOR UPDATE", [
      tid,
    ]);
    await assertAccess(db, tid);
    const result = await db.query(
      "UPDATE impressao_estacoes SET ativa=$2 WHERE estabelecimento_id=$1 AND (NOT $2 OR impressora IS NOT NULL)",
      [tid, ativa],
    );
    if (!result.rowCount)
      fail(
        "Vincule o aplicativo Windows e selecione uma impressora antes de ativar.",
        409,
      );
  });
  res.json({ ativa });
});

station.use(
  rateLimit({
    windowMs: 60000,
    limit: 180,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { erro: "Aguarde antes de consultar novamente." },
  }),
);

async function withStation(req, work) {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
    req.get("authorization") || "",
  );
  if (!bearer) fail("Vínculo de impressão inválido.", 401);
  return transaction(async (db) => {
    const {
      rows: [device],
    } = await db.query(
      "SELECT estabelecimento_id, ativa FROM impressao_estacoes WHERE credencial_hash=$1 FOR UPDATE",
      [hash(bearer[1])],
    );
    if (!device) fail("Vínculo de impressão inválido.", 401);
    await assertAccess(db, device.estabelecimento_id);
    return work(db, device);
  });
}

station.post("/proximo", async (req, res) => {
  const impressora = parse(
    z.string().trim().min(1).max(250).nullable(),
    req.body?.impressora,
  );
  const trabalho = await withStation(req, async (db, device) => {
    const tid = device.estabelecimento_id;
    await db.query(
      "UPDATE impressao_estacoes SET impressora=$2, ultimo_contato=now() WHERE estabelecimento_id=$1",
      [tid, impressora],
    );
    await db.query(
      "UPDATE impressao_fila SET estado='incerto' WHERE estabelecimento_id=$1 AND estado='em_envio' AND iniciada_em<=now()-interval '2 minutes'",
      [tid],
    );
    if (!device.ativa || !impressora) return null;
    const {
      rows: [order],
    } = await db.query(
      `SELECT p.*, l.nome AS loja_nome FROM impressao_fila f
       JOIN pedidos p ON (p.estabelecimento_id,p.id)=(f.estabelecimento_id,f.pedido_id)
       JOIN estabelecimentos l ON l.id=f.estabelecimento_id
       WHERE f.estabelecimento_id=$1 AND f.estado='pendente' AND ${printable}
         AND NOT EXISTS (SELECT 1 FROM impressao_fila x WHERE x.estabelecimento_id=$1 AND x.estado='em_envio')
       ORDER BY f.pedido_id LIMIT 1 FOR UPDATE OF f, p`,
      [tid],
    );
    if (!order) return null;
    const tentativa = randomUUID();
    const itens = await loadOrderItems(db, tid, [order.id]);
    const ticket = savedTicket({ nome: order.loja_nome }, { ...order, itens });
    const linhas = [
      { texto: order.loja_nome, negrito: true },
      { texto: date.format(order.criado_em), negrito: false },
      ...ticketRows(ticket),
    ];
    await db.query(
      "UPDATE impressao_fila SET estado='em_envio', tentativa=$3, iniciada_em=now() WHERE estabelecimento_id=$1 AND pedido_id=$2",
      [tid, order.id, tentativa],
    );
    return {
      id: order.id,
      numero: order.numero,
      tentativa,
      texto: linhas.map(({ texto }) => texto).join("\n"),
      linhas,
    };
  });
  res.json({ trabalho });
});

station.post("/resultado", async (req, res) => {
  const result = parse(
    z.object({
      id,
      tentativa: z.uuid(),
      estado: z.enum(["enviado", "incerto"]),
    }),
    req.body,
  );
  await withStation(req, async (db, device) => {
    const change = await db.query(
      `UPDATE impressao_fila SET estado=$4 WHERE estabelecimento_id=$1 AND pedido_id=$2 AND tentativa=$3
         AND (estado=$4 OR estado IN ('em_envio','incerto'))`,
      [device.estabelecimento_id, result.id, result.tentativa, result.estado],
    );
    if (!change.rowCount)
      fail("Impressão não encontrada para este vínculo.", 404);
  });
  res.json({ ok: true });
});

module.exports = { admin, station };
