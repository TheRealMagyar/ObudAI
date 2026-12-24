import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import sharp from "sharp";
import * as XLSX from "@e965/xlsx";

const calls = [];
let decide = () => null;
let respond = () => null;
let upstream;
let api;
let base;

function reply(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

async function freePort() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const post = async (path, body) => {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
};
const ask = (content, extra = {}) => post("/v1/chat/completions", { messages: [{ role: "user", content }], ...extra });
const file = (name, data, mime = "") => ({ type: "file", name, mime, data: Buffer.from(data).toString("base64") });
const text = (value) => ({ type: "text", text: value });
const seen = (model) => calls.filter((call) => call.model === model);

before(async () => {
  upstream = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      const body = JSON.parse(raw);
      const inspecting = String(body.messages[0].content).startsWith("A feladatot osztályozd");
      if (inspecting) {
        const decision = decide(body);
        reply(res, 200, { choices: [{ message: { content: decision ? JSON.stringify(decision) : "nem tudom" } }] });
        return;
      }
      calls.push(body);
      const custom = await respond(body);
      if (custom?.status) reply(res, custom.status, custom.body);
      else reply(res, 200, { choices: [{ message: { content: custom ?? `válasz: ${body.model}` } }] });
    });
  });
  const upstreamPort = await listen(upstream);
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  api = spawn(process.execPath, [fileURLToPath(new URL("../api/server.js", import.meta.url))], {
    env: {
      ...process.env,
      GENAI_API_URL: `http://127.0.0.1:${upstreamPort}`,
      GENAI_API_KEY: "teszt",
      GENAI_MODEL: "flash",
      GENAI_MID_MODEL: "mid",
      GENAI_VISION_MODEL: "vision",
      GENAI_CODE_MODEL: "code",
      GENAI_CODE_FAST_MODEL: "codefast",
      GENAI_REASONING_MODEL: "reason",
      API_HOST: "127.0.0.1",
      API_PORT: String(port),
      OBUDAI_API_KEY: "",
      MYSQL_HOST: "",
    },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(`${base}/health`).then((response) => response.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Az API nem indult el.");
});

after(() => {
  api?.kill();
  upstream?.closeAllConnections();
  upstream?.close();
});

beforeEach(() => {
  calls.length = 0;
  decide = () => null;
  respond = () => null;
});

test("rövid beszélgetésnél a kis modell válasza megy ki, második hívás nélkül", async () => {
  decide = () => ({ task: "chat", reason: "üdv", answer: "Na, szia." });
  const result = await ask("Szia, mizu?");
  assert.equal(result.body.choices[0].message.content, "Na, szia.");
  assert.equal(calls.length, 0);
});

test("fájlnál a kis modell nem válaszolhat a tartalom nélkül", async () => {
  decide = () => ({ task: "chat", reason: "rövid", answer: "Kitalált válasz" });
  const result = await ask([text("mi ez?"), file("a.txt", "A ZH kedden lesz.", "text/plain")]);
  assert.equal(result.body.model, "mid");
  assert.match(JSON.stringify(calls[0].messages), /A ZH kedden lesz/);
});

test("a hosszú dokumentum egészben jut el a nagy modellhez", async () => {
  const long = `${"szöveg ".repeat(5000)}VÉGE`;
  const result = await ask([text("mi a tartalma?"), file("a.txt", long)]);
  assert.equal(result.body.model, "reason");
  assert.match(calls[0].messages.at(-1).content, /VÉGE/);
  assert.equal(seen("flash").length, 0);
});

test("a nagyon hosszú dokumentum minden része sorra kerül", async () => {
  const long = `${"a ".repeat(40_000)}KÖZEPE ${"b ".repeat(10_000)}VÉGE`;
  respond = (body) => (body.model === "flash" ? (/VÉGE/.test(JSON.stringify(body.messages)) ? "utolsó rész" : "rész") : null);
  await ask([text("mi a tartalma?"), file("a.txt", long)]);
  assert.match(seen("reason")[0].messages.at(-1).content, /utolsó rész/);
});

test("a kódmodell hibájánál a gyorsabb kódmodell válaszol, és a válasz ezt írja", async () => {
  respond = (body) => (body.model === "code" ? { status: 500, body: { detail: "titkos belső hiba" } } : null);
  const result = await ask("írj egy python függvényt");
  assert.equal(result.body.model, "codefast");
});

test("kért, de nem létező modellnél hiba jön, nem egy másik modell válasza", async () => {
  respond = () => ({ status: 400, body: { detail: "Model not found" } });
  const result = await ask("szia", { model: "nincs-ilyen" });
  assert.equal(result.status, 502);
  assert.equal(result.body.error.message, "A kért modell most nem elérhető.");
});

test("a szolgáltató nyers hibája nem jut ki", async () => {
  respond = () => ({ status: 500, body: { detail: "titkos belső hiba" } });
  const result = await ask("szia");
  assert.equal(result.status, 502);
  assert.doesNotMatch(JSON.stringify(result.body), /titkos/);
});

test("képes feladatnál a látó modell olvas, a kódmodell old meg", async () => {
  const png = await sharp({ create: { width: 60, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  respond = (body) => (body.model === "vision" ? "Mennyi 2+2?" : null);
  const result = await ask([text("oldd meg"), { type: "image_url", image_url: { url: `data:image/png;base64,${png.toString("base64")}` } }]);
  assert.equal(result.body.model, "code");
  assert.match(calls.at(-1).messages.at(-1).content, /Mennyi 2\+2\?/);
  const sent = calls[0].messages[1].content[1].image_url.url;
  const pixel = await sharp(Buffer.from(sent.split(",")[1], "base64")).raw().toBuffer();
  assert.ok(pixel[0] > 250, "az átlátszó háttér fehér legyen");
});

test("szöveg nélküli PDF-et a látó modell kap meg", async () => {
  const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>
%%EOF`;
  const result = await ask([text("miről szól?"), file("szken.pdf", pdf, "application/pdf")]);
  assert.equal(result.body.model, "vision");
  assert.equal(calls[0].messages.at(-1).content[1].type, "image_url");
});

test("DOCX, XLSX, PPTX és Windows-1250 szöveg", async () => {
  const docx = new JSZip();
  docx.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  docx.file("_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  docx.file("word/document.xml", '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Szia Word</w:t></w:r></w:p></w:body></w:document>');
  const pptx = new JSZip();
  pptx.file("ppt/slides/slide1.xml", "<p><a:t>Első &amp; dia</a:t></p>");
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Név", "Pont"], ["Anna", 42]]), "Lap");
  const { body } = await post("/v1/extract", {
    files: [
      file("a.docx", await docx.generateAsync({ type: "nodebuffer" })),
      file("a.pptx", await pptx.generateAsync({ type: "nodebuffer" })),
      file("a.xlsx", XLSX.write(book, { type: "buffer", bookType: "xlsx" })),
      file("a.txt", Buffer.from([0xe1, 0x72, 0x76, 0xed, 0x7a, 0x74, 0xfb, 0x72, 0xf5])),
    ],
  });
  assert.deepEqual(body.files.map((item) => item.text), ["Szia Word", "Dia 1: Első & dia", "# Lap\nNév,Pont\nAnna,42", "árvíztűrő"]);
});

test("nehéz feladatból egy fut, egy vár, a harmadik 429", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  respond = async (body) => {
    if (body.model === "code") await gate;
    return null;
  };
  const first = ask("írj egy python függvényt");
  while (!seen("code").length) await new Promise((resolve) => setTimeout(resolve, 10));
  const others = [ask("írj egy javascript függvényt"), ask("írj egy typescript függvényt")];
  const early = await Promise.race(others);
  assert.equal(early.status, 429);
  assert.equal(early.body.error.code, "queue_full");
  release();
  const statuses = (await Promise.all([first, ...others])).map((item) => item.status).sort();
  assert.deepEqual(statuses, [200, 200, 429]);
});

test("a túl nagy kérés 413-at kap, nem megszakadt kapcsolatot", async () => {
  const result = await post("/v1/answer", "x".repeat(41 * 1024 * 1024));
  assert.equal(result.status, 413);
  assert.equal(result.body.error.code, "request_too_large");
});

test("hibás kérések", async () => {
  assert.equal((await post("/v1/chat/completions", "{")).body.error.code, "invalid_json");
  assert.equal((await ask("  ")).status, 400);
  assert.equal((await ask("szia", { stream: true })).body.error.code, "stream_unsupported");
  assert.equal((await fetch(`${base}/v1/memory?channelId=1`)).status, 503);
  assert.equal((await fetch(`${base}/nincs`)).status, 404);
});
