import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { latestHeadlines, startAmk } from "../src/amk.js";
import { completeChat, extractDocuments, httpError, planChat, submitAnswer, summarizeText } from "../src/answer.js";
import { databaseReady, findApiKey, initDb, recallMessages, saveApiKey } from "../src/db.js";
import { publicError } from "../src/genai.js";
import { describeRoute, listRouterModels } from "../src/router.js";

const port = Number(process.env.API_PORT || 8787);
const host = (process.env.API_HOST || "127.0.0.1").trim() || "127.0.0.1";
const adminKey = process.env.OBUDAI_API_KEY?.trim() || "";
const BODY_LIMIT = 40 * 1024 * 1024;
const RATE_LIMIT = 60;
const ROUTE_INDEX = [
  { method: "GET", path: "/health", purpose: "A folyamat él-e." },
  { method: "GET", path: "/v1", purpose: "A nyilvános útvonalak listája." },
  { method: "GET", path: "/v1/models", purpose: "Modelllista. Az első azonosító az obudai." },
  { method: "POST", path: "/v1/route", purpose: "A Flash megnézi a kérést, nehéz modell nélkül." },
  { method: "POST", path: "/v1/chat/completions", purpose: "Végigvárja a választ." },
  { method: "POST", path: "/v1/answer", purpose: "Régi promptos hívás, ugyanaz a router." },
  { method: "POST", path: "/v1/extract", purpose: "Fájlból szöveg és megjegyzés, modell nélkül." },
  { method: "POST", path: "/v1/summarize", purpose: "Rövid szöveget vág, a hosszabbat a router foglalja össze." },
  { method: "GET", path: "/v1/memory", purpose: "Csatorna emlékezet: author és body." },
  { method: "GET", path: "/v1/news", purpose: "A kari hírek." },
  { method: "POST", path: "/v1/keys", purpose: "Admin kulccsal új hívókulcs. A titok egyszer látszik." },
];

function memoryLimit(value) {
  if (value == null || String(value).trim() === "") return 8;
  const parsed = Number(String(value).trim());
  if (!Number.isFinite(parsed)) return 8;
  return Math.min(20, Math.max(1, Math.trunc(parsed)));
}

function hostIsLoopback(value) {
  return value === "127.0.0.1" || value === "localhost" || value === "::1";
}

if (!hostIsLoopback(host) && !adminKey) {
  console.error("Az API nem indul: az API_HOST csak akkor lehet a loopbacken kívül, ha az OBUDAI_API_KEY be van állítva.");
  process.exit(1);
}

const hits = new Map();

function consumeRate(id) {
  const now = Date.now();
  if (hits.size > 1000) {
    for (const [key, bucket] of hits) {
      if (now - bucket.start >= 60_000) hits.delete(key);
    }
  }
  let bucket = hits.get(id);
  if (!bucket || now - bucket.start >= 60_000) {
    bucket = { start: now, count: 0 };
    hits.set(id, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((bucket.start + 60_000 - now) / 1000)) };
  }
  return { ok: true };
}

function sameSecret(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function bearer(req) {
  const header = String(req.headers.authorization || "");
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : "";
}

function isLoopbackAddress(address) {
  const value = String(address || "");
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

async function authenticate(req) {
  const token = bearer(req);
  if (token && adminKey && sameSecret(token, adminKey)) return { ok: true, id: "admin", role: "admin" };
  if (token) {
    const row = await findApiKey(token).catch(() => null);
    if (row) return { ok: true, id: `key:${row.id}`, role: "caller" };
  }
  if (!adminKey && isLoopbackAddress(req.socket?.remoteAddress)) return { ok: true, id: "local", role: "local" };
  return { ok: false };
}

function sendJson(res, statusCode, body, headers = {}) {
  const payload = JSON.stringify(body);
  const requestId = res.requestId || randomUUID();
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "X-Request-Id": requestId,
    ...headers,
  });
  res.end(payload);
}

function sendError(res, statusCode, message, type, code, headers) {
  sendJson(res, statusCode, { error: { message, type, code } }, headers);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= BODY_LIMIT) {
        chunks.push(chunk);
        return;
      }
      // A maradékot eldobjuk, de végigolvassuk, különben a kliens a 413 helyett megszakadt kapcsolatot lát.
      chunks.length = 0;
      reject(httpError(413, "A kérés túl nagy, legfeljebb 40 MB lehet.", "invalid_request_error", "request_too_large"));
      if (size > BODY_LIMIT * 4) req.destroy();
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw httpError(400, "A kérés egy JSON objektum legyen.", "invalid_request_error", "invalid_request");
    }
    return body;
  } catch (err) {
    if (err?.statusCode) throw err;
    throw httpError(400, "A kérés nem JSON.", "invalid_request_error", "invalid_json");
  }
}

function hasPayload(messages) {
  return messages.some((message) => {
    if (typeof message?.content === "string") return message.content.trim().length > 0;
    if (!Array.isArray(message?.content)) return false;
    return message.content.some((part) => {
      if (typeof part === "string") return part.trim().length > 0;
      if (part?.type === "text") return String(part.text || "").trim().length > 0;
      return part?.type === "image_url" || part?.type === "file";
    });
  });
}

function assertMessages(body) {
  if (body.stream === true) {
    throw httpError(400, "A streamelés nincs bekapcsolva.", "invalid_request_error", "stream_unsupported");
  }
  if (body.model != null && typeof body.model !== "string") {
    throw httpError(400, "A model mező szöveg legyen.", "invalid_request_error", "invalid_request");
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw httpError(400, "A messages mező kötelező.", "invalid_request_error", "invalid_request");
  }
  for (const message of body.messages) {
    const contentOk = typeof message?.content === "string" || Array.isArray(message?.content);
    if (!message || typeof message.role !== "string" || !contentOk) {
      throw httpError(400, "A messages elemei role és content mezőt kérnek.", "invalid_request_error", "invalid_request");
    }
  }
  if (!hasPayload(body.messages)) {
    throw httpError(400, "Kell egy üzenet vagy egy csatolmány.", "invalid_request_error", "invalid_request");
  }
}

function completionBody(result) {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: result.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: result.answer || "" },
        finish_reason: "stop",
      },
    ],
    task: result.task,
    reason: result.reason,
    lane: result.lane,
    fallback: result.fallback,
    outline: result.outline || "",
    source: result.source,
  };
}

function requestUrl(raw) {
  try {
    return new URL(raw || "/", "http://127.0.0.1");
  } catch {
    return new URL("http://127.0.0.1/");
  }
}

const server = createServer(async (req, res) => {
  res.requestId = randomUUID();
  const url = requestUrl(req.url);
  const path = url.pathname;
  const closed = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) closed.abort();
  });

  try {
    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    const auth = await authenticate(req);
    if (!auth.ok) {
      sendError(res, 401, "Hiányzó vagy hibás API-kulcs.", "authentication_error", "invalid_api_key");
      return;
    }
    if (auth.role !== "local") {
      const limit = consumeRate(auth.id);
      if (!limit.ok) {
        sendError(res, 429, "Percenként 60 kérés a határ.", "rate_limit_error", "rate_limit_exceeded", {
          "Retry-After": String(limit.retryAfter),
        });
        return;
      }
    }

    if (req.method === "GET" && path === "/v1") {
      sendJson(res, 200, { service: "ObudAI", routes: ROUTE_INDEX });
      return;
    }

    if (req.method === "GET" && path === "/v1/models") {
      sendJson(res, 200, { object: "list", data: listRouterModels() });
      return;
    }

    if (req.method === "GET" && path === "/v1/news") {
      sendJson(res, 200, await latestHeadlines(8));
      return;
    }

    if (req.method === "GET" && path === "/v1/memory") {
      const channelId = (url.searchParams.get("channelId") || "").trim();
      if (!channelId) {
        sendError(res, 400, "A channelId kötelező.", "invalid_request_error", "invalid_request");
        return;
      }
      if (!databaseReady()) {
        sendError(res, 503, "A MySQL nincs beállítva, az emlékezet nem elérhető.", "server_error", "memory_unavailable");
        return;
      }
      const rows = await recallMessages(
        channelId.slice(0, 32),
        url.searchParams.get("q") || "",
        memoryLimit(url.searchParams.get("limit")),
      );
      sendJson(res, 200, {
        items: rows.map((row) => ({ author: row.author, body: row.body })),
      });
      return;
    }

    if (req.method === "POST" && path === "/v1/keys") {
      if (auth.role !== "admin") {
        sendError(res, 401, "Ehhez az admin kulcs kell.", "authentication_error", "admin_required");
        return;
      }
      const body = await readJson(req);
      const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
      const secret = `obud_${randomBytes(32).toString("base64url")}`;
      const id = await saveApiKey(secret, label);
      sendJson(res, 201, { id, key: secret, label });
      return;
    }

    if (req.method === "POST" && (path === "/v1/route" || path === "/v1/chat/completions")) {
      const body = await readJson(req);
      assertMessages(body);
      if (path === "/v1/route") {
        const plan = await planChat(body.messages, body.model);
        sendJson(res, 200, describeRoute(plan));
        return;
      }
      const result = await completeChat({
        messages: body.messages,
        model: body.model,
        channelId: typeof body.channelId === "string" ? body.channelId : "",
        author: typeof body.author === "string" ? body.author : "",
        signal: closed.signal,
      });
      sendJson(res, 200, completionBody(result));
      return;
    }

    if (req.method === "POST" && path === "/v1/answer") {
      const body = await readJson(req);
      const result = await submitAnswer(body, closed.signal);
      sendJson(res, result.statusCode, result.body);
      return;
    }

    if (req.method === "POST" && path === "/v1/extract") {
      const body = await readJson(req);
      sendJson(res, 200, await extractDocuments(body.files, { stream: body.stream }));
      return;
    }

    if (req.method === "POST" && path === "/v1/summarize") {
      const body = await readJson(req);
      sendJson(res, 200, await summarizeText({ text: body.text, instruction: body.instruction, stream: body.stream, signal: closed.signal }));
      return;
    }

    sendError(res, 404, "Nincs ilyen útvonal.", "invalid_request_error", "not_found");
  } catch (err) {
    if (res.headersSent || res.writableEnded) return;
    const statusCode = err?.statusCode || 502;
    const headers = err?.retryAfter ? { "Retry-After": String(err.retryAfter) } : undefined;
    sendError(
      res,
      statusCode,
      publicError(err),
      err?.type || (statusCode === 429 ? "rate_limit_error" : "server_error"),
      err?.code || (statusCode === 429 ? "queue_full" : "upstream_error"),
      headers,
    );
  }
});

server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 60_000;

await initDb();
startAmk();
server.on("error", (err) => {
  console.error(err.code === "EADDRINUSE" ? `A ${port}-es port foglalt. Már fut egy ObudAI API?` : err);
  process.exit(1);
});
server.listen(port, host, () => {
  console.log(`ObudAI API figyel: http://${host}:${port}`);
});
