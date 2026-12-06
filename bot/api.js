import "./env.js";

const base = (process.env.API_URL || "http://127.0.0.1:8787").replace(/\/$/, "");

function headers(json = false) {
  const key = process.env.OBUDAI_API_KEY?.trim();
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
  };
}

async function readJson(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text.slice(0, 180) || "Az API nem JSON-t küldött.");
  }
}

export function apiBase() {
  return base;
}

function forDiscord(text, fallback = "ismeretlen hiba") {
  const cleaned = String(text || "")
    .replace(/(?:https?:\/\/)?genai\.uni-obuda\.hu\S*/gi, "")
    .replace(/\bA GenAI nem JSON-t küldött\.?/gi, "Nem JSON jött vissza.")
    .replace(/\bsheova\b/gi, "")
    .replace(/\bgenai\b/gi, "")
    .replace(/\bobudai\b/gi, "Astra")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,:;!?])/g, "$1")
    .trim();
  return cleaned || fallback;
}

export function errorText(body, fallback = "ismeretlen hiba") {
  if (!body) return fallback;
  if (typeof body.error === "string" && body.error) return forDiscord(body.error, fallback);
  if (typeof body.error?.message === "string" && body.error.message) return forDiscord(body.error.message, fallback);
  return fallback;
}

export function busyText(body) {
  if (body?.error?.code === "rate_limit_exceeded") return "Túl sűrű volt egy perc alatt. Lassíts.";
  return "Várj, még egy feladat előtted van.";
}

export function userContent(text, files = []) {
  const content = [];
  if (text) content.push({ type: "text", text });
  for (const file of files) {
    const mime = file.mime || "";
    if (mime.startsWith("image/")) {
      content.push({ type: "image_url", image_url: { url: `data:${mime};base64,${file.base64}` } });
    } else {
      content.push({ type: "file", name: file.name || "fajl", mime, data: file.base64 });
    }
  }
  if (content.length === 1 && content[0].type === "text") return text;
  return content.length ? content : text || "Nézd meg a csatolmányt.";
}

export function chatMessages({ text = "", context = "", files = [] } = {}) {
  const messages = [];
  if (String(context || "").trim()) messages.push({ role: "user", content: `Előzmény:\n${context}` });
  messages.push({ role: "user", content: userContent(text, files) });
  return messages;
}

async function post(path, body, timeoutMs) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: headers(true),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    status: response.status,
    ok: response.ok,
    body: await readJson(response),
    retryAfter: response.headers.get("retry-after"),
  };
}

export function postRoute(body) {
  return post("/v1/route", body, 30_000);
}

export function postChat(body) {
  return post("/v1/chat/completions", body, 400_000);
}

export async function getNews() {
  const response = await fetch(`${base}/v1/news`, {
    headers: headers(false),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await readJson(response);
  if (!response.ok) throw new Error(errorText(body, `API ${response.status}`));
  return body;
}

export function publicError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "A művelet időkorlátja lejárt.";
  if (err?.cause?.code === "ECONNREFUSED") return "Az API nem elérhető. Indítsd el: npm run api";
  return forDiscord(raw.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 300), "ismeretlen hiba");
}
