const { Router } = require("express");
const { z } = require("zod");
const pool = require("../database/pool");
const { id, parse } = require("../middlewares/validation");
const { fail } = require("../services/billing");

const router = Router();
const today = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: "America/Sao_Paulo",
});
const period = z
  .object({ inicio: z.iso.date(), fim: z.iso.date() })
  .refine(
    ({ inicio, fim }) => inicio >= "2000-01-01" && inicio <= fim,
    "Selecione um período válido.",
  );
const sale = z.object({
  idempotencia: z.uuid(),
  dia: z.iso
    .date()
    .refine(
      (dia) => dia >= "2000-01-01" && dia <= today.format(new Date()),
      "Informe a data em que a venda aconteceu.",
    ),
  total: z.number().int().min(1).max(100000000),
  forma_pagamento: z.enum(["pix", "cartao", "dinheiro", "outro"]),
  descricao: z.string().trim().max(1000).default(""),
});
const fields = "id,dia::text,total,forma_pagamento,descricao,cancelado_em";

router.get("/", async (req, res) => {
  const { inicio, fim } = parse(period, req.query);
  const { rows } = await pool.query(
    `SELECT ${fields} FROM vendas_externas
      WHERE estabelecimento_id=$1 AND dia BETWEEN $2 AND $3
      ORDER BY dia DESC,id DESC LIMIT 201`,
    [req.user.estabelecimento_id, inicio, fim],
  );
  res.json({ vendas: rows.slice(0, 200), mais: rows.length > 200 });
});

router.post("/", async (req, res) => {
  const data = parse(sale, req.body);
  const tid = req.user.estabelecimento_id;
  const {
    rows: [created],
  } = await pool.query(
    `INSERT INTO vendas_externas(estabelecimento_id,idempotencia,dia,total,forma_pagamento,descricao)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (estabelecimento_id,idempotencia) DO NOTHING
      RETURNING ${fields}`,
    [
      tid,
      data.idempotencia,
      data.dia,
      data.total,
      data.forma_pagamento,
      data.descricao,
    ],
  );
  if (created) return res.status(201).json(created);
  const {
    rows: [prior],
  } = await pool.query(
    `SELECT ${fields} FROM vendas_externas WHERE estabelecimento_id=$1 AND idempotencia=$2`,
    [tid, data.idempotencia],
  );
  if (
    !prior ||
    prior.dia !== data.dia ||
    prior.total !== data.total ||
    prior.forma_pagamento !== data.forma_pagamento ||
    prior.descricao !== data.descricao
  )
    fail(
      "Esta tentativa já corresponde a outra venda. Abra um novo registro.",
      409,
    );
  res.json(prior);
});

router.patch("/:id/cancelar", async (req, res) => {
  const {
    rows: [record],
  } = await pool.query(
    `UPDATE vendas_externas SET cancelado_em=COALESCE(cancelado_em,now())
      WHERE estabelecimento_id=$1 AND id=$2 RETURNING ${fields}`,
    [req.user.estabelecimento_id, parse(id, req.params.id)],
  );
  if (!record) fail("Venda externa não encontrada.", 404);
  res.json(record);
});

module.exports = router;
