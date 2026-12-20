const {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} = require("node:crypto");
const { fail } = require("./billing");
const env = require("../config/env");
const oauthErrors = new Set([
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "unauthorized_client",
  "unsupported_grant_type",
  "forbidden",
]);
const paymentErrors = new Set([
  "bad_request",
  "forbidden",
  "internal_error",
  "invalid_credentials",
  "invalid_request",
  "invalid_users_involved",
  "unauthorized",
  "PA_UNAUTHORIZED_RESULT_FROM_POLICIES",
]);

function config() {
  const {
    MP_CLIENT_ID: client,
    MP_CLIENT_SECRET: secret,
    MP_WEBHOOK_SECRET: webhook,
    MP_TOKEN_KEY: key,
    MP_PIX_PILOT_SLUG: pilotSlug,
    MP_PIX_LIVE,
    MP_PIX_FEE_BPS,
  } = process.env;
  const live = MP_PIX_LIVE === "true";
  const fee = /^\d{1,4}$/.test(MP_PIX_FEE_BPS || "")
    ? Number(MP_PIX_FEE_BPS)
    : null;
  return {
    client,
    secret,
    webhook,
    key,
    live,
    fee,
    pilotSlug,
    callback: env.origin + "/api/mercado-pago/retorno",
    ready: Boolean(
      /^\d+$/.test(client || "") &&
      secret &&
      webhook &&
      /^[a-f\d]{64}$/i.test(key || "") &&
      (live ? fee > 0 && fee < 10000 : Boolean(pilotSlug)),
    ),
  };
}

function availableForStore(settings, slug) {
  return settings.ready && (settings.live || settings.pilotSlug === slug);
}

const digest = (value, encoding = "hex") =>
  createHash("sha256").update(value).digest(encoding);
const validId = (value) => /^\d{1,24}$/.test(String(value));
function pack(value, tenant) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(config().key, "hex"),
    iv,
  );
  cipher.setAAD(Buffer.from(`mercado-pago:${tenant}`));
  const data = Buffer.concat([
    cipher.update(JSON.stringify(value)),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}
function unpack(value, tenant) {
  const data = Buffer.from(value, "base64");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(config().key, "hex"),
    data.subarray(0, 12),
  );
  cipher.setAAD(Buffer.from(`mercado-pago:${tenant}`));
  cipher.setAuthTag(data.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([
      cipher.update(data.subarray(28)),
      cipher.final(),
    ]).toString(),
  );
}

async function request(path, { token, body, idempotency } = {}) {
  let response;
  try {
    response = await fetch("https://api.mercadopago.com" + path, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(6500),
      headers: {
        ...(token && { Authorization: "Bearer " + token }),
        ...(body && { "Content-Type": "application/json" }),
        ...(idempotency && { "X-Idempotency-Key": idempotency }),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.ok) return await response.json();
    if (path === "/oauth/token") {
      const { error } = (await response.json().catch(() => null)) ?? {};
      console.warn("Mercado Pago recusou token OAuth", {
        status: response.status,
        code: oauthErrors.has(error) ? error : "unknown",
      });
    }
    if (path === "/v1/payments" && !config().live) {
      const requestId = response.headers.get("x-request-id");
      const { error, cause } = (await response.json().catch(() => null)) ?? {};
      const codes = (Array.isArray(cause) ? cause : [])
        .slice(0, 5)
        .map((item) => String(item?.code ?? ""))
        .filter((code) => /^\d{1,6}$/.test(code) || paymentErrors.has(code));
      console.warn("Mercado Pago recusou Pix de teste", {
        status: response.status,
        code: paymentErrors.has(error) ? error : "unknown",
        causes: codes,
        requestId: /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(
          requestId || "",
        )
          ? requestId
          : null,
      });
    }
  } catch {
    fail("Mercado Pago indisponível. Tente novamente em instantes.", 502);
  }
  fail(
    "O Mercado Pago recusou a operação. Confira os dados ou tente novamente.",
    502,
  );
}

async function oauth(params) {
  const { client, secret, live } = config();
  const result = await request("/oauth/token", {
    body: {
      client_id: client,
      client_secret: secret,
      ...(!live && { test_token: "true" }),
      ...params,
    },
  });
  const testOnly =
    typeof result.access_token === "string" &&
    result.access_token.startsWith("TEST-");
  const matchesMode = live
    ? result.live_mode === true && !testOnly
    : testOnly && [false, "false", undefined, null].includes(result.live_mode);
  if (
    !result.access_token ||
    !result.refresh_token ||
    !validId(result.user_id) ||
    !Number.isFinite(result.expires_in) ||
    result.expires_in <= 0 ||
    !matchesMode
  ) {
    console.warn("Mercado Pago retornou um token OAuth incompatível", {
      teste: !live,
      producao: typeof result.live_mode === "boolean" ? result.live_mode : null,
      tokenDeTeste: testOnly,
      renovavel: Boolean(result.refresh_token),
    });
    fail("Credenciais ou ambiente do Mercado Pago incompatíveis.", 502);
  }
  return result;
}

async function access(db, tenant, seller) {
  const {
    rows: [conn],
  } = await db.query(
    "SELECT * FROM mercado_pago_lojas WHERE estabelecimento_id=$1 FOR UPDATE",
    [tenant],
  );
  if (!conn || conn.vendedor_id !== seller || conn.producao !== config().live)
    fail("Conta do Mercado Pago indisponível para este pedido.", 409);
  const tokens = unpack(conn.credenciais, tenant);
  if (conn.expira_em.getTime() > Date.now() + 120000)
    return tokens.access_token;
  const renewed = await oauth({
    grant_type: "refresh_token",
    refresh_token: tokens.refresh_token,
  });
  if (String(renewed.user_id) !== seller)
    fail("Conta do Mercado Pago incompatível.", 502);
  await db.query(
    "UPDATE mercado_pago_lojas SET credenciais=$2,expira_em=now()+$3::int*interval '1 second' WHERE estabelecimento_id=$1",
    [tenant, pack(renewed, tenant), renewed.expires_in],
  );
  return renewed.access_token;
}

function signed(req, paymentId) {
  const { webhook } = config();
  const requestId = req.get("x-request-id");
  const signature = req.get("x-signature") || "";
  const time = /(?:^|,)\s*ts=(\d{10,13})(?:,|$)/.exec(signature)?.[1];
  const value = /(?:^|,)\s*v1=([a-f\d]{64})(?:,|$)/i.exec(signature)?.[1];
  if (!webhook || !requestId || !time || !value) return false;
  const expected = createHmac("sha256", webhook)
    .update(`id:${paymentId};request-id:${requestId};ts:${time};`)
    .digest();
  return timingSafeEqual(expected, Buffer.from(value, "hex"));
}

module.exports = {
  config,
  availableForStore,
  digest,
  validId,
  pack,
  request,
  oauth,
  access,
  signed,
};
