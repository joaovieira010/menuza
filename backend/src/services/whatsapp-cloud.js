const {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} = require("node:crypto");

const id = (value) => typeof value === "string" && /^\d{1,32}$/.test(value);
const same = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

function config() {
  const {
    META_APP_ID: appId,
    META_APP_SECRET: secret,
    META_WEBHOOK_VERIFY_TOKEN: verifyToken,
    META_CONFIG_ID: configId,
    META_GRAPH_API_VERSION: version = "v27.0",
    WHATSAPP_ENCRYPTION_KEY: key = "",
    GROQ_API_KEY: groqKey,
    GROQ_MODEL: model,
  } = process.env;
  const ready = Boolean(
    id(appId) &&
    secret &&
    verifyToken &&
    /^v\d+\.\d+$/.test(version) &&
    /^[a-f0-9]{64}$/i.test(key),
  );
  return {
    appId,
    secret,
    verifyToken,
    configId,
    version,
    key,
    groqKey,
    model,
    ready,
  };
}

function seal(token, scope) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(config().key, "hex"),
    iv,
  );
  cipher.setAAD(Buffer.from(scope));
  const data = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}

function unseal(value, scope) {
  const data = Buffer.from(value, "base64");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(config().key, "hex"),
    data.subarray(0, 12),
  );
  cipher.setAAD(Buffer.from(scope));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([
    cipher.update(data.subarray(28)),
    cipher.final(),
  ]).toString("utf8");
}

function verify(raw, signature) {
  const secret = config().secret;
  if (!secret || !Buffer.isBuffer(raw)) return false;
  const expected = createHmac("sha256", secret).update(raw).digest("hex");
  return same(signature, "sha256=" + expected);
}

class MetaError extends Error {
  constructor(http, code) {
    super("A Meta recusou a operação do WhatsApp.");
    this.http = http;
    this.metaCode = Number(code);
  }
}

async function graph(path, { token, params = {}, body, fetcher = fetch } = {}) {
  const { version, secret } = config();
  const url = new URL("https://graph.facebook.com/" + version + "/" + path);
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value);
  const headers = {};
  if (token) {
    headers.Authorization = "Bearer " + token;
    url.searchParams.set(
      "appsecret_proof",
      createHmac("sha256", secret).update(token).digest("hex"),
    );
  }
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetcher(url, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  const result = await response.json();
  if (!response.ok || result.error)
    throw new MetaError(response.status, result.error?.code);
  return result;
}

async function exchangeCode(code, waba) {
  const { appId, secret } = config();
  const { access_token: token } = await graph("oauth/access_token", {
    params: { client_id: appId, client_secret: secret, code },
  });
  if (typeof token !== "string" || !token) throw new MetaError(400);
  const { data } = await graph("debug_token", {
    token: appId + "|" + secret,
    params: { input_token: token },
  });
  const grants = Array.isArray(data?.granular_scopes)
    ? data.granular_scopes
    : [];
  if (
    !data?.is_valid ||
    String(data.app_id) !== appId ||
    !grants.some(
      (grant) =>
        grant.scope === "whatsapp_business_management" &&
        grant.target_ids?.includes(waba),
    ) ||
    !data.scopes?.includes("whatsapp_business_messaging")
  )
    throw new MetaError(400);
  return token;
}

async function ownedNumber(token, waba, phone) {
  let after;
  do {
    const page = await graph(waba + "/phone_numbers", {
      token,
      params: {
        fields: "id,display_phone_number,status",
        limit: 100,
        ...(after ? { after } : {}),
      },
    });
    const match = page.data?.find((number) => number.id === phone);
    if (match && typeof match.display_phone_number === "string") return match;
    after = page.paging?.next && page.paging?.cursors?.after;
  } while (after);
  throw new MetaError(400);
}

async function sendText(connection, contact, body, callback, fetcher) {
  const token = unseal(connection.credencial, scope(connection));
  const result = await graph(connection.phone_number_id + "/messages", {
    token,
    fetcher,
    body: {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: contact,
      type: "text",
      text: { preview_url: false, body },
      biz_opaque_callback_data: callback,
    },
  });
  const messageId = result.messages?.[0]?.id;
  if (typeof messageId !== "string" || messageId.length > 255 || !messageId)
    throw new Error("Resposta da Meta sem identificador.");
  return messageId;
}

const scope = (row) =>
  [row.estabelecimento_id, row.versao, row.waba_id, row.phone_number_id].join(
    ":",
  );
module.exports = {
  config,
  id,
  same,
  seal,
  unseal,
  scope,
  verify,
  graph,
  exchangeCode,
  ownedNumber,
  sendText,
  MetaError,
};
