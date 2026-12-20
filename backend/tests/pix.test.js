require("dotenv").config({ path: "backend/.env", quiet: true });
const { randomBytes, randomUUID, createHmac } = require("node:crypto");
const target = process.env.TEST_DATABASE_URL;
if (
  !target ||
  !new URL(target).pathname.endsWith("_test") ||
  target === process.env.DATABASE_URL
)
  throw new Error("Use um banco descartável _test.");
Object.assign(process.env, {
  DATABASE_URL: target,
  JWT_SECRET: randomBytes(48).toString("hex"),
  MP_CLIENT_ID: "987654",
  MP_CLIENT_SECRET: "segredo-de-teste",
  MP_WEBHOOK_SECRET: "webhook-de-teste",
  MP_TOKEN_KEY: randomBytes(32).toString("hex"),
  MP_PIX_LIVE: "true",
  MP_PIX_FEE_BPS: "100",
});
const app = require("../src/app");
const pool = require("../src/database/pool");
const mp = require("../src/services/mercado-pago");
const fixtures = require("./helpers/order-fixtures");
const request = require("supertest");
const customer = request(app),
  storeA = request.agent(app),
  storeB = request.agent(app);
const shopA = "/api/hamburgueria-demo",
  shopB = "/api/doces-demo";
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
}, 30000);
afterAll(() => pool.end());
afterEach(() => jest.restoreAllMocks());

test("o Pix de teste fica disponível somente para a loja piloto", async () => {
  const previousPilot = process.env.MP_PIX_PILOT_SLUG;
  process.env.MP_PIX_LIVE = "false";
  process.env.MP_PIX_PILOT_SLUG = "hamburgueria-demo";
  try {
    const path = "/api/admin/pix";
    expect((await storeA.get(path).expect(200)).body).toMatchObject({
      disponivel: true,
      teste: true,
      comissao_bps: 0,
    });
    expect((await storeB.get(path).expect(200)).body.disponivel).toBe(false);
    await storeB.post(path + "/conectar").expect(503);
    await storeB.patch(path).send({ ativa: true }).expect(503);
    delete process.env.MP_PIX_PILOT_SLUG;
    await storeA.post(path + "/conectar").expect(503);
  } finally {
    process.env.MP_PIX_LIVE = "true";
    if (previousPilot === undefined) delete process.env.MP_PIX_PILOT_SLUG;
    else process.env.MP_PIX_PILOT_SLUG = previousPilot;
  }
});

test("split Pix isolado, com confirmação verificada e entrada única na fila e no relatório", async () => {
  const { body: before } = await customer.get(shopA + "/cardapio").expect(200);
  expect(before.loja.pix_online).toBeUndefined();
  const tid = before.loja.id;
  await pool.query(
    "INSERT INTO mercado_pago_lojas(estabelecimento_id,vendedor_id,credenciais,expira_em,producao) VALUES($1,'81234',$2,now()+interval '1 day',true)",
    [
      tid,
      mp.pack(
        { access_token: "token-ficticio", refresh_token: "renovar-ficticio" },
        tid,
      ),
    ],
  );
  await pool.query(
    "INSERT INTO impressao_estacoes(estabelecimento_id,credencial_hash,ativa) VALUES($1,'station-qa',true)",
    [tid],
  );
  await storeA.patch("/api/admin/pix").send({ ativa: true }).expect(200);
  expect(
    (await customer.get(shopA + "/cardapio")).body.loja.pix_online,
  ).toEqual({ teste: false });
  expect(
    (await customer.get(shopB + "/cardapio")).body.loja.pix_online,
  ).toBeUndefined();

  const ref = randomUUID();
  let payment = {
    id: 5678,
    external_reference: ref,
    collector_id: 81234,
    currency_id: "BRL",
    payment_method_id: "pix",
    transaction_amount: 28.9,
    live_mode: true,
    date_last_updated: "2026-01-01T12:00:00Z",
    status: "pending",
    point_of_interaction: { transaction_data: { qr_code: "PIX-CODIGO-TESTE" } },
  };
  const gateway = jest
    .spyOn(global, "fetch")
    .mockImplementation(async (url, options) => {
      expect(String(url)).toMatch(
        /^https:\/\/api\.mercadopago\.com\/v1\/payments(?:\/5678)?$/,
      );
      expect(options.headers.Authorization).toBe("Bearer token-ficticio");
      if (options.method === "POST") {
        expect(options.headers["X-Idempotency-Key"]).toBe(ref);
        expect(JSON.parse(options.body)).toMatchObject({
          application_fee: 0.29,
          transaction_amount: 28.9,
          payment_method_id: "pix",
        });
      }
      return Response.json(payment);
    });
  const payload = {
    idempotencia: ref,
    forma_pagamento: "pix",
    modalidade: "retirada",
    cliente: { nome: "Cliente teste", telefone: "11988887777" },
    pix_online: { email: "buyer@qa.test", cpf: "00000000000" },
    itens: [{ produto_id: before.produtos[0].id, quantidade: 1 }],
  };
  const { body: order } = await customer
    .post(shopA + "/pedidos")
    .send(payload)
    .expect(201);
  expect(order.pix).toMatchObject({
    estado: "pendente",
    qr: "PIX-CODIGO-TESTE",
  });
  await customer
    .post(shopA + "/pedidos")
    .send(payload)
    .expect(201);
  expect(gateway).toHaveBeenCalledTimes(1);
  await customer
    .post(shopB + "/pix/status")
    .send({ referencia: ref })
    .expect(404);
  expect(
    (
      await pool.query("SELECT * FROM impressao_fila WHERE pedido_id=$1", [
        order.id,
      ])
    ).rowCount,
  ).toBe(0);
  expect((await storeA.get("/api/admin/pedidos")).body).toHaveLength(0);
  const webhook = (signed = true) => {
    const manifest = "id:5678;request-id:qa;ts:1780000000;";
    const signature = createHmac("sha256", signed ? "webhook-de-teste" : "erro")
      .update(manifest)
      .digest("hex");
    return customer
      .post("/api/mercado-pago/webhook?data.id=5678")
      .set("x-request-id", "qa")
      .set("x-signature", `ts=1780000000,v1=${signature}`)
      .send({ type: "payment", user_id: "81234" });
  };
  payment = {
    ...payment,
    status: "approved",
    date_last_updated: "2026-01-01T12:01:00Z",
  };
  await webhook(false).expect(401);
  payment.collector_id = 1;
  await webhook().expect(200);
  expect(
    (await customer.post(shopA + "/pix/status").send({ referencia: ref })).body
      .estado,
  ).toBe("pendente");
  payment.collector_id = 81234;
  await webhook().expect(200);
  await webhook().expect(200);
  expect(
    (await customer.post(shopA + "/pix/status").send({ referencia: ref })).body
      .estado,
  ).toBe("approved");
  expect(
    (
      await pool.query("SELECT * FROM impressao_fila WHERE pedido_id=$1", [
        order.id,
      ])
    ).rowCount,
  ).toBe(1);
  expect((await storeA.get("/api/admin/pedidos")).body[0].pix_status).toBe(
    "approved",
  );
  const start = await pool.query(
    "SELECT to_char(now() AT TIME ZONE 'America/Sao_Paulo','YYYY-MM-DD') AS dia",
  );
  const relatorio =
    "/api/admin/relatorios?inicio=" +
    start.rows[0].dia +
    "&fim=" +
    start.rows[0].dia;
  expect((await storeA.get(relatorio).expect(200)).body).toMatchObject({
    pedidos: 1,
    total: "2890",
    ticket_medio: 2890,
  });
  expect((await storeB.get(relatorio).expect(200)).body.pedidos).toBe(0);
  payment = {
    ...payment,
    status: "refunded",
    date_last_updated: "2026-01-01T12:02:00Z",
  };
  await webhook().expect(200);
  expect((await storeA.get(relatorio).expect(200)).body.pedidos).toBe(0);
  expect(
    (await storeA.get("/api/admin/pedidos")).body[0].proximos_status,
  ).toEqual([]);
});
