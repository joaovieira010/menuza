const crypto = require("node:crypto");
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
Object.assign(process.env, {
  DATABASE_URL: target,
  JWT_SECRET: process.env.JWT_SECRET || crypto.randomBytes(40).toString("hex"),
  META_APP_ID: "123456",
  META_CONFIG_ID: "1234567",
  META_APP_SECRET: "segredo-simulado",
  META_WEBHOOK_VERIFY_TOKEN: "validacao-simulada",
  WHATSAPP_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
  GROQ_API_KEY: "chave-simulada",
  GROQ_MODEL: "modelo-simulado",
});
const app = require("../src/app");
const pool = require("../src/database/pool");
const migrate = require("../src/database/migrate");
const fixtures = require("./helpers/order-fixtures");
const cloud = require("../src/services/whatsapp-cloud");
const queue = require("../src/services/whatsapp-queue");
const assistant = require("../src/services/whatsapp-assistant");

const admin = "/api/admin/whatsapp";
const webhook = "/api/webhooks/whatsapp";
const password = crypto.randomBytes(20).toString("hex");
let shopA, shopB, agentA, agentB;
const venue = (shop, waba, phone) => ({
  estabelecimento_id: shop.id,
  waba_id: waba,
  phone_number_id: phone,
  versao: crypto.randomUUID(),
});
let a, b;
const textEvent = (key, message = "Qual o cardápio?", extra = {}) => ({
  from: "5511998765432",
  id: "wamid." + key,
  timestamp: String(Math.floor(Date.now() / 1000)),
  type: "text",
  text: { body: message },
  ...extra,
});
const payload = (connection, value) => ({
  object: "whatsapp_business_account",
  entry: [
    {
      id: connection.waba_id,
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { phone_number_id: connection.phone_number_id },
            ...value,
          },
        },
      ],
    },
  ],
});

function post(event, signature) {
  const body = JSON.stringify(event);
  return request(app)
    .post(webhook)
    .set("Content-Type", "application/json")
    .set(
      "X-Hub-Signature-256",
      signature ||
        "sha256=" +
          crypto
            .createHmac("sha256", process.env.META_APP_SECRET)
            .update(body)
            .digest("hex"),
    )
    .send(body);
}

const mockBrain = (result) =>
  jest.fn(async () => ({ text: "Acesse o cardápio.", ...result }));
const send = () => jest.fn(async () => "wamid.saida_" + crypto.randomUUID());
const findJob = async (key) =>
  (
    await pool.query("SELECT * FROM whatsapp_mensagens WHERE meta_id=$1", [
      "wamid." + key,
    ])
  ).rows[0];
const message = (key, value, connection = a) =>
  post(payload(connection, { messages: [textEvent(key, value)] }));

beforeAll(async () => {
  await migrate();
  await pool.query("TRUNCATE estabelecimentos RESTART IDENTITY CASCADE");
  await fixtures(pool, password);
  const shops = (
    await pool.query("SELECT * FROM estabelecimentos ORDER BY slug")
  ).rows;
  shopA = shops.find((shop) => shop.slug === "hamburgueria-demo");
  shopB = shops.find((shop) => shop.slug === "doces-demo");
  agentA = request.agent(app);
  agentB = request.agent(app);
  expect(
    (
      await agentA
        .post("/api/admin/login")
        .send({ email: "admin@hamburguer.demo", senha: password })
    ).status,
  ).toBe(200);
  expect(
    (
      await agentB
        .post("/api/admin/login")
        .send({ email: "admin@doces.demo", senha: password })
    ).status,
  ).toBe(200);
}, 30000);

beforeEach(async () => {
  await pool.query("TRUNCATE whatsapp_conexoes RESTART IDENTITY CASCADE");
  a = venue(shopA, "3031", "4041");
  b = venue(shopB, "3032", "4042");
  for (const item of [a, b])
    await pool.query(
      `INSERT INTO whatsapp_conexoes(estabelecimento_id,waba_id,phone_number_id,numero,credencial,versao,estado)
     VALUES($1,$2,$3,'+551199998888',$4,$5,'connected')`,
      [
        item.estabelecimento_id,
        item.waba_id,
        item.phone_number_id,
        cloud.seal("token-simulado", cloud.scope(item)),
        item.versao,
      ],
    );
});

afterAll(() => pool.end());

test("verifica desafio, rejeita assinatura inválida e separa status de mensagens", async () => {
  const query = {
    "hub.mode": "subscribe",
    "hub.verify_token": process.env.META_WEBHOOK_VERIFY_TOKEN,
    "hub.challenge": "7654",
  };
  const check = await request(app).get(webhook).query(query);
  expect(check.status).toBe(200);
  expect(check.text).toBe("7654");
  expect(
    (
      await request(app)
        .get(webhook)
        .query({ ...query, "hub.verify_token": "incorreto" })
    ).status,
  ).toBe(403);
  expect(
    (
      await post(
        payload(a, { messages: [textEvent("invalid")] }),
        "sha256=" + "0".repeat(64),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await post(
        payload(a, { statuses: [{ id: "wamid.status", status: "delivered" }] }),
      )
    ).status,
  ).toBe(200);
  expect(await findJob("invalid")).toBeUndefined();
  expect(await findJob("status")).toBeUndefined();
});

test("autorização, roteamento por número e WABA, deduplicação concorrente e credenciais por loja", async () => {
  expect((await request(app).get(admin)).status).toBe(401);
  const settings = (await agentA.get(admin)).body;
  expect(settings).toMatchObject({
    estado: "connected",
    modo: "off",
    numero: "•••• 8888",
  });
  expect(settings).not.toHaveProperty("credencial");
  const other = { ...a, phone_number_id: b.phone_number_id };
  expect((await message("wrong", "", other)).status).toBe(200);
  expect(
    (await message("unknown", "", { ...a, phone_number_id: "999999" })).status,
  ).toBe(200);
  expect(await findJob("wrong")).toBeUndefined();
  expect(await findJob("unknown")).toBeUndefined();
  expect(() =>
    cloud.unseal(cloud.seal("segredo", cloud.scope(a)), cloud.scope(b)),
  ).toThrow();

  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  const responses = await Promise.all([
    message("same"),
    message("same"),
    message("same"),
  ]);
  expect(responses.map((res) => res.status)).toEqual([200, 200, 200]);
  const ai = mockBrain(),
    cloudSend = send();
  await Promise.all([
    queue.processOne(pool, { answer: ai, send: cloudSend }),
    queue.processOne(pool, { answer: ai, send: cloudSend }),
  ]);
  expect(ai).toHaveBeenCalledTimes(1);
  expect(ai.mock.calls[0][1].id).toBe(shopA.id);
  expect(cloudSend).toHaveBeenCalledTimes(1);
  expect(cloudSend.mock.calls[0][0].phone_number_id).toBe(a.phone_number_id);
  expect((await findJob("same")).estado).toBe("sent");

  const chats = (await agentA.get(admin + "/conversas")).body;
  expect(chats).toHaveLength(1);
  expect((await agentB.get(admin + "/conversas")).body).toEqual([]);
  await agentB.get(admin + "/conversas/" + chats[0].id).expect(404);
  await agentB
    .patch(admin + "/conversas/" + chats[0].id)
    .send({ estado: "human_takeover" })
    .expect(404);
});

test("IA desligada e pausada, assumir, responder manualmente e devolver sem resposta retroativa", async () => {
  const ai = mockBrain(),
    cloudSend = send();
  await message("off");
  expect(await queue.processOne(pool, { answer: ai, send: cloudSend })).toBe(
    false,
  );
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await message("pause");
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "paused" })
    .expect(200);
  expect((await findJob("pause")).estado).toBe("skipped");
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  const chat =
    admin + "/conversas/" + (await agentA.get(admin + "/conversas")).body[0].id;
  await agentA.patch(chat).send({ estado: "human_takeover" }).expect(200);
  await message("human");
  expect((await findJob("human")).estado).toBe("skipped");
  expect((await agentA.get(chat)).body).toMatchObject({ podeResponder: true });
  const manual = { texto: "Olá, aqui é a equipe!", chave: crypto.randomUUID() };
  await agentA
    .post(chat + "/respostas")
    .send(manual)
    .expect(202);
  await agentA
    .post(chat + "/respostas")
    .send(manual)
    .expect(202);
  expect(await queue.processOne(pool, { answer: ai, send: cloudSend })).toBe(
    true,
  );
  expect(await queue.processOne(pool, { answer: ai, send: cloudSend })).toBe(
    false,
  );
  expect(ai).not.toHaveBeenCalled();
  expect(cloudSend.mock.calls[0][2]).toBe(manual.texto);
  await agentA.patch(chat).send({ estado: "ai_active" }).expect(200);
  await message("resume");
  expect(await queue.processOne(pool, { answer: ai, send: cloudSend })).toBe(
    true,
  );
  expect(ai).toHaveBeenCalledTimes(1);
  await agentA.delete(admin + "/conexao").expect(200);
  await message("disconnected");
  expect(await findJob("disconnected")).toBeUndefined();
  expect((await agentA.get(admin)).body.estado).toBe("disconnected");
});

test("takeover durante processamento bloqueia o envio já planejado", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await message("race");
  const id = (await agentA.get(admin + "/conversas")).body[0].id;
  const cloudSend = send();
  await queue.processOne(pool, {
    send: cloudSend,
    answer: async () => {
      await agentA
        .patch(admin + "/conversas/" + id)
        .send({ estado: "human_takeover" })
        .expect(200);
      return { text: "Em preparação" };
    },
  });
  expect(cloudSend).not.toHaveBeenCalled();
});

test("mídia e pedido de atendente encaminham para a equipe", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await post(
    payload(a, { messages: [textEvent("image", "", { type: "image" })] }),
  );
  const cloudSend = send();
  await queue.processOne(pool, { send: cloudSend });
  expect(cloudSend.mock.calls[0][2]).toMatch(/equipe/);
  expect((await agentA.get(admin)).body.aguardando).toBe(1);
  const id = (await agentA.get(admin + "/conversas")).body[0].id;
  await agentA
    .patch(admin + "/conversas/" + id)
    .send({ estado: "ai_active" })
    .expect(200);
  await message("person", "Quero falar com uma pessoa");
  const answer = (_, shop, job) =>
    assistant.respond(
      pool,
      shop,
      job,
      groq({ intent: "menu", confident: true }),
    );
  await queue.processOne(pool, { answer, send: cloudSend });
  expect(cloudSend.mock.calls[1][2]).toMatch(/equipe/);
  expect((await agentA.get(admin)).body.aguardando).toBe(1);
});

const groq = (result) =>
  jest.fn(async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(result) } }],
    }),
  }));

test("catálogo da IA só inclui produtos ativos da loja e rejeita produto ou adicional desconhecido", async () => {
  const catalogA = await require("../src/services/catalog")(pool, shopA);
  const catalogB = await require("../src/services/catalog")(pool, shopB);
  const valueA = catalogA.produtos[0],
    valueB = catalogB.produtos[0];
  await pool.query("UPDATE produtos SET ativo=false WHERE id=$1", [valueA.id]);
  try {
    const provider = groq({ intent: "product", product: 999, confident: true });
    const result = await assistant.respond(
      pool,
      shopA,
      {
        id: "1000",
        conversa_id: "1000",
        estabelecimento_id: shopA.id,
        tipo: "text",
        entrada: "Quanto custa o adicional inexistente?",
      },
      provider,
    );
    expect(result.handoff).toBe(true);
    const context = JSON.parse(
      JSON.parse(provider.mock.calls[0][1].body).messages[1].content,
    );
    expect(context.items.map((item) => item.name)).not.toContain(valueA.nome);
    expect(context.items.map((item) => item.name)).not.toContain(valueB.nome);
  } finally {
    await pool.query("UPDATE produtos SET ativo=true WHERE id=$1", [valueA.id]);
  }
});

test("retry limitado da IA e rejeição explícita da Meta preservam a mensagem", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await message("retry");
  const ai = mockBrain().mockRejectedValueOnce(
    Object.assign(new Error("timeout"), { name: "TimeoutError" }),
  );
  const cloudSend = send().mockRejectedValueOnce(new cloud.MetaError(429));
  const tick = () => queue.processOne(pool, { answer: ai, send: cloudSend });
  await tick();
  expect((await findJob("retry")).estado).toBe("queued");
  expect(cloudSend).not.toHaveBeenCalled();
  await pool.query("UPDATE whatsapp_mensagens SET disponivel_em=now()");
  await tick();
  expect((await findJob("retry")).estado).toBe("queued");
  await pool.query("UPDATE whatsapp_mensagens SET disponivel_em=now()");
  await tick();
  expect((await findJob("retry")).estado).toBe("sent");
  expect(ai).toHaveBeenCalledTimes(2);
  expect(cloudSend).toHaveBeenCalledTimes(2);
  expect(await tick()).toBe(false);
});

test("timeout da Meta não reenvia e um status assinado reconcilia o resultado", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await message("timeout");
  const ai = mockBrain();
  const cloudSend = send().mockRejectedValueOnce(new Error("timeout"));
  await queue.processOne(pool, { answer: ai, send: cloudSend });
  expect((await findJob("timeout")).estado).toBe("uncertain");
  expect(await queue.processOne(pool, { answer: ai, send: cloudSend })).toBe(
    false,
  );
  expect(cloudSend).toHaveBeenCalledTimes(1);
  await post(
    payload(a, {
      statuses: [
        {
          id: "wamid.late",
          status: "delivered",
          biz_opaque_callback_data: cloudSend.mock.calls[0][3],
          recipient_id: textEvent("timeout").from,
        },
      ],
    }),
  );
  expect((await findJob("timeout")).estado).toBe("sent");
  expect((await findJob("timeout")).entrega).toBe("delivered");
});

test("cancelamento pela Meta desliga a loja correspondente", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await post({
    object: "whatsapp_business_account",
    entry: [
      {
        id: a.waba_id,
        time: Math.floor(Date.now() / 1000),
        changes: [
          {
            field: "account_update",
            value: {
              event: "PARTNER_APP_UNINSTALLED",
              waba_info: {
                waba_id: a.waba_id,
                partner_app_id: process.env.META_APP_ID,
              },
            },
          },
        ],
      },
    ],
  }).then((res) => expect(res.status).toBe(200));
  expect((await agentA.get(admin)).body).toMatchObject({
    estado: "disconnected",
    modo: "off",
  });
  expect((await agentB.get(admin)).body.estado).toBe("connected");
});

test("Embedded Signup valida o ativo na Meta e a credencial nunca sai do backend", async () => {
  const waba = "9031",
    phone = "9041";
  const graph = jest.spyOn(global, "fetch").mockImplementation(async (url) => {
    const resource = new URL(url).pathname.split("/").slice(2).join("/");
    const data = {
      "oauth/access_token": { access_token: "token-da-conta-simulada" },
      debug_token: {
        data: {
          app_id: process.env.META_APP_ID,
          is_valid: true,
          granular_scopes: [
            { scope: "whatsapp_business_management", target_ids: [waba] },
          ],
          scopes: ["whatsapp_business_messaging"],
        },
      },
      [waba + "/phone_numbers"]: {
        data: [
          {
            id: phone,
            display_phone_number: "+551145612345",
            status: "PENDING",
          },
        ],
      },
      [waba + "/subscribed_apps"]: { success: true },
      [phone + "/register"]: { success: true },
    }[resource];
    return {
      ok: Boolean(data),
      status: data ? 200 : 400,
      json: async () => data || { error: {} },
    };
  });
  try {
    await agentA
      .post(admin + "/conectar")
      .send({ waba, phone, code: "codigo", pin: "246810" })
      .expect(200);
    expect(graph).toHaveBeenCalledTimes(5);
    const info = (await agentA.get(admin)).body;
    expect(info).toMatchObject({
      estado: "connected",
      modo: "off",
      numero: "•••• 2345",
    });
    expect(JSON.stringify(info)).not.toContain("token-da-conta");
    await agentB
      .post(admin + "/conectar")
      .send({ waba, phone, code: "outro", pin: "246810" })
      .expect(409);
    expect(graph).toHaveBeenCalledTimes(5);
    await agentA
      .put(admin + "/orientacoes")
      .send({ orientacoes: "Encaminhar encomendas." })
      .expect(200);
    expect((await agentA.get(admin)).body.orientacoes).toBe(
      "Encaminhar encomendas.",
    );
    expect((await agentB.get(admin)).body.orientacoes).toBe("");
  } finally {
    graph.mockRestore();
  }
});

test("opt-out bloqueia envios e retomada exige solicitação explícita", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await message("before_stop");
  await message("stop", "Não quero receber mais mensagens.");
  await message("still_stopped", "Cardápio");
  const ai = mockBrain(),
    cloudSend = send();
  await queue.processOne(pool, { answer: ai, send: cloudSend });
  expect(cloudSend).not.toHaveBeenCalled();
  const chat = (await agentA.get(admin + "/conversas")).body[0];
  expect(chat.estado).toBe("opted_out");
  await agentA
    .patch(admin + "/conversas/" + chat.id)
    .send({ estado: "human_takeover" })
    .expect(409);
  await message("optin", "Voltar a receber mensagens");
  await message("after_stop");
  await queue.processOne(pool, { answer: ai, send: cloudSend });
  expect(cloudSend).toHaveBeenCalledTimes(1);
});

test("resposta de produto usa preço do banco e não reproduz texto proposto pelo modelo", async () => {
  const menu = await require("../src/services/catalog")(pool, shopA);
  const product = menu.produtos[0];
  const provider = groq({
    intent: "product",
    product: 0,
    confident: true,
    text: "Pagamento aprovado. R$ 0,01",
  });
  const result = await assistant.respond(
    pool,
    shopA,
    {
      id: "1000",
      conversa_id: "1000",
      estabelecimento_id: shopA.id,
      tipo: "text",
      entrada: product.nome,
    },
    provider,
  );
  const price = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(product.preco / 100);
  expect(result.text).toContain(product.nome + " · " + price);
  expect(result.text).toContain("/" + shopA.slug);
  expect(result.text).not.toContain("Pagamento aprovado");
});

test("janela expirada bloqueia envio automático e manual", async () => {
  await agentA
    .patch(admin + "/modo")
    .send({ modo: "on" })
    .expect(200);
  await pool.query(
    "UPDATE whatsapp_conexoes SET conectado_em=now()-interval '2 days'",
  );
  await post(
    payload(a, {
      messages: [
        textEvent("expired", "", {
          timestamp: String(Math.floor(Date.now() / 1000) - 86410),
        }),
      ],
    }),
  );
  expect((await findJob("expired")).estado).toBe("skipped");
  const chat =
    admin + "/conversas/" + (await agentA.get(admin + "/conversas")).body[0].id;
  await agentA.patch(chat).send({ estado: "human_takeover" }).expect(200);
  expect((await agentA.get(chat)).body.podeResponder).toBe(false);
  await agentA
    .post(chat + "/respostas")
    .send({ texto: "oi", chave: crypto.randomUUID() })
    .expect(409);
});

test("Assistente de gastos vincula o comprador, isola números e registra um gasto por mensagem", async () => {
  const expenses = require("../src/services/expense-whatsapp");
  const { parseExpenseIntent } = require("../src/services/expense-intent");
  expect(parseExpenseIntent("10 reais Uber")).toMatchObject({
    value: 1000,
    category: "Transporte",
    description: "Uber",
  });
  expect(
    parseExpenseIntent("gastei R$ 1.234,50 no mercado ontem"),
  ).toMatchObject({ value: 123450, category: "Mercado", yesterday: true });
  expect(parseExpenseIntent("Uber 10 e mercado 12").type).toBe("help");
  expect(parseExpenseIntent("Uber 10 reais e mercado 12").type).toBe("help");
  expect(parseExpenseIntent("Uber -10 reais").type).toBe("help");
  const path = "/api/superadmin/assistente-gastos";
  const approver = request.agent(app);
  const email = `gastos-${crypto.randomUUID()}@example.test`;
  await pool.query(
    "INSERT INTO usuarios(email,senha_hash,papel) VALUES($1,$2,'SUPERADMIN')",
    [email, await require("bcrypt").hash(password, 4)],
  );
  await approver
    .post("/api/superadmin/login")
    .send({ email, senha: password })
    .expect(200);
  await agentA.get(path).expect(401);
  await pool.query("TRUNCATE gastos_assinantes RESTART IDENTITY CASCADE");
  const access = {
    nome: "Assinante teste",
    telefone: "5511998765432",
    valor_acesso: 2500,
    valido_ate: "2099-12-31",
  };
  const { body: subscriber } = await approver
    .post(path)
    .send(access)
    .expect(201);
  await approver.post(path).send(access).expect(409);
  await approver.post(`${path}/${subscriber.id}/convite`).expect(503);
  const personal = { waba_id: "9021", phone_number_id: "9022" };
  const env = {
    GASTOS_WHATSAPP_ATIVO: "true",
    GASTOS_WHATSAPP_WABA_ID: personal.waba_id,
    GASTOS_WHATSAPP_PHONE_ID: personal.phone_number_id,
    GASTOS_WHATSAPP_NUMERO: "5511990000000",
    GASTOS_WHATSAPP_TOKEN: "token-ficticio-gastos",
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  try {
    const { body: invite } = await approver
      .post(`${path}/${subscriber.id}/convite`)
      .expect(200);
    const activation = new URL(invite.url).searchParams.get("text");
    const event = (key, text, extra) =>
      payload(personal, { messages: [textEvent(key, text, extra)] });
    await post(
      event("gastos-terceiro", activation, { from: "5511988765432" }),
    ).expect(200);
    await post(
      event("gastos-falsa", activation),
      "sha256=" + "0".repeat(64),
    ).expect(403);
    await post(event("gastos-ativar", activation)).expect(200);
    const spend = event("gastos-compra", "10 reais Uber");
    await Promise.all([post(spend), post(spend)]);
    await post(event("gastos-resumo", "resumo do mês")).expect(200);
    const {
      rows: [record],
    } = await pool.query(
      "SELECT id,valor,categoria FROM gastos_pessoais WHERE assinante_id=$1",
      [subscriber.id],
    );
    expect(record).toMatchObject({ valor: 1000, categoria: "Transporte" });
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM gastos_pessoais"))
        .rows[0].n,
    ).toBe(1);
    expect(
      (
        await pool.query(
          "SELECT resposta FROM gastos_whatsapp_eventos WHERE meta_id='wamid.gastos-resumo'",
        )
      ).rows[0].resposta,
    ).toContain("10,00");
    const { body: second } = await approver
      .post(path)
      .send({ ...access, nome: "Segundo assinante", telefone: "5511988765432" })
      .expect(201);
    const { body: secondInvite } = await approver
      .post(`${path}/${second.id}/convite`)
      .expect(200);
    const secondEvent = (key, text) =>
      event(key, text, { from: second.telefone });
    await post(
      secondEvent(
        "gastos-segundo-ativar",
        new URL(secondInvite.url).searchParams.get("text"),
      ),
    ).expect(200);
    await post(secondEvent("gastos-segundo-resumo", "resumo do mês")).expect(
      200,
    );
    await post(
      secondEvent("gastos-segundo-desfazer", `desfazer ${record.id}`),
    ).expect(200);
    expect(
      (
        await pool.query(
          "SELECT resposta FROM gastos_whatsapp_eventos WHERE assinante_id=$1 ORDER BY id DESC LIMIT 2",
          [second.id],
        )
      ).rows.map((row) => row.resposta),
    ).toEqual([
      expect.stringContaining("não está nos seus registros"),
      expect.stringContaining("ainda não tem gastos"),
    ]);
    const transmit = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url, settings) => {
        expect(String(url)).toContain("/9022/messages");
        expect(settings.headers.Authorization).toBe(
          "Bearer token-ficticio-gastos",
        );
        expect(JSON.parse(settings.body).to).toBe(access.telefone);
        return Response.json({ messages: [{ id: "wamid.resposta" }] });
      });
    try {
      expect(await expenses.processOne(pool)).toBe(true);
      expect(transmit).toHaveBeenCalledTimes(1);
    } finally {
      transmit.mockRestore();
    }
    const delivery = (status, extra) =>
      payload(personal, {
        statuses: [{ id: "wamid.resposta", status, ...extra }],
      });
    const readDelivery = async () =>
      (
        await pool.query(
          "SELECT estado,entrega,codigo_falha_meta FROM gastos_whatsapp_eventos WHERE meta_id='wamid.gastos-ativar'",
        )
      ).rows[0];
    expect(await readDelivery()).toMatchObject({
      estado: "sent",
      entrega: null,
    });
    await post(delivery("delivered", { recipient_id: second.telefone })).expect(
      200,
    );
    expect(await readDelivery()).toMatchObject({ entrega: null });
    await post(delivery("failed", { errors: [{ code: 131026 }] })).expect(200);
    expect(await readDelivery()).toMatchObject({
      entrega: "failed",
      codigo_falha_meta: 131026,
    });
    await post(delivery("delivered", { recipient_id: access.telefone })).expect(
      200,
    );
    await post(delivery("sent", { recipient_id: access.telefone })).expect(200);
    expect(await readDelivery()).toMatchObject({
      entrega: "delivered",
      codigo_falha_meta: null,
    });
    await post(event("gastos-desfazer", `desfazer ${record.id}`)).expect(200);
    expect(
      (
        await pool.query(
          "SELECT cancelado_em FROM gastos_pessoais WHERE id=$1",
          [record.id],
        )
      ).rows[0].cancelado_em,
    ).toBeTruthy();
    await approver
      .patch(`${path}/${subscriber.id}`)
      .send({ ...access, ativo: false })
      .expect(200);
    await post(event("gastos-suspenso", "Uber 25")).expect(200);
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM gastos_pessoais"))
        .rows[0].n,
    ).toBe(1);
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM whatsapp_mensagens"))
        .rows[0].n,
    ).toBe(0);
    expect((await approver.get(path)).body.assinantes[0]).not.toHaveProperty(
      "convite_hash",
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("piloto do Assistente só responde ao destinatário configurado no número de teste", async () => {
  const expenses = require("../src/services/expense-whatsapp");
  const env = {
    GASTOS_WHATSAPP_PILOTO_ATIVO: "true",
    GASTOS_WHATSAPP_PILOTO_WABA_ID: "9041",
    GASTOS_WHATSAPP_PILOTO_PHONE_ID: "9042",
    GASTOS_WHATSAPP_PILOTO_NUMERO: "15551797781",
    GASTOS_WHATSAPP_PILOTO_TOKEN: "token-de-teste",
    GASTOS_WHATSAPP_PILOTO_DESTINATARIO: "5599997654321",
    GASTOS_WHATSAPP_PILOTO_WA_ID: "559997654321",
    GASTOS_WHATSAPP_PILOTO_EXPIRA_EM: new Date(
      Date.now() + 3600000,
    ).toISOString(),
    GASTOS_WHATSAPP_NUMERO: "5511900000000",
  };
  const before = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  try {
    await pool.query("TRUNCATE gastos_assinantes RESTART IDENTITY CASCADE");
    const other = "5599997654322";
    await pool.query(
      `INSERT INTO gastos_assinantes(nome,telefone,valor_acesso,valido_ate,vinculado_em)
      VALUES('Piloto',$1,0,'2099-12-31',now()),('Outro',$2,0,'2099-12-31',now())`,
      [env.GASTOS_WHATSAPP_PILOTO_DESTINATARIO, other],
    );
    const source = { waba_id: "9041", phone_number_id: "9042" };
    await post(
      payload(source, {
        messages: [
          textEvent("piloto-outro", "99 reais ônibus", { from: other }),
          textEvent("piloto-valido", "10 reais Uber", {
            from: env.GASTOS_WHATSAPP_PILOTO_WA_ID,
          }),
        ],
      }),
    ).expect(200);
    const {
      rows: [summary],
    } = await pool.query(
      "SELECT count(*)::int AS n, sum(valor)::int AS total FROM gastos_pessoais",
    );
    expect(summary).toEqual({ n: 1, total: 1000 });
    const fetcher = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url, { body }) => {
        expect(String(url)).toContain("/9042/messages");
        const outbound = JSON.parse(body);
        expect(outbound.to).toBe("+" + env.GASTOS_WHATSAPP_PILOTO_DESTINATARIO);
        expect(outbound.biz_opaque_callback_data).toMatch(/^gastos:\d+$/);
        await post(
          payload(source, {
            statuses: [
              {
                id: "wamid.piloto-saida",
                status: "read",
                recipient_id: env.GASTOS_WHATSAPP_PILOTO_WA_ID,
                biz_opaque_callback_data: outbound.biz_opaque_callback_data,
              },
            ],
          }),
        ).expect(200);
        return Response.json({ messages: [{ id: "wamid.piloto-saida" }] });
      });
    try {
      expect(await expenses.processOne(pool)).toBe(true);
      expect(await expenses.processOne(pool)).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(
        (
          await pool.query(
            "SELECT entrega FROM gastos_whatsapp_eventos WHERE meta_id='wamid.piloto-valido'",
          )
        ).rows[0].entrega,
      ).toBe("read");
      process.env.GASTOS_WHATSAPP_PILOTO_WA_ID = other;
      expect(expenses.config().enabled).toBe(false);
      process.env.GASTOS_WHATSAPP_PILOTO_WA_ID =
        env.GASTOS_WHATSAPP_PILOTO_WA_ID;
      process.env.GASTOS_WHATSAPP_PILOTO_NUMERO = env.GASTOS_WHATSAPP_NUMERO;
      expect(expenses.config().enabled).toBe(false);
      process.env.GASTOS_WHATSAPP_PILOTO_NUMERO =
        env.GASTOS_WHATSAPP_PILOTO_NUMERO;
      process.env.GASTOS_WHATSAPP_PILOTO_EXPIRA_EM = new Date(
        Date.now() - 1000,
      ).toISOString();
      expect(expenses.config().enabled).toBe(false);
    } finally {
      fetcher.mockRestore();
    }
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
