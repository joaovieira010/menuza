const { randomBytes, randomUUID } = require("node:crypto");
const bcrypt = require("bcrypt");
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

const app = require("../src/app");
const pool = require("../src/database/pool");
const migrate = require("../src/database/migrate");
const base = "/api/superadmin/assistente-gastos";
const pilot = request.agent(app);
const otherAdmin = request.agent(app);
const password = randomBytes(18).toString("hex");
const pilotPhone = "5599981234567";
let pilotSubscriber, otherSubscriber;

beforeAll(async () => {
  await migrate();
  const hash = await bcrypt.hash(password, 4);
  for (const agent of [pilot, otherAdmin]) {
    const email = `chat-${randomUUID()}@example.test`;
    const {
      rows: [user],
    } = await pool.query(
      "INSERT INTO usuarios(email,senha_hash,papel) VALUES($1,$2,'SUPERADMIN') RETURNING id",
      [email, hash],
    );
    if (agent === pilot) process.env.GASTOS_CHAT_PILOTO_ADMIN_ID = user.id;
    await agent
      .post("/api/superadmin/login")
      .send({ email, senha: password })
      .expect(200);
  }
  const {
    rows: [first, second],
  } = await pool.query(
    `INSERT INTO gastos_assinantes(nome,telefone,valor_acesso,valido_ate)
     VALUES('Chat piloto',$1,0,'2099-12-31'),('Outro assinante',$2,0,'2099-12-31')
     RETURNING id`,
    [pilotPhone, "5599981234568"],
  );
  pilotSubscriber = first.id;
  otherSubscriber = second.id;
});

afterAll(() => pool.end());

test("chat privado exige a sessão e o cadastro do piloto e não duplica gastos", async () => {
  delete process.env.GASTOS_CHAT_PILOTO_TELEFONE;
  expect((await pilot.get(base).expect(200)).body.chat_privado).toBe(false);
  await pilot.get(base + "/chat").expect(404);

  process.env.GASTOS_CHAT_PILOTO_TELEFONE = pilotPhone;
  expect(
    (await pilot.get("/api/superadmin/me").expect(200)).body.chat_privado,
  ).toBe(true);
  expect(
    (await otherAdmin.get("/api/superadmin/me").expect(200)).body.chat_privado,
  ).toBe(false);
  expect((await pilot.get(base).expect(200)).body.chat_privado).toBe(true);
  expect((await otherAdmin.get(base).expect(200)).body.chat_privado).toBe(
    false,
  );
  await request(app)
    .get(base + "/chat")
    .expect(401);
  await otherAdmin.get(base + "/chat").expect(404);
  await otherAdmin
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "10 reais Uber" })
    .expect(404);
  await pilot
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "Oi", assinante_id: otherSubscriber })
    .expect(400);
  expect(
    (await pilot.get(base + "/chat").expect(200)).headers["cache-control"],
  ).toBe("no-store");

  await pool.query(
    `INSERT INTO gastos_pessoais(assinante_id,dia,valor,descricao,categoria)
     VALUES($1,(now() AT TIME ZONE 'America/Sao_Paulo')::date,200,'Existente','Mercado'),
           ($2,(now() AT TIME ZONE 'America/Sao_Paulo')::date,9000,'Privado','Mercado')`,
    [pilotSubscriber, otherSubscriber],
  );
  const message = { id: randomUUID(), mensagem: "10 reais Uber" };
  const [first, duplicate] = await Promise.all(
    [message, message].map((data) =>
      pilot
        .post(base + "/chat")
        .send(data)
        .expect(200),
    ),
  );
  expect(first.body).toEqual(duplicate.body);
  expect(first.body.resposta).toMatch(/Registrei #\d+:.*10,00.*Transporte/);
  await pilot
    .post(base + "/chat")
    .send({ ...message, mensagem: "20 reais Uber" })
    .expect(409);

  const { body: summary } = await pilot
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "resumo do mês" })
    .expect(200);
  expect(summary.resposta).toMatch(/Este mês.*12,00/);
  expect(summary.resposta).not.toContain("90,00");
  const { body: history } = await pilot.get(base + "/chat").expect(200);
  expect(history.mensagens).toEqual([first.body, summary]);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS total FROM gastos_pessoais WHERE assinante_id=$1",
    [pilotSubscriber],
  );
  expect(rows[0].total).toBe(2);
  await pool.query("UPDATE gastos_assinantes SET ativo=false WHERE id=$1", [
    pilotSubscriber,
  ]);
  await pilot.get(base + "/chat").expect(403);
  await pilot
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "Oi" })
    .expect(403);
});
