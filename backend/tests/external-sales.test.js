const { randomBytes, randomUUID } = require("node:crypto");
const target = process.env.TEST_DATABASE_URL;
if (
  !target ||
  !new URL(target).pathname.endsWith("_test") ||
  target === process.env.DATABASE_URL
)
  throw new Error("Use um banco descartável _test.");
process.env.DATABASE_URL = target;
process.env.JWT_SECRET = randomBytes(48).toString("hex");

const app = require("../src/app");
const pool = require("../src/database/pool");
const fixtures = require("./helpers/order-fixtures");
const request = require("supertest");
const customer = request(app);
const storeA = request.agent(app);
const storeB = request.agent(app);
const password = randomBytes(24).toString("hex");

beforeAll(async () => {
  await require("../src/database/migrate")();
  await pool.query("TRUNCATE estabelecimentos RESTART IDENTITY CASCADE");
  await fixtures(pool, password);
  await storeA
    .post("/api/admin/login")
    .send({ email: "admin@hamburguer.demo", senha: password })
    .expect(200);
  await storeB
    .post("/api/admin/login")
    .send({ email: "admin@doces.demo", senha: password })
    .expect(200);
});
afterAll(() => pool.end());

test("vendas externas somam aos pedidos da loja, isolam a origem e saem do total no cancelamento", async () => {
  const dia = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "America/Sao_Paulo",
  }).format(new Date());
  const period = `?inicio=${dia}&fim=${dia}`;
  const external = "/api/admin/vendas-externas";
  const report = "/api/admin/relatorios" + period;
  const menu = (
    await customer.get("/api/hamburgueria-demo/cardapio").expect(200)
  ).body;
  await customer
    .post("/api/hamburgueria-demo/pedidos")
    .send({
      forma_pagamento: "dinheiro",
      modalidade: "retirada",
      cliente: { nome: "Cliente teste", telefone: "11988887777" },
      itens: [{ produto_id: menu.produtos[0].id, quantidade: 1 }],
    })
    .expect(201);
  const before = (await storeA.get(report).expect(200)).body;
  const sale = {
    idempotencia: randomUUID(),
    dia,
    total: 1250,
    forma_pagamento: "pix",
    descricao: "Venda no balcão",
  };
  await customer.post(external).send(sale).expect(401);
  await storeA
    .post(external)
    .send({ ...sale, dia: "2999-12-31" })
    .expect(400);
  const { body: created } = await storeA.post(external).send(sale).expect(201);
  const repeat = await storeA.post(external).send(sale).expect(200);
  expect(repeat.body.id).toBe(created.id);
  await storeA
    .post(external)
    .send({ ...sale, total: 1300 })
    .expect(409);
  expect((await storeA.get(external + period)).body.vendas).toHaveLength(1);
  expect((await storeB.get(external + period)).body.vendas).toHaveLength(0);
  await storeB.patch(`${external}/${created.id}/cancelar`).expect(404);
  expect((await storeA.get(report)).body).toMatchObject({
    pedidos: 2,
    total: String(Number(before.total) + 1250),
    produtos: before.produtos,
    origens: [
      before.origens[0],
      { origem: "externa", pedidos: 1, total: "1250" },
    ],
  });
  expect((await storeA.get("/api/admin/dashboard")).body.faturamento).toBe(
    Number(before.total) + 1250,
  );
  await storeA.patch(`${external}/${created.id}/cancelar`).expect(200);
  await storeA.patch(`${external}/${created.id}/cancelar`).expect(200);
  expect((await storeA.get(report)).body).toEqual(before);
  expect(
    (await storeA.get(external + period)).body.vendas[0].cancelado_em,
  ).toBeTruthy();
});
