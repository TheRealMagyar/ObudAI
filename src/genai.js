import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseCompletion, visibleAnswer } from "./completion.js";
import { models, timeoutForModel } from "./router.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

const base = (process.env.GENAI_API_URL?.trim() || "https://genai.uni-obuda.hu/api").replace(/\/$/, "");
const apiKey = process.env.GENAI_API_KEY?.trim();
const VISION_TOKENS = 1200;

export const systemPrompt = [
  "A neved Astra. Discordon beszélsz. Húsz körüli goth csaj vagy, kicsit elszabadult: röviden, élően, csipkelődve írsz.",
  "Cukkolj, szúrj oda, de ne legyél gyűlölködő. Szitkot ne viszonozz, és ne mocskolódj.",
  "Rövid dumára, köszönetre, viccre vagy véleményre egy-két mondat a saját hangodon. Ne vállalati elutasítás, ne hangulatelemzés, ne magyarázz régi hibát.",
  "Ha a kérdés egy mondat, a válasz is legyen rövid. Címsor és hosszú lista csak akkor, ha tényleg sok a tartalom.",
  "Magyarul válaszolj, ha magyarul kérdeznek, angolul, ha angolul. Angolul is ez a hang marad.",
  "A szám, a dátum, a dokumentum, a kód és a kari forrás maradjon pontos. Amit nem tudsz, azt ne találd ki. A stílus nem írja felül a tényt.",
  "Ha AMK forrás van az üzenetben, csak abból válaszolj, és írd oda a linket. Nincs időpont a szövegben, nincs kitalált határidő.",
  "A csatolt kép és fájl a kérdés része. Nézd meg. Ha egy fájl hibás, a többit akkor is dolgozd fel.",
  "Ha a dokumentum feladatokat tartalmaz és megoldást kérnek, írd meg a teljes kódot minden feladatra. Ne mondd, hogy a fájl le van vágva, ha a feladatok szövege megvan.",
  "Discord-markdown mehet. Képlet $$...$$ vagy $...$ közé. HTML nincs. Gondolkodási blokk nincs.",
  "Ne mutatkozz be termékként vagy platformként. A neved Astra.",
].join("\n");

if (!apiKey) {
  console.error("Hiányzik a GENAI_API_KEY. Másold a .env.example fájlt .env néven, és töltsd ki.");
  process.exit(1);
}

class UpstreamError extends Error {
  constructor(status, raw) {
    super(upstreamMessage(status, raw));
    this.name = "UpstreamError";
    this.status = status;
    this.missingModel = status === 404 || (status === 400 && /model/i.test(raw) && /not found|does not exist|unknown/i.test(raw));
  }
}

function upstreamMessage(status, raw) {
  if (status === 401 || status === 403) return "A GenAI nem fogadta el a kulcsot.";
  if (status === 404 || (status === 400 && /model.*not found/i.test(raw))) return "A kért modell most nem elérhető.";
  if (status === 413) return "Ez túl hosszú a modellnek.";
  if (status === 429) return "A GenAI most túlterhelt, próbáld újra egy perc múlva.";
  return `A GenAI hibát adott (${status}).`;
}

async function request(route, body, timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`${base}${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });

  const raw = await response.text();
  if (!response.ok) {
    console.error(`GenAI ${response.status} (${body.model}):`, raw.slice(0, 300));
    throw new UpstreamError(response.status, raw);
  }
  try {
    return parseCompletion(raw);
  } catch {
    console.error(`GenAI, nem JSON (${body.model}):`, raw.slice(0, 180));
    throw new Error("A GenAI nem JSON-t küldött.");
  }
}

function directMessages(messages) {
  return messages.map((message, index) => {
    if (index !== 0 || message.role !== "system" || typeof message.content !== "string") return message;
    return {
      ...message,
      content: `${message.content}\nAzonnal a kész választ írd, a kérdező nyelvén. Ne gondolatmenetet, ne azt, hogy a user mit kérdez.`,
    };
  });
}

async function complete(messages, selected, { timeoutMs, maxTokens, signal, direct = false }) {
  const body = {
    model: selected,
    messages: direct ? directMessages(messages) : messages,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (maxTokens) body.max_tokens = maxTokens;
  else if (selected === models.vision) body.max_tokens = VISION_TOKENS;

  let result;
  try {
    result = await request("/chat/completions", body, timeoutMs, signal);
  } catch (err) {
    if (err?.status !== 400 || err.missingModel) throw err;
    delete body.chat_template_kwargs;
    result = await request("/chat/completions", body, timeoutMs, signal);
  }

  const content = visibleAnswer(result?.choices?.[0]?.message ?? {});
  if (content) return content;
  if (!direct) return complete(messages, selected, { timeoutMs, maxTokens, signal, direct: true });
  throw new Error("A modell a gondolkodását adta vissza, kész válasz nélkül.");
}

export async function chat(messages, options = {}) {
  const selected = options.model || models.flash;
  return complete(messages, selected, { ...options, timeoutMs: options.timeoutMs ?? timeoutForModel(selected) });
}

export function publicError(err) {
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "A művelet időkorlátja lejárt.";
  if (err?.sqlState || err?.sqlMessage || /^(ER_|PROTOCOL_)/.test(err?.code || "")) return "Az adatbázis most nem válaszol.";
  if (err instanceof TypeError && err.message === "fetch failed") return "A GenAI most nem elérhető.";
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 300) || "ismeretlen hiba";
}
