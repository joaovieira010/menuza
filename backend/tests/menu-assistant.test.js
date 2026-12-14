const { randomBytes } = require("node:crypto");
const request = require("supertest");
require("dotenv").config({ path: "backend/.env", quiet: true });

const target = process.env.TEST_DATABASE_URL;
if (
  !target ||
  !new URL(target).pathname.endsWith("_test") ||
  target === process.env.DATABASE_URL
)
  throw new Error(
    "Configure um TEST_DATABASE_URL descartável terminado em _test.",
  );
process.env.DATABASE_URL = target;
process.env.JWT_SECRET ||= randomBytes(40).toString("hex");
delete process.env.CARDAPIO_GROQ_API_KEY;

const app = require("../src/app");
const pool = require("../src/database/pool");
const migrate = require("../src/database/migrate");
const fixtures = require("./helpers/order-fixtures");

const password = randomBytes(20).toString("hex");
const menu = "/api/hamburgueria-demo/cardapio";
const anotherMenu = "/api/doces-demo/cardapio";
const ask = (path, mensagem) =>
  request(app).post(`${path}/assistente`).send({ mensagem });

beforeAll(async () => {
  await migrate();
  await pool.query("TRUNCATE estabelecimentos RESTART IDENTITY CASCADE");
  await fixtures(pool, password);
}, 30000);

afterAll(() => pool.end());

test("cada loja ativa e desativa o assistente sem mudar a configuração das demais", async () => {
  const initial = await request(app).get(menu).expect(200);
  expect(initial.body.loja.assistente_cardapio).toBe(false);
  await ask(menu, "Oi").expect(404);

  const admin = request.agent(app);
  await admin
    .post("/api/admin/login")
    .send({ email: "admin@hamburguer.demo", senha: password })
    .expect(200);
  const { loja } = initial.body;
  delete loja.assistente_cardapio;
  const save = (fields) =>
    admin
      .put("/api/admin/configuracoes")
      .send({ ...loja, ...fields })
      .expect(200);
  await save({
    assistente_cardapio: true,
    horarios: "Segunda a sábado, 18h às 23h",
  });
  expect(
    (await save({ horarios: "Terça a sábado, 18h às 23h" })).body
      .assistente_cardapio,
  ).toBe(true);
  expect(
    (await request(app).get(menu).expect(200)).body.loja.assistente_cardapio,
  ).toBe(true);

  const product = await ask(menu, "Quanto custa Aprox: 250 ml?").expect(200);
  expect(product.body.resposta).toMatch(/28,90/);
  expect(
    (await ask(menu, "Qual o horário?").expect(200)).body.resposta,
  ).toContain("Terça a sábado");
  expect(
    (await ask(menu, "Qual o valor da entrega?").expect(200)).body.resposta,
  ).toMatch(/5,00/);
  const contact = await ask(
    menu,
    "Tenho alergia. Aprox: 250 ml é seguro?",
  ).expect(200);
  expect(contact.body.whatsapp_url).toMatch(
    /^https:\/\/wa\.me\/5511999999999\?/,
  );
  await ask(menu, "x".repeat(351)).expect(400);
  await ask(anotherMenu, "Oi").expect(404);

  await save({ assistente_cardapio: false });
  await ask(menu, "Oi").expect(404);
});
