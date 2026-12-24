import http from "node:http";
import https from "node:https";
import "./env.js";

const base = (process.env.API_URL || "http://127.0.0.1:8787").replace(/\/$/, "");

function headers(json = false) {
  const key = process.env.OBUDAI_API_KEY?.trim();
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
  };
}

function parseBody(text) {
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text.slice(0, 180) || "Az API nem JSON-t küldött.");
  }
}

// A beépített fetch 300 másodperc után elvágja a választ, egy sorban álló nehéz feladat ennél tovább tarthat.
function send(method, path, { body, timeoutMs }) {
  const url = new URL(`${base}${path}`);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      {
        method,
        agent: false,
        headers: { ...headers(Boolean(payload)), ...(payload ? { "Content-Length": payload.length } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          try {
            const status = response.statusCode || 0;
            resolve({
              status,
              ok: status >= 200 && status < 300,
              body: parseBody(Buffer.concat(chunks).toString("utf8")),
            });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    request.on("error", reject);
    request.end(payload ?? undefined);
  });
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
  if (!files.length) return text || "Szólj hozzá a fenti beszélgetéshez.";
  if (!text) content.unshift({ type: "text", text: "Nézd meg a csatolmányt." });
  return content;
}

export function chatMessages({ text = "", context = "", files = [], notes = [] } = {}) {
  const messages = [];
  if (String(context || "").trim()) messages.push({ role: "user", content: `Előzmény:\n${context}` });
  if (notes.length) messages.push({ role: "user", content: `Fájlmegjegyzések:\n${notes.join("\n")}` });
  messages.push({ role: "user", content: userContent(text, files) });
  return messages;
}

export function postRoute(body) {
  return send("POST", "/v1/route", { body, timeoutMs: 60_000 });
}

// A Discord 15 percig fogad választ egy slash parancsra, ez alatta marad.
export function postChat(body) {
  return send("POST", "/v1/chat/completions", { body, timeoutMs: 800_000 });
}

export async function getNews() {
  const response = await send("GET", "/v1/news", { timeoutMs: 30_000 });
  if (!response.ok) throw new Error(errorText(response.body, `API ${response.status}`));
  return response.body;
}

export function publicError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "A művelet időkorlátja lejárt.";
  if ((err?.code || err?.cause?.code) === "ECONNREFUSED") return "Az API nem elérhető. Indítsd el: npm run api";
  return forDiscord(raw.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 300), "ismeretlen hiba");
}
