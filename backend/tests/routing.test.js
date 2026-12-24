// Estas verificações não consultam nem alteram o banco.
process.env.DATABASE_URL = "postgresql://unused@127.0.0.1/menuza_test";
process.env.JWT_SECRET = "segredo-unitario-efemero-sem-uso-em-producao";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "menuza-upload-test-"));
process.env.IMAGE_STORAGE = "local";
process.env.UPLOAD_DIR = uploadDir;
const request = require("supertest");
const app = require("../src/app");
const pool = require("../src/database/pool");
afterAll(async () => {
  fs.rmdirSync(uploadDir);
  await pool.end();
});

test.each(["/superadmin", "/superadmin/", "/superadmin?origem=login"])(
  "%s entrega o login da plataforma antes da rota de slug",
  async (url) => {
    const r = await request(app).get(url);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/text\/html/);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.text).toContain("<title>Superadmin • Menuza</title>");
    expect(r.text).toMatch(/src="\/assets\/superadmin\/app\.js(?:\?[^"]+)?"/);
    expect(r.text).not.toContain("/assets/cardapio/js/app.js");
  },
);

test.each([
  ["/", "Menuza"],
  ["/admin", "Painel"],
  ["/admin/", "Painel"],
  ["/hamburgueria-demo", "Cardápio • Menuza"],
  ["/doces-demo", "Cardápio • Menuza"],
])("%s preserva a página correspondente", async (url, title) => {
  const r = await request(app).get(url);
  expect(r.status).toBe(200);
  expect(r.text.match(/<title>(.*?)<\/title>/)[1]).toContain(title);
});

test.each([
  "/assets/superadmin/app.js",
  "/assets/shared.js",
  "/assets/admin/style.css",
  "/assets/cardapio/css/style.css",
])("%s entrega o arquivo estático", async (url) => {
  const r = await request(app).get(url);
  expect(r.status).toBe(200);
  expect(r.headers["content-type"]).toMatch(/javascript|css/);
  expect(r.text).not.toContain("<!doctype html>");
});

test.each([
  "/api/superadmin/me",
  "/api/superadmin/dashboard",
  "/api/admin/catalogo",
])("%s exige sessão e responde JSON", async (url) => {
  const r = await request(app).get(url);
  expect(r.status).toBe(401);
  expect(r.headers["content-type"]).toMatch(/application\/json/);
});

test("recursos inexistentes não caem no cardápio", async () => {
  for (const url of ["/assets/superadmin/ausente.js", "/superadmin/ausente"])
    expect((await request(app).get(url)).status).toBe(404);
  const r = await request(app).get("/api/superadmin/ausente");
  expect(r.status).toBe(401);
  expect(r.headers["content-type"]).toMatch(/application\/json/);
});

test("aviso público está no rodapé e abre sem autenticação", async () => {
  const home = await request(app).get("/");
  expect(home.text).toContain('href="/ajuda/privacidade"');
  const notice = await request(app).get("/ajuda/privacidade");
  expect(notice.status).toBe(200);
  expect(notice.text).toContain('id="dados"');
  expect(notice.text).toContain('id="cookies"');
  expect(notice.text).toContain('id="assinatura"');
  expect(notice.headers["set-cookie"]).toBeUndefined();
});

test("guias no fim da página inicial abrem em endereços presentes no sitemap", async () => {
  const home = await request(app).get("/");
  const guides = home.text.match(/<section id="guias"[\s\S]*?<\/section>/)[0];
  const links = [...guides.matchAll(/href="(\/blog\/[^"]+)"/g)].map(
    (match) => match[1],
  );
  expect(links).toHaveLength(6);
  expect(new Set(links).size).toBe(links.length);
  const sitemap = await request(app).get("/sitemap.xml");
  const origin = require("../src/config/env").origin;
  expect(sitemap.status).toBe(200);
  expect(sitemap.headers["content-type"]).toContain("xml");
  for (const url of links) {
    expect(sitemap.text).toContain(`<loc>${origin}${url}</loc>`);
    const guide = await request(app).get(url);
    expect(guide.status).toBe(200);
    expect(guide.text).toContain(`href="https://menuzatech.com.br${url}"`);
    expect(guide.text).toContain('name="description"');
    expect(guide.text).toContain("<h1>");
  }
  const robots = await request(app).get("/robots.txt");
  expect(robots.status).toBe(200);
  expect(robots.text).toContain(`Sitemap: ${origin}/sitemap.xml`);
  expect((await request(app).get("/blog/guia-inexistente")).status).toBe(404);
});

test("uploads locais entregam somente nomes de imagens aceitos pela aplicação", async () => {
  const image = "abcdef-1234.png";
  const other = "backup.txt";
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0uoAAAAASUVORK5CYII=",
    "base64",
  );
  try {
    fs.writeFileSync(path.join(uploadDir, image), bytes);
    fs.writeFileSync(path.join(uploadDir, other), "fixture");
    const response = await request(app).get(`/uploads/${image}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual(bytes);
    expect(response.headers["content-type"]).toMatch(/^image\/png/);
    expect(response.headers["content-security-policy"]).toContain("sandbox");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect((await request(app).get(`/uploads/${other}`)).status).toBe(404);
    expect((await request(app).get("/uploads/")).status).toBe(404);
  } finally {
    fs.unlinkSync(path.join(uploadDir, image));
    fs.unlinkSync(path.join(uploadDir, other));
  }
});
