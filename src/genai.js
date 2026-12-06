import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { parseCompletion, visibleAnswer } from "./completion.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

const base = "https://genai.uni-obuda.hu/api";
const apiKey = process.env.GENAI_API_KEY;
export const model = process.env.GENAI_MODEL?.trim() || "Qwen3.8-Flash-Next";
export const midModel = process.env.GENAI_MID_MODEL?.trim() || "qwen3.5:9b";
export const visionModel = process.env.GENAI_VISION_MODEL?.trim() || "qwen3-vl:8b";
export const reasoningModel = process.env.GENAI_REASONING_MODEL?.trim() || "gpt-oss:120b";
export const codeModel = process.env.GENAI_CODE_MODEL?.trim() || "qwen38udq8xl";
export const CHAT_TIMEOUT_MS = 45_000;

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

if (!apiKey) throw new Error("Hiányzik a GENAI_API_KEY.");

const HARD = /bizonyít|levezet|számold ki|szamold ki|lépésről|lepesrol|gondold végig|gondold vegig|elemezd alaposan|dolgozat|jegyzőkönyv|jegyzokonyv|összehasonlít|osszehasonlit/i;
const CODE = /```|\bfunction\b|\bclass\b|\bimport\b|\bdef\b|console\.|stack trace|hibakeres|debug|refactor|algoritmus|typescript|javascript|python|oldd meg|megoldás|megoldas|feladat/i;

export function chooseModel({ text = "", hasImages = false, hasDocument = false, documentChars = 0 } = {}) {
  if (hasImages) return visionModel;
  if (hasDocument && CODE.test(text)) return codeModel;
  const heavyDoc = hasDocument && (documentChars > 8000 || HARD.test(text));
  if (heavyDoc) return reasoningModel;
  if (CODE.test(text) && (text.length > 350 || /hibakeres|debug|refactor|algoritmus|```/.test(text))) return codeModel;
  if (CODE.test(text) || HARD.test(text) || (hasDocument && documentChars > 1800)) return midModel;
  return model;
}

export function timeoutFor(selected) {
  if (selected === reasoningModel) return 180_000;
  if (selected === visionModel) return 90_000;
  if (selected === codeModel) return 150_000;
  if (selected === midModel) return 70_000;
  return CHAT_TIMEOUT_MS;
}

export async function request(path, body, timeoutMs = CHAT_TIMEOUT_MS) {
  const response = await fetch(`${base}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status}: ${raw.slice(0, 300)}`);
  }

  try {
    return parseCompletion(raw);
  } catch {
    throw new Error(raw.slice(0, 180) || "A GenAI nem JSON-t küldött.");
  }
}

export async function listModels() {
  const models = await request("/models");
  return models.data.map((item) => item.id);
}

function directMessages(messages) {
  return messages.map((message, index) => {
    if (index !== 0 || message.role !== "system" || typeof message.content !== "string") return message;
    return {
      ...message,
      content: `${message.content}\nAzonnal a kész választ írd, a kérdező nyelvén, legfeljebb 4 mondatban. Ne gondolatmenetet, ne azt, hogy a user mit kérdez.`,
    };
  });
}

async function complete(messages, selected, timeoutMs, direct = false) {
  const body = {
    model: selected,
    messages: direct ? directMessages(messages) : messages,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
  };
  if (selected === visionModel) body.max_tokens = direct ? 220 : 320;

  let result;
  try {
    result = await request("/chat/completions", body, timeoutMs);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (!/400/.test(detail)) throw err;
    delete body.chat_template_kwargs;
    result = await request("/chat/completions", body, timeoutMs);
  }

  const content = visibleAnswer(result?.choices?.[0]?.message ?? {});
  if (content) return content;
  if (!direct && selected === visionModel) return complete(messages, selected, timeoutMs, true);
  throw new Error("A modell a gondolkodását adta vissza, kész válasz nélkül.");
}

export async function chat(messages, options = {}) {
  const selected = options.model || model;
  const timeoutMs = options.timeoutMs ?? timeoutFor(selected);
  try {
    return await complete(messages, selected, timeoutMs);
  } catch (err) {
    const missingModel = selected !== model && /model|not found|404|400/i.test(err instanceof Error ? err.message : String(err));
    if (!missingModel) throw err;
    return complete(messages, model, timeoutMs);
  }
}

export function publicError(err) {
  const raw = err instanceof Error ? err.message : String(err);
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return "A művelet időkorlátja lejárt.";
  return raw.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 300) || "ismeretlen hiba";
}
