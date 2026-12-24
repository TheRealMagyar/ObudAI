import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env") });

export const models = {
  flash: process.env.GENAI_MODEL?.trim() || "Qwen3.8-Flash-Next",
  mid: process.env.GENAI_MID_MODEL?.trim() || "qwen3.5:9b",
  vision: process.env.GENAI_VISION_MODEL?.trim() || "qwen3-vl:8b",
  codeFast: process.env.GENAI_CODE_FAST_MODEL?.trim() || "qwen38udq4xl",
  code: process.env.GENAI_CODE_MODEL?.trim() || "qwen38udq8xl",
  reason: process.env.GENAI_REASONING_MODEL?.trim() || "gpt-oss:120b",
};

const HISTORY_HINT = /beszélgetés|beszelgetes|kontextus|amit írtunk|amit irtunk|korábbi üzenet|korabbi uzenet|nézd vissza|nezd vissza|összefoglal.*(?:chat|beszélget|beszelget)|summarize(?: the)? chat|the conversation|previous messages/i;
const FILE_HINT = /meme|\bkép\b|\bkep\b|képet|kepet|képen|kepen|pdf|fájl|fajl|doksi|dokumentum|csatol|zh\b|fenti|felett|fentebb|amit csatolt|amit küldt|amit kuldt|this image|the pdf|that file/i;
const LONG_TASK = /oldd meg|elemezd|feladat|megold|pdf|docx|xlsx|pptx|képet|kepet|dokumentum|meme/i;
const THANKS = /^(?:kosz(?:i|ke|csi|onom|onjuk)?|thx|thanks|thank|ty|tysm)$/;
const THANKS_FILLER = new Set([
  "szepen", "nagyon", "szuper", "ok", "oke", "okes", "jo", "tok", "neked", "astra", "szia", "a", "az", "segitseget",
  "valaszt", "ezt", "minden", "mindent", "is", "meg", "egyszer", "you", "so", "much", "for", "the", "help", "haver", "tesa",
]);
const SOLVE = /oldd meg|feladat|megold/i;
const CODE = /```|\bfunction\b|\bclass\b|\bimport\b|\bdef\b|console\.|stack trace|hibakeres|debug|refactor|algoritmus|typescript|javascript|\bpython\b|\.py\b/i;
const TASKS = new Set(["chat", "code", "vision", "vision_code", "reason", "mid"]);
const DEFAULT_REASON = {
  chat: "Rövid beszélgetés.",
  code: "Kód vagy megoldandó feladat.",
  vision: "Kép.",
  vision_code: "Kép és megoldás.",
  reason: "Hosszú szöveg.",
  mid: "Közepes magyarázat.",
  explicit: "A kérés megadta a modellt.",
};

export function isThanks(instruction) {
  const text = (instruction || "").trim();
  if (!text || text.length > 80) return false;
  if (text.includes("?")) return false;
  const words = text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[a-z0-9]+/g) || [];
  return words.some((word) => THANKS.test(word)) && words.every((word) => THANKS.test(word) || THANKS_FILLER.has(word));
}

export function needsHistory(instruction) {
  if (!instruction?.trim()) return true;
  return HISTORY_HINT.test(instruction);
}

export function needsFilesAbove(instruction) {
  if (!instruction?.trim()) return false;
  return FILE_HINT.test(instruction);
}

export function isLongTask({ hasFiles = false, hasImages = false } = {}, instruction = "") {
  const text = instruction || "";
  return hasFiles || hasImages || LONG_TASK.test(text) || needsFilesAbove(text);
}

export function classifyTurn({ prompt = "", hasFiles = false, hasImages = false } = {}) {
  const instruction = String(prompt || "");
  if (isThanks(instruction)) return "thanks";
  if (isLongTask({ hasFiles, hasImages }, instruction)) return "task";
  if (!instruction.trim() || needsHistory(instruction)) return "history";
  return "chat";
}

export function modelForStep(step) {
  if (step === "vision") return models.vision;
  if (step === "code") return models.code;
  if (step === "outline" || step === "mid") return models.mid;
  if (step === "reason") return models.reason;
  return models.flash;
}

export function fallbackFor(model) {
  if (model === models.code) return models.codeFast;
  if (model === models.reason) return models.mid;
  return null;
}

export function isAutoModel(model) {
  const value = String(model ?? "").trim().toLowerCase();
  return value === "" || value === "obudai";
}

export function timeoutForModel(model) {
  if (model === models.reason) return 180_000;
  if (model === models.vision) return 90_000;
  if (model === models.code) return 150_000;
  if (model === models.codeFast) return 90_000;
  if (model === models.mid) return 70_000;
  if (model === models.flash) return 45_000;
  return 90_000;
}

function fileRecord(part) {
  if (!part || part.type !== "file") return null;
  const file = part.file && typeof part.file === "object" ? part.file : part;
  return {
    name: String(file.name || ""),
    mime: String(file.mime || file.mime_type || "").toLowerCase(),
    data: String(file.data || file.base64 || ""),
  };
}

function isImageFile(file) {
  return file.mime.startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
}

function hasImageUrl(part) {
  if (!part || part.type !== "image_url") return false;
  const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
  return Boolean(url);
}

function lastUserMessage(messages) {
  const list = Array.isArray(messages) ? messages : [];
  return [...list].reverse().find((message) => message?.role === "user") || null;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return String(part.text || "");
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function partsOf(message) {
  const content = message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

// A bináris fájl mérete nem mond semmit a benne lévő szövegről, azt a kiolvasás után nézzük.
function isBinaryFile(file) {
  return /\.(pdf|docx?|xlsx?|pptx?|zip)$/i.test(file.name) || /pdf|officedocument|msword|ms-excel|ms-powerpoint|zip/.test(file.mime);
}

export function readSignals(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const text = textFromContent(lastUserMessage(list)?.content);
  let images = 0;
  let files = 0;
  let fileChars = 0;
  for (const part of list.filter((message) => message?.role === "user").flatMap(partsOf)) {
    if (hasImageUrl(part)) images += 1;
    const file = fileRecord(part);
    if (!file) continue;
    if (isImageFile(file)) images += 1;
    else {
      files += 1;
      if (!isBinaryFile(file)) fileChars += Math.floor((file.data.replace(/\s/g, "").length * 3) / 4);
    }
  }
  return {
    text,
    chars: text.length + fileChars,
    images,
    files,
    code: CODE.test(text),
    solve: SOLVE.test(text),
  };
}

export function fallbackTask(signals) {
  const work = Boolean(signals?.code || signals?.solve);
  if (signals?.images > 0 && work) return "vision_code";
  if (signals?.images > 0) return "vision";
  if (work) return "code";
  if (signals?.chars > 8000) return "reason";
  if (signals?.chars > 1800 || signals?.files > 0) return "mid";
  return "chat";
}

function decisionObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const task = String(value.task || "").trim();
  if (!TASKS.has(task)) return null;
  const reason = String(value.reason || "").replace(/\s+/g, " ").trim().slice(0, 240) || DEFAULT_REASON[task];
  let answer = task === "chat" ? String(value.answer || "").trim().slice(0, 2000) : "";
  if (/^\{[\s\S]*"task"\s*:/.test(answer)) answer = "";
  return { task, reason, answer };
}

export function parseDecision(raw) {
  if (raw && typeof raw === "object") return decisionObject(raw);
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return decisionObject(JSON.parse(text.slice(start, end + 1)));
  } catch {
    return null;
  }
}

export function alignDecision(decision, signals) {
  if (!decision) return null;
  const images = signals?.images || 0;
  if (images > 0) {
    if (decision.task === "vision" || decision.task === "vision_code") return decision;
    const task = signals.code || signals.solve || decision.task === "code" ? "vision_code" : "vision";
    return { task, reason: DEFAULT_REASON[task], answer: "" };
  }
  if (decision.task === "vision_code") return { task: "code", reason: decision.reason || DEFAULT_REASON.code, answer: "" };
  if (decision.task === "vision") {
    const task = fallbackTask({ ...signals, images: 0 });
    return { task, reason: decision.reason || DEFAULT_REASON[task], answer: task === "chat" ? decision.answer : "" };
  }
  // A kis modell a fájl tartalmát nem látja, ezért nem válaszolhat helyette.
  if (decision.task === "chat" && signals?.files > 0) {
    const task = fallbackTask(signals);
    return { task, reason: DEFAULT_REASON[task], answer: "" };
  }
  return decision;
}

// A fájlok kiolvasása után derül ki, mi van bennük: szkennelt PDF-ből kép lesz, a rövid jegyzethez nem kell a nagy modell.
export function adjustPlan(plan, { files = 0, images = 0, chars = 0 } = {}) {
  if (plan.source === "request") return plan;
  const move = (task) => ({ ...planForTask(task), draft: "", source: plan.source });
  const sees = plan.steps?.includes("vision");
  if (images > 0 && !sees) return move(plan.task === "code" ? "vision_code" : "vision");
  if (images === 0 && sees) return move(plan.task === "vision_code" ? "code" : "mid");
  if (files > 0 && plan.task === "reason" && chars <= 8000) return move("mid");
  if (files > 0 && plan.task === "mid" && chars > 8000) return move("reason");
  return plan;
}

export function planForTask(task, reason = "") {
  const label = TASKS.has(task) ? task : "chat";
  const why = String(reason || "").trim() || DEFAULT_REASON[label];
  if (label === "vision_code") {
    return {
      task: label,
      reason: why,
      lane: "heavy",
      model: models.code,
      steps: ["vision", "code"],
      parallel: false,
      timeoutMs: 150_000,
      fallback: models.codeFast,
    };
  }
  if (label === "vision") {
    return {
      task: label,
      reason: why,
      lane: "heavy",
      model: models.vision,
      steps: ["vision"],
      parallel: false,
      timeoutMs: 90_000,
      fallback: null,
    };
  }
  if (label === "code") {
    return {
      task: label,
      reason: why,
      lane: "heavy",
      model: models.code,
      steps: ["outline", "code"],
      parallel: true,
      timeoutMs: 150_000,
      fallback: models.codeFast,
    };
  }
  if (label === "reason") {
    return {
      task: label,
      reason: why,
      lane: "heavy",
      model: models.reason,
      steps: ["reason"],
      parallel: false,
      timeoutMs: 180_000,
      fallback: models.mid,
    };
  }
  if (label === "mid") {
    return {
      task: label,
      reason: why,
      lane: "heavy",
      model: models.mid,
      steps: ["mid"],
      parallel: false,
      timeoutMs: 70_000,
      fallback: null,
    };
  }
  return {
    task: "chat",
    reason: why,
    lane: "fast",
    model: models.flash,
    steps: [],
    parallel: false,
    timeoutMs: 45_000,
    fallback: null,
  };
}

function explicitPlan(model) {
  return {
    task: "explicit",
    reason: DEFAULT_REASON.explicit,
    lane: model === models.flash ? "fast" : "heavy",
    model,
    steps: [],
    parallel: false,
    timeoutMs: timeoutForModel(model),
    fallback: fallbackFor(model),
    draft: "",
    source: "request",
  };
}

export function routeMessages(messages, options = {}) {
  const requested = options.model == null ? "" : String(options.model).trim();
  if (!isAutoModel(requested)) return explicitPlan(requested);
  const signals = readSignals(messages);
  const decision = alignDecision(parseDecision(options.decision), signals);
  if (decision) {
    const plan = planForTask(decision.task, decision.reason);
    return { ...plan, draft: decision.answer || "", source: "inspector" };
  }
  const plan = planForTask(fallbackTask(signals));
  return { ...plan, draft: "", source: "signals" };
}

export function describeRoute(plan) {
  return {
    task: plan.task,
    model: plan.model,
    lane: plan.lane,
    fallback: plan.fallback ?? null,
    reason: plan.reason,
    source: plan.source || "signals",
    steps: (plan.steps || []).map((step) => ({ step, model: modelForStep(step) })),
  };
}

export function listRouterModels() {
  const data = [{ id: "obudai", object: "model", owned_by: "obudai" }];
  const seen = new Set(["obudai"]);
  for (const id of [models.flash, models.mid, models.vision, models.codeFast, models.code, models.reason]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    data.push({ id, object: "model", owned_by: "obudai" });
  }
  return data;
}

export function textFromMessage(message) {
  return textFromContent(message?.content).trim();
}

export function takeHeavySlot(queue) {
  if (!queue.busy) {
    queue.begin();
    return { status: "started" };
  }
  const slot = {};
  if (!queue.enqueue(slot)) return { status: "full" };
  return { status: "queued", slot };
}

export function createWorkQueue() {
  let running = false;
  let next = null;
  return {
    get busy() {
      return running;
    },
    begin() {
      running = true;
    },
    enqueue(job) {
      if (next) return false;
      next = job;
      return true;
    },
    done() {
      const job = next;
      next = null;
      running = Boolean(job);
      return job;
    },
  };
}

export const workQueue = createWorkQueue();
