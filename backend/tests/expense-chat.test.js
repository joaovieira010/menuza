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
  const message = { id: randomUUID(), mensagem: "10 reais Uber 🚗" };
  const [first, duplicate] = await Promise.all(
    [message, message].map((data) =>
      pilot
        .post(base + "/chat")
        .send(data)
        .expect(200),
    ),
  );
  expect(first.body).toEqual(duplicate.body);
  expect(first.body.icone).toBe("🚗");
  expect(first.body.resposta).toMatch(/^🚗 /);
  expect(first.body.resposta).toMatch(/Registrei #\d+:.*10,00.*Transporte/);
  await pilot
    .post(base + "/chat")
    .send({ ...message, mensagem: "20 reais Uber" })
    .expect(409);

  const { body: summary } = await pilot
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "resumo do mês 💜" })
    .expect(200);
  expect(summary.resposta).toMatch(/Este mês.*12,00/);
  expect(summary.resposta).toMatch(/^📊 /);
  expect(summary.icone).toBe("📊");
  expect(summary.resposta).toMatch(/🛒 Mercado:.*2,00/);
  expect(summary.resposta).toMatch(/🚗 Transporte:.*10,00/);
  expect(summary.resposta).not.toContain("90,00");
  const { body: history } = await pilot.get(base + "/chat").expect(200);
  expect(history.mensagens).toEqual([first.body, summary]);
  const { rows } = await pool.query(
    "SELECT count(*)::int AS total FROM gastos_pessoais WHERE assinante_id=$1",
    [pilotSubscriber],
  );
  expect(rows[0].total).toBe(2);
  const { body: recent } = await pilot
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "Últimos gastos" })
    .expect(200);
  expect(recent.icone).toBe("🧾");
  expect(recent.resposta).toMatch(/🚗 #\d+ · .*Uber/);
  await pool.query("UPDATE gastos_assinantes SET ativo=false WHERE id=$1", [
    pilotSubscriber,
  ]);
  await pilot.get(base + "/chat").expect(403);
  await pilot
    .post(base + "/chat")
    .send({ id: randomUUID(), mensagem: "Oi" })
    .expect(403);
});

test("link individual exige sua senha e a renovação mantém a mesma conversa", async () => {
  process.env.GASTOS_CHAT_PILOTO_TELEFONE = pilotPhone;
  await pool.query("UPDATE gastos_assinantes SET ativo=true WHERE id=$1", [
    pilotSubscriber,
  ]);
  const access = base + "/chat-acesso";
  const root = "/api/porquinho";
  const firstPassword = "primeira-senha-do-chat";
  const secondPassword = "segunda-senha-do-chat";
  const browser = request.agent(app);
  await otherAdmin.post(access).send({ senha: firstPassword }).expect(404);
  await request(app)
    .get(root + "/chat")
    .expect(401);
  const { body: first } = await pilot
    .post(access)
    .send({ senha: firstPassword })
    .expect(200);
  const url = new URL(first.url);
  expect(url.pathname).toBe("/assistente/poupi");
  await request(app).get("/assistente/conta-leve").expect(200);
  await request(app).get("/assistente/porquinho").expect(200);
  const oldLink = url.hash.slice(1);
  await browser
    .post(root + "/login")
    .send({ link: oldLink, senha: secondPassword })
    .expect(401);
  const success = await browser
    .post(root + "/login")
    .send({ link: oldLink, senha: firstPassword })
    .expect(200);
  expect(success.headers["set-cookie"][0]).toContain("HttpOnly");
  expect(success.headers["set-cookie"][0]).toContain("SameSite=Strict");
  const { body: before } = await pilot.get(base + "/chat").expect(200);
  expect((await browser.get(root + "/chat").expect(200)).body).toEqual(before);
  const { body: posted } = await browser
    .post(root + "/chat")
    .send({ id: randomUUID(), mensagem: "resumo do mês" })
    .expect(200);
  expect(posted.resposta).toMatch(/Este mês.*12,00/);
  const { body: second } = await pilot
    .post(access)
    .send({ senha: secondPassword })
    .expect(200);
  const newLink = new URL(second.url).hash.slice(1);
  expect(newLink).not.toBe(oldLink);
  await browser.get(root + "/chat").expect(401);
  await browser
    .post(root + "/login")
    .send({ link: oldLink, senha: firstPassword })
    .expect(401);
  await browser
    .post(root + "/login")
    .send({ link: newLink, senha: secondPassword })
    .expect(200);
  const { body: after } = await browser.get(root + "/chat").expect(200);
  expect(after.mensagens).toEqual([...before.mensagens, posted]);
  const olderIds = Array.from({ length: 42 }, () => randomUUID());
  await pool.query(
    `INSERT INTO gastos_chat_mensagens(assinante_id,id,mensagem,resposta,criado_em)
     SELECT $1,item,'Mensagem antiga','Resposta antiga',now()-interval '1 day' + i*interval '1 second'
     FROM unnest($2::uuid[]) WITH ORDINALITY AS previous(item,i)`,
    [pilotSubscriber, olderIds],
  );
  await pool.query(
    "UPDATE gastos_chat_mensagens SET mensagem=$1,resposta=$2 WHERE assinante_id=$3 AND id=$4",
    [
      "30 reais Mercado",
      "✅ Registrei #3: R$ 30,00 · Mercado · Mercado.",
      pilotSubscriber,
      olderIds[0],
    ],
  );
  const { body: recent } = await browser.get(root + "/chat").expect(200);
  expect(recent).toMatchObject({ mais: true });
  expect(recent.mensagens).toHaveLength(40);
  const { body: older } = await browser
    .get(root + "/chat")
    .query({ antes: recent.mensagens[0].id })
    .expect(200);
  expect(older.mais).toBe(false);
  expect(older.mensagens[0]).toMatchObject({
    mensagem: "30 reais Mercado",
    icone: "🛒",
    resposta: "🛒 Registrei #3: R$ 30,00 · Mercado · Mercado.",
  });
  const {
    rows: [original],
  } = await pool.query(
    "SELECT resposta FROM gastos_chat_mensagens WHERE assinante_id=$1 AND id=$2",
    [pilotSubscriber, olderIds[0]],
  );
  expect(original.resposta).toMatch(/^✅ /);
  expect([...older.mensagens, ...recent.mensagens].map(({ id }) => id)).toEqual(
    [...olderIds, ...after.mensagens.map(({ id }) => id)],
  );
  await browser
    .post(root + "/logout")
    .send({})
    .expect(200);
  await browser.get(root + "/chat").expect(401);
});

test("o Superadmin libera clientes individualmente e revogar um link preserva o histórico", async () => {
  const access = base + "/chat-acesso";
  const root = "/api/porquinho";
  const senha = "senha-ficticia-do-poupi";
  delete process.env.GASTOS_CHAT_LINKS_INDIVIDUAIS;
  await pilot.post(`${access}/${otherSubscriber}`).send({ senha }).expect(404);

  process.env.GASTOS_CHAT_LINKS_INDIVIDUAIS = "true";
  try {
    expect((await pilot.get(base).expect(200)).body.gerenciar_poupi).toBe(true);
    expect((await otherAdmin.get(base).expect(200)).body.gerenciar_poupi).toBe(
      false,
    );
    await otherAdmin
      .post(`${access}/${otherSubscriber}`)
      .send({ senha })
      .expect(404);
    const issue = async (subscriberId) => {
      const { body } = await pilot
        .post(`${access}/${subscriberId}`)
        .send({ senha })
        .expect(200);
      return new URL(body.url).hash.slice(1);
    };
    const firstLink = await issue(pilotSubscriber);
    const secondLink = await issue(otherSubscriber);
    expect(firstLink).not.toBe(secondLink);
    const first = request.agent(app);
    const second = request.agent(app);
    await first
      .post(root + "/login")
      .send({ link: firstLink, senha })
      .expect(200);
    await second
      .post(root + "/login")
      .send({ link: secondLink, senha })
      .expect(200);
    await second
      .post(root + "/chat")
      .send({
        id: randomUUID(),
        mensagem: "resumo do mês",
        assinante_id: pilotSubscriber,
      })
      .expect(400);
    const privateMessage = "25 reais padaria 🥐";
    const { body: saved } = await second
      .post(root + "/chat")
      .send({ id: randomUUID(), mensagem: privateMessage })
      .expect(200);
    expect(saved.icone).toBe("🍽️");
    expect(saved.resposta).toMatch(/^🍽️ .*25,00.*Alimentação/);
    const { body: firstHistory } = await first.get(root + "/chat").expect(200);
    expect(
      firstHistory.mensagens.some((entry) => entry.mensagem === privateMessage),
    ).toBe(false);
    const { body: secondHistory } = await second
      .get(root + "/chat")
      .expect(200);
    expect(secondHistory.mensagens).toEqual([saved]);
    const { body: secondSummary } = await second
      .post(root + "/chat")
      .send({ id: randomUUID(), mensagem: "resumo do mês" })
      .expect(200);
    expect(secondSummary.resposta).toMatch(/^📊 .*115,00/);
    const { body: firstSummary } = await first
      .post(root + "/chat")
      .send({ id: randomUUID(), mensagem: "resumo do mês" })
      .expect(200);
    expect(firstSummary.resposta).toMatch(/^📊 .*12,00/);

    await otherAdmin.delete(`${access}/${otherSubscriber}`).expect(404);
    await pilot.delete(`${access}/${otherSubscriber}`).expect(200);
    await second.get(root + "/chat").expect(401);
    await second
      .post(root + "/login")
      .send({ link: secondLink, senha })
      .expect(401);
    await first.get(root + "/chat").expect(200);
    const { body: registry } = await pilot.get(base).expect(200);
    expect(
      registry.assinantes.find(({ id }) => id === otherSubscriber).link_poupi,
    ).toBe(false);
    const renewedLink = await issue(otherSubscriber);
    await second
      .post(root + "/login")
      .send({ link: renewedLink, senha })
      .expect(200);
    expect(
      (await second.get(root + "/chat").expect(200)).body.mensagens,
    ).toEqual([saved, secondSummary]);
  } finally {
    delete process.env.GASTOS_CHAT_LINKS_INDIVIDUAIS;
  }
});
