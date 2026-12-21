const { Router } = require("express");
const { z } = require("zod");
const pool = require("../database/pool");
const { id, parse, phone } = require("../middlewares/validation");
const { fail, todaySQL } = require("../services/billing");
const expenses = require("../services/expense-whatsapp");
const expenseChat = require("./expense-chat");

const router = Router();
const details = z.object({
  nome: z.string().trim().min(1).max(120),
  valor_acesso: z.number().int().min(0).max(10000000),
  valido_ate: z.iso.date().refine((date) => date >= "2000-01-01"),
});
const registration = details.extend({ telefone: phone });
const update = details.extend({ ativo: z.boolean() });
const fields =
  "id,nome,telefone,valor_acesso,valido_ate::text,ativo,vinculado_em";

router.use("/chat", expenseChat.router);
router.use("/chat-acesso", require("./expense-link").admin);

router.get("/", async (req, res) => {
  const { busca } = parse(
    z.object({ busca: z.string().trim().max(120).default("") }),
    req.query,
  );
  const gerenciarPoupi = expenseChat.canManageLinks(req.user.id);
  const { rows } = await pool.query(
    `SELECT ${fields},valido_ate<${todaySQL} AS expirado,
      $2::boolean AND EXISTS (SELECT 1 FROM gastos_chat_acessos
        WHERE assinante_id=gastos_assinantes.id) AS link_poupi
      FROM gastos_assinantes
      WHERE strpos(lower(nome),lower($1))>0 OR strpos(telefone,$1)>0 ORDER BY criado_em DESC,id DESC LIMIT 101`,
    [busca, gerenciarPoupi],
  );
  const config = expenses.config();
  const collision =
    config.enabled &&
    (
      await pool.query(
        "SELECT 1 FROM whatsapp_conexoes WHERE phone_number_id=$1 OR waba_id=$2",
        [config.phone, config.waba],
      )
    ).rowCount > 0;
  res.json({
    assinantes: rows.slice(0, 100).map((row) => ({
      ...row,
      pode_convidar: !config.recipient || row.telefone === config.recipient,
    })),
    mais: rows.length > 100,
    gerenciar_poupi: gerenciarPoupi,
    chat_privado: Boolean(expenseChat.pilotPhone(req.user.id)),
    whatsapp: collision
      ? "em_uso"
      : config.enabled
        ? config.pilot
          ? "piloto"
          : "ativo"
        : "pendente",
  });
});

router.post("/", async (req, res) => {
  const data = parse(registration, req.body);
  const {
    rows: [record],
  } = await pool.query(
    `INSERT INTO gastos_assinantes(nome,telefone,valor_acesso,valido_ate) VALUES($1,$2,$3,$4)
      ON CONFLICT(telefone) DO NOTHING RETURNING ${fields}`,
    [data.nome, data.telefone, data.valor_acesso, data.valido_ate],
  );
  if (!record)
    fail(
      "Já existe um assinante com esse número. Abra o cadastro para renovar o acesso.",
      409,
    );
  res.status(201).json(record);
});

router.patch("/:id", async (req, res) => {
  const data = parse(update, req.body);
  const {
    rows: [record],
  } = await pool.query(
    `WITH record AS (
       UPDATE gastos_assinantes SET nome=$2,valor_acesso=$3,valido_ate=$4,ativo=$5,atualizado_em=now(),
        convite_hash=CASE WHEN $5 AND $4>=${todaySQL} THEN convite_hash END,
        convite_expira_em=CASE WHEN $5 AND $4>=${todaySQL} THEN convite_expira_em END
       WHERE id=$1 RETURNING ${fields}
     ), revoked AS (
       UPDATE gastos_whatsapp_eventos SET estado='failed',resposta=NULL FROM record
       WHERE assinante_id=record.id AND estado='queued' AND (NOT record.ativo OR record.valido_ate::date<${todaySQL})
     ) SELECT * FROM record`,
    [
      parse(id, req.params.id),
      data.nome,
      data.valor_acesso,
      data.valido_ate,
      data.ativo,
    ],
  );
  if (!record) fail("Assinante não encontrado.", 404);
  res.json(record);
});

router.post("/:id/convite", async (req, res) => {
  const config = expenses.config();
  if (!config.enabled)
    fail(
      "O número próprio do assistente ainda aguarda conexão com o WhatsApp.",
      503,
    );
  const code = expenses.makeCode();
  const result = await pool.query(
    `UPDATE gastos_assinantes SET convite_hash=$2,convite_expira_em=now()+interval '48 hours',atualizado_em=now()
       WHERE id=$1 AND ativo AND valido_ate>=${todaySQL} AND vinculado_em IS NULL
         AND ($5::text IS NULL OR telefone=$5)
         AND NOT EXISTS (SELECT 1 FROM whatsapp_conexoes WHERE phone_number_id=$3 OR waba_id=$4)`,
    [
      parse(id, req.params.id),
      expenses.codeHash(code),
      config.phone,
      config.waba,
      config.recipient,
    ],
  );
  if (!result.rowCount)
    fail(
      "Confira se o assinante está ativo, ainda não vinculado e se o número do assistente está disponível.",
      409,
    );
  const url = new URL("https://wa.me/" + config.number);
  url.searchParams.set("text", "ATIVAR " + code);
  res.json({ url: url.href });
});

module.exports = router;
