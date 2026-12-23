require("dotenv").config({ path: "backend/.env", quiet: true });
const { randomBytes, randomUUID } = require("node:crypto");
const target = process.env.TEST_DATABASE_URL;
if (
  !target ||
  !new URL(target).pathname.endsWith("_test") ||
  target === process.env.DATABASE_URL
)
  throw new Error("Use um banco descartável _test.");
process.env.DATABASE_URL = target;
process.env.JWT_SECRET ||= randomBytes(32).toString("hex");

const request = require("supertest");
const app = require("../src/app");
const pool = require("../src/database/pool");
const migrate = require("../src/database/migrate");
const fixtures = require("./helpers/order-fixtures");
const admin = request.agent(app);
const otherAdmin = request.agent(app);
const terminal = request(app);
const config = "/api/admin/impressao";
const windows = "/api/impressao-estacao";
const poll = (key, impressora = "Térmica QA") =>
  terminal
    .post(windows + "/proximo")
    .set("Authorization", "Bearer " + key)
    .send({ impressora });
const ack = (key, job, estado) =>
  terminal
    .post(windows + "/resultado")
    .set("Authorization", "Bearer " + key)
    .send({ id: job.id, tentativa: job.tentativa, estado });
const customer = randomBytes(20).toString("hex");
let first, second;

async function order(slug, withExtras = false) {
  const menu = await terminal.get(`/api/${slug}/cardapio`).expect(200);
  const product = menu.body.produtos[0];
  return (
    await terminal
      .post(`/api/${slug}/pedidos`)
      .send({
        idempotencia: randomUUID(),
        cliente: { nome: "Cliente QA", telefone: "11988887777" },
        modalidade: "retirada",
        forma_pagamento: "pix",
        observacoes: "Sem talheres",
        itens: [
          {
            produto_id: product.id,
            quantidade: 1,
            ...(withExtras && {
              adicionais: product.grupos[0].adicionais.map(({ id }) => id),
            }),
          },
        ],
      })
      .expect(201)
  ).body;
}

beforeAll(async () => {
  await migrate();
  await pool.query("TRUNCATE estabelecimentos RESTART IDENTITY CASCADE");
  await fixtures(pool, customer);
  first = "hamburgueria-demo";
  second = "doces-demo";
  await admin
    .post("/api/admin/login")
    .send({ email: "admin@hamburguer.demo", senha: customer })
    .expect(200);
  await otherAdmin
    .post("/api/admin/login")
    .send({ email: "admin@doces.demo", senha: customer })
    .expect(200);
}, 30000);

afterAll(() => pool.end());

test("imprime somente pedidos novos da própria loja e não oferece o mesmo pedido duas vezes", async () => {
  expect((await admin.get(config).expect(200)).body.ativa).toBe(false);
  await terminal.post(config + "/chave").expect(401);
  await poll("chave-errada").expect(401);
  const old = await order(first);
  const { chave } = (await admin.post(config + "/chave").expect(201)).body;
  const otherKey = (await otherAdmin.post(config + "/chave").expect(201)).body
    .chave;
  await admin.patch(config).send({ ativa: true }).expect(409);
  await poll(chave).expect(200, { trabalho: null });
  await order(first);
  await admin.patch(config).send({ ativa: true }).expect(200);
  const fresh = await order(first, true);
  await order(second);
  await poll(otherKey).expect(200, { trabalho: null });
  await poll(chave, null).expect(200, { trabalho: null });
  const jobs = (
    await Promise.all([poll(chave).expect(200), poll(chave).expect(200)])
  )
    .map((r) => r.body.trabalho)
    .filter(Boolean);
  expect(jobs).toHaveLength(1);
  const job = jobs[0];
  expect(job.id).toBe(fresh.id);
  expect(job.id).not.toBe(old.id);
  expect(job.texto).toMatch(
    /Hamburguer Demo[\s\S]*Cliente QA[\s\S]*Sem talheres/,
  );
  expect(job.texto).toMatch(/Pedido #.*[\s\S]*Total:.*Pix[\s\S]*Retirada/);
  expect(job.texto).toContain(
    "SABORES E COMPLEMENTOS\n  Creme de Maracujá e Laranja",
  );
  expect(job.linhas).toEqual(
    expect.arrayContaining([
      { texto: "SABORES E COMPLEMENTOS", negrito: true },
      { texto: "  Creme de Maracujá e Laranja", negrito: false },
    ]),
  );
  expect(job.texto).not.toMatch(/[🔔💰📍*]/u);
  await ack(otherKey, job, "enviado").expect(404);
  await ack(chave, job, "enviado").expect(200);
  await ack(chave, job, "enviado").expect(200);
  await poll(chave).expect(200, { trabalho: null });

  const uncertain = await order(first);
  const attempt = (await poll(chave).expect(200)).body.trabalho;
  await pool.query(
    "UPDATE impressao_fila SET iniciada_em=now()-interval '3 minutes' WHERE pedido_id=$1",
    [uncertain.id],
  );
  await poll(chave).expect(200, { trabalho: null });
  expect((await admin.get(config).expect(200)).body.pedidosRevisar).toEqual([
    uncertain.numero,
  ]);
  await ack(chave, attempt, "enviado").expect(200);

  await admin.post(config + "/chave").expect(201);
  await poll(chave).expect(401);
  expect((await admin.get(config).expect(200)).body.ativa).toBe(false);
});
