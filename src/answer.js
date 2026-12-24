import { createHash } from "node:crypto";
import { chat, publicError, systemPrompt } from "./genai.js";
import { waitForContext } from "./amk.js";
import { compactDocuments, gatherBuffers, imageParts } from "./documents.js";
import { recallMessages, rememberTurn } from "./db.js";
import {
  fallbackFor,
  isAutoModel,
  isThanks,
  modelForStep,
  models,
  needsHistory,
  parseDecision,
  readSignals,
  routeMessages,
  takeHeavySlot,
  textFromMessage,
  workQueue,
} from "./router.js";

const AMK_HINT = /amk|alba regia|székesfehérvár|szekesfehervar|nyílt nap|nyilt nap|duális|dualis|ösztöndíj|osztondij|vizsga|neptun|\bkari\b|egyetem|obuda|óbuda|hírek|hirek|jelentkez|szakirány|szakirany/i;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const INSPECT_MS = 12_000;
const INSPECT_SYSTEM = [
  "A feladatot osztályozd. A chat answer mezőn kívül ne oldd meg.",
  "Csak egy JSON objektumot írj, markdown és magyarázat nélkül:",
  '{"task":"chat|code|vision|vision_code|reason|mid","reason":"rövid indok","answer":""}',
  "vision_code: kép van, és meg kell oldani vagy kódot írni.",
  "vision: kép van, csak meg kell nézni vagy kiolvasni.",
  "code: kód vagy megoldandó feladat, kép nélkül.",
  "reason: hosszú szöveg vagy kifejtős kérdés, nagyjából 8000 karakter felett.",
  "mid: közepes magyarázat.",
  "chat: rövid beszélgetés. Ilyenkor az answer a kész válasz Astra hangján: húszas goth, rövid, csipkelődik, nem gyűlölködik, szitkot nem viszonoz, a tény pontos. A kérdező nyelvén, egy-két mondat. Más tasknál az answer üres string.",
  "A karakterek száma a feladat hossza, az előzmény nélkül. A task a feladatra vonatkozik.",
].join("\n");

export function httpError(statusCode, message, type, code, retryAfter) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.type = type;
  err.code = code;
  if (retryAfter) err.retryAfter = retryAfter;
  return err;
}

function needsAmk(prompt) {
  return AMK_HINT.test(prompt || "");
}

function inspectBase64(data) {
  const raw = String(data || "").replace(/\s/g, "");
  if (!raw) return { buffer: null, reason: "empty" };
  const buffer = Buffer.from(raw, "base64");
  if (!buffer.length) return { buffer: null, reason: "empty" };
  if (buffer.length > MAX_FILE_BYTES) return { buffer: null, reason: "size" };
  return { buffer, reason: "" };
}

function decodeBase64(data) {
  return inspectBase64(data).buffer;
}

function decodeDataUrl(url) {
  const match = /^data:([^;,]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(url || "").trim());
  if (!match) return null;
  const buffer = decodeBase64(match[2]);
  if (!buffer) return null;
  return { mime: match[1], buffer };
}

function imageUrlOf(part) {
  if (!part || part.type !== "image_url") return "";
  return typeof part.image_url === "string" ? part.image_url : String(part.image_url?.url || "");
}

function inspectorPrompt(messages) {
  const signals = readSignals(messages);
  const list = Array.isArray(messages) ? messages : [];
  const last = [...list].reverse().find((message) => message?.role === "user");
  const prior = list
    .filter((message) => message && message !== last && message.role !== "system")
    .map((message) => textFromMessage(message))
    .filter(Boolean)
    .join("\n")
    .slice(-2200);
  return [
    prior ? `előzmény:\n${prior}` : "",
    `képek: ${signals.images}`,
    `fájlok: ${signals.files}`,
    `karakterek: ${signals.chars}`,
    `üzenet:\n${signals.text.slice(0, 4000)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

async function inspectTask(messages) {
  try {
    const raw = await chat(
      [
        { role: "system", content: INSPECT_SYSTEM },
        { role: "user", content: inspectorPrompt(messages) },
      ],
      { model: models.flash, timeoutMs: INSPECT_MS },
    );
    const decision = parseDecision(raw);
    if (!decision) console.error("Útválasztó: a kis modell nem adott használható JSON-t.");
    return decision;
  } catch (err) {
    console.error("Útválasztó:", publicError(err));
    return null;
  }
}

const decisionCache = new Map();

function decisionKey(messages) {
  return createHash("sha256").update(JSON.stringify(messages ?? null)).digest("hex");
}

function cachedPlan(messages) {
  const key = decisionKey(messages);
  const hit = decisionCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > 60_000) {
    decisionCache.delete(key);
    return null;
  }
  return hit.plan;
}

function storePlan(messages, plan) {
  const key = decisionKey(messages);
  decisionCache.delete(key);
  decisionCache.set(key, { plan, at: Date.now() });
  while (decisionCache.size > 100) {
    const oldest = decisionCache.keys().next().value;
    decisionCache.delete(oldest);
  }
}

export async function planChat(messages, model) {
  if (!isAutoModel(model)) return routeMessages(messages, { model });
  const cached = cachedPlan(messages);
  if (cached) return cached;
  const plan = routeMessages(messages, { model, decision: await inspectTask(messages) });
  storePlan(messages, plan);
  return plan;
}

function remember(channelId, author, prompt, answer) {
  if (!channelId || !answer) return;
  rememberTurn(channelId, author || "valaki", prompt || "[üzenet]").catch(() => {});
  rememberTurn(channelId, "Astra", String(answer).slice(0, 1500)).catch(() => {});
}

async function loadMessages(messages, solving) {
  const decoded = [];
  const remoteImages = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      const url = imageUrlOf(part);
      if (url) {
        const data = decodeDataUrl(url);
        if (data) decoded.push({ name: "kep", contentType: data.mime, buffer: data.buffer, expectImage: true, solving });
        else if (/^https?:\/\//i.test(url) && remoteImages.length < 6) remoteImages.push(url);
        continue;
      }
      if (part?.type !== "file") continue;
      const file = part.file && typeof part.file === "object" ? part.file : part;
      const buffer = decodeBase64(file.data || file.base64 || "");
      if (!buffer) continue;
      const name = String(file.name || "fajl").slice(0, 255);
      const contentType = String(file.mime || file.mime_type || "");
      const expectImage = contentType.toLowerCase().startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(name);
      decoded.push({ name, contentType, buffer, expectImage, solving });
    }
  }
  const fresh = await gatherBuffers(decoded);
  return { fresh, remoteImages };
}

function chatMessages(system, messages, extra, images) {
  const out = [{ role: "system", content: system }];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role === "system") continue;
    const text = textFromMessage(message);
    if (!text) continue;
    out.push({ role: message.role === "assistant" ? "assistant" : "user", content: text });
  }
  if (!out.some((message) => message.role === "user")) {
    out.push({ role: "user", content: extra || "Nézd meg a csatolmányt." });
  }
  let lastIndex = -1;
  for (let index = out.length - 1; index >= 0; index -= 1) {
    if (out[index].role === "user") {
      lastIndex = index;
      break;
    }
  }
  if (lastIndex >= 0 && extra) {
    out[lastIndex] = { ...out[lastIndex], content: `${out[lastIndex].content}\n\n${extra}` };
  }
  if (lastIndex >= 0 && images.length) {
    out[lastIndex] = {
      ...out[lastIndex],
      content: [{ type: "text", text: String(out[lastIndex].content) }, ...images],
    };
  }
  return out;
}

function userBlob(messages, extra) {
  return chatMessages(".", messages, extra, [])
    .filter((message) => message.role === "user")
    .map((message) => String(message.content || ""))
    .join("\n\n");
}

function imageContent(images, remoteUrls) {
  return [...imageParts(images || []), ...remoteUrls.map((url) => ({ type: "image_url", image_url: { url } }))];
}

async function ask(messages, selected, timeoutMs) {
  try {
    return { text: await chat(messages, { model: selected, timeoutMs }), model: selected };
  } catch (err) {
    const fallback = fallbackFor(selected);
    if (!fallback || fallback === selected) throw err;
    return {
      text: await chat(messages, { model: fallback, timeoutMs: Math.min(timeoutMs, 90_000) }),
      model: fallback,
    };
  }
}

async function runPlan(plan, prepared) {
  const system = prepared.thanks
    ? `${systemPrompt}\nA felhasználó csak megköszönte az előző választ. Egy rövid, természetes mondat. Ne magyarázz hibát, ne kérj új fájlt, ne elemezz.`
    : systemPrompt;
  const withImages = chatMessages(system, prepared.messages, prepared.extra, prepared.images);
  const question = prepared.question || "Nézd meg a csatolmányt.";

  if (plan.steps?.includes("vision") && plan.steps.includes("code")) {
    const extracted = await ask(
      [
        { role: "system", content: "Írd ki a képen látható feladat szövegét. Ne oldd meg." },
        {
          role: "user",
          content: prepared.images.length
            ? [{ type: "text", text: question }, ...prepared.images]
            : question,
        },
      ],
      models.vision,
      90_000,
    );
    const solved = await ask(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: `${userBlob(prepared.messages, prepared.extra)}\n\nA kép szövege:\n${extracted.text}` },
      ],
      models.code,
      plan.timeoutMs,
    );
    return { answer: solved.text, outline: "", model: solved.model };
  }

  if (plan.parallel && plan.steps?.includes("outline")) {
    const blob = userBlob(prepared.messages, prepared.extra);
    const outlined = ask(
      [
        { role: "system", content: "Csak a feladatok címeit sorold fel, legfeljebb 8 sor. Ne oldd meg." },
        { role: "user", content: blob.slice(0, 12_000) },
      ],
      models.mid,
      25_000,
    ).catch(() => ({ text: "", model: models.mid }));
    const solved = await ask(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: blob },
      ],
      models.code,
      plan.timeoutMs,
    );
    const outline = await outlined;
    return { answer: solved.text, outline: String(outline.text || "").slice(0, 500), model: solved.model };
  }

  const selected = plan.model || modelForStep(plan.steps?.[0]);
  let result = await ask(withImages, selected, plan.timeoutMs);
  if (prepared.text && /nincs konkrét feladat|pontosítsd|nem látom a feladat|nem látszik/i.test(result.text)) {
    result = await ask(
      chatMessages(
        `${systemPrompt}\nA dokumentum vagy a kép az üzenetben van. Válaszolj arra. Ne kérj pontosítást, és ne mondd, hogy nem látod.`,
        prepared.messages,
        prepared.extra,
        prepared.images,
      ),
      selected,
      plan.timeoutMs,
    );
  }
  return { answer: result.text, outline: "", model: result.model };
}

function pack(plan, result) {
  return {
    answer: result.answer || "",
    outline: result.outline || "",
    model: result.model || plan.model,
    task: plan.task,
    lane: plan.lane,
    reason: plan.reason,
    fallback: plan.fallback ?? null,
    source: plan.source || "signals",
  };
}

async function executePlan(plan, messages, meta) {
  const question = readSignals(messages).text.trim();
  if (plan.draft && plan.task === "chat" && plan.model === models.flash && !needsAmk(question)) {
    remember(meta.channelId, meta.author, question, plan.draft);
    return pack(plan, { answer: plan.draft, outline: "", model: models.flash });
  }

  const solving = Boolean(plan.steps?.includes("code") || plan.task === "code" || plan.task === "vision_code");
  const loaded = await loadMessages(messages, solving);
  const condensed = await compactDocuments(loaded.fresh.texts, question, chat);
  const notes = [...(loaded.fresh.notes || []), condensed.note].filter(Boolean);
  const amk = needsAmk(question) ? await waitForContext(question) : "";
  const memory =
    needsHistory(question) && meta.channelId ? await recallMessages(meta.channelId, question).catch(() => []) : [];
  const extra = [
    memory.length ? `Régebbi emlék:\n${memory.map((row) => `${row.author}: ${String(row.body).slice(0, 240)}`).join("\n")}` : "",
    notes.length ? `Fájlmegjegyzések:\n${notes.join("\n")}` : "",
    condensed.text ? `Csatolt dokumentumok:\n${condensed.text}` : "",
    amk,
  ]
    .filter(Boolean)
    .join("\n\n");
  const result = await runPlan(plan, {
    messages,
    extra,
    images: imageContent(loaded.fresh.images, loaded.remoteImages),
    text: condensed.text || "",
    thanks: isThanks(question),
    question: question || "Nézd meg a csatolmányt.",
  });
  remember(meta.channelId, meta.author, question, result.outline ? `${result.outline}\n\n${result.answer}` : result.answer);
  return pack(plan, result);
}

function releaseQueue() {
  const next = workQueue.done();
  if (typeof next?.start === "function") next.start();
}

async function withHeavy(work) {
  const taken = takeHeavySlot(workQueue);
  if (taken.status === "full") {
    throw httpError(429, "Már vár egy következő feladat.", "rate_limit_error", "queue_full", 15);
  }
  if (taken.status === "queued") {
    await new Promise((resolve) => {
      taken.slot.start = resolve;
    });
  }
  try {
    return await work();
  } finally {
    releaseQueue();
  }
}

export async function completeChat({ messages, model, channelId = "", author = "" } = {}) {
  const plan = await planChat(messages, model);
  const run = () =>
    executePlan(plan, messages, {
      channelId: String(channelId || ""),
      author: String(author || ""),
    });
  if (plan.lane !== "heavy") return run();
  return withHeavy(run);
}

const SHORT_SUMMARY = 400;

function filePayload(file) {
  if (!file || typeof file !== "object" || Array.isArray(file)) return null;
  const item = file.file && typeof file.file === "object" ? file.file : file;
  const name = String(item.name || file.name || "fajl").slice(0, 255);
  const contentType = String(item.mime || item.mime_type || file.mime || file.mime_type || "");
  const found = inspectBase64(item.data || item.base64 || file.data || file.base64 || "");
  return { name, contentType, buffer: found.buffer, reason: found.reason };
}

function rejectNote(name, reason) {
  if (reason === "size") return `${name}: nagyobb 25 MB-nál.`;
  if (reason === "empty") return `${name}: üres fájl.`;
  return `${name}: nem olvasható.`;
}

export async function extractDocuments(files, { stream = false } = {}) {
  if (stream === true) {
    throw httpError(400, "A streamelés nincs bekapcsolva.", "invalid_request_error", "stream_unsupported");
  }
  if (!Array.isArray(files)) {
    throw httpError(400, "A files mező egy lista legyen.", "invalid_request_error", "invalid_request");
  }
  if (files.length === 0) {
    throw httpError(400, "Kell legalább egy fájl.", "invalid_request_error", "invalid_request");
  }
  const decoded = [];
  const skipped = [];
  for (const file of files) {
    const payload = filePayload(file);
    if (!payload?.buffer) {
      skipped.push(rejectNote(payload?.name || "fájl", payload?.reason || "empty"));
      continue;
    }
    const expectImage =
      payload.contentType.toLowerCase().startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(payload.name);
    decoded.push({
      name: payload.name,
      contentType: payload.contentType,
      buffer: payload.buffer,
      expectImage,
      solving: false,
    });
  }
  if (!decoded.length) {
    throw httpError(400, "A fájlok üresek vagy nagyobbak 25 MB-nál.", "invalid_request_error", "invalid_request");
  }
  const fresh = await gatherBuffers(decoded);
  const extracted = (fresh.texts || [])
    .filter((part) => part?.text?.trim())
    .map((part) => ({ name: part.name || "dokumentum", text: part.text.trim() }));
  const notes = [...skipped, ...(fresh.notes || [])];
  for (const image of fresh.images || []) {
    notes.push(`${image.name || "kép"}: kép, szöveget nem vettem ki belőle.`);
  }
  return {
    text: extracted.map((part) => `Fájl: ${part.name}\n${part.text}`).join("\n\n"),
    notes,
    files: extracted,
  };
}

export async function summarizeText({ text, instruction, stream = false } = {}) {
  if (stream === true) {
    throw httpError(400, "A streamelés nincs bekapcsolva.", "invalid_request_error", "stream_unsupported");
  }
  if (typeof text !== "string" || !text.trim()) {
    throw httpError(400, "A text mező kötelező.", "invalid_request_error", "invalid_request");
  }
  if (instruction != null && typeof instruction !== "string") {
    throw httpError(400, "Az instruction mező szöveg legyen.", "invalid_request_error", "invalid_request");
  }
  const trimmed = text.trim();
  if (trimmed.length <= SHORT_SUMMARY) {
    return { summary: trimmed, model: null, task: null };
  }
  const ask =
    typeof instruction === "string" && instruction.trim()
      ? instruction.trim()
      : "Foglald össze az alábbi szöveget. A neveket, számokat és dátumokat tartsd meg.";
  const result = await completeChat({
    messages: [{ role: "user", content: `${ask}\n\nSzöveg:\n${trimmed}` }],
    model: "obudai",
  });
  return { summary: result.answer || "", model: result.model, task: result.task };
}

function messagesFromLegacy({ prompt = "", context = "", files = [] } = {}) {
  const messages = [];
  if (typeof context === "string" && context.trim()) messages.push({ role: "user", content: `Előzmény:\n${context}` });
  const text = String(prompt || "").trim() || (files.length ? "Nézd meg a csatolmányt." : "");
  const content = [];
  if (text) content.push({ type: "text", text });
  for (const file of files) {
    const mime = String(file?.mime || file?.contentType || "");
    const data = String(file?.base64 || file?.data || "");
    if (!data) continue;
    if (mime.toLowerCase().startsWith("image/")) {
      content.push({ type: "image_url", image_url: { url: `data:${mime || "image/jpeg"};base64,${data}` } });
    } else {
      content.push({ type: "file", name: String(file?.name || "fajl"), mime, data });
    }
  }
  if (content.length === 1 && content[0].type === "text") messages.push({ role: "user", content: text });
  else if (content.length) messages.push({ role: "user", content });
  else messages.push({ role: "user", content: text });
  return messages;
}

export async function submitAnswer(input = {}) {
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const files = Array.isArray(input.files) ? input.files : [];
  if (!prompt.trim() && files.length === 0) {
    throw httpError(400, "Kell egy prompt vagy egy fájl.", "invalid_request_error", "invalid_request");
  }
  if (input.stream === true) {
    throw httpError(400, "A streamelés nincs bekapcsolva.", "invalid_request_error", "stream_unsupported");
  }
  const result = await completeChat({
    messages: messagesFromLegacy({ prompt, context: input.context, files }),
    model: input.model,
    channelId: input.channelId,
    author: input.author,
  });
  return {
    statusCode: 200,
    body: {
      answer: result.answer,
      outline: result.outline,
      model: result.model,
      task: result.task,
      kind: result.task,
      lane: result.lane,
      reason: result.reason,
      fallback: result.fallback,
      source: result.source,
    },
  };
}
