import { createHash } from "node:crypto";
import { chat, publicError, systemPrompt } from "./genai.js";
import { waitForContext } from "./amk.js";
import { compactDocuments, gatherBuffers, imageParts } from "./documents.js";
import { recallMessages, rememberTurn } from "./db.js";
import {
  adjustPlan,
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

// Több MB-os adatnál a regex a teljes szövegre drága, ezért csak a fejlécet nézi.
export function decodeDataUrl(url) {
  const text = String(url || "").trim();
  const comma = text.indexOf(",");
  const match = /^data:([^;,]+)(?:;[^;,]+)*;base64$/i.exec(comma === -1 ? "" : text.slice(0, comma));
  if (!match) return null;
  const buffer = decodeBase64(text.slice(comma + 1));
  return buffer ? { mime: match[1], buffer } : null;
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

async function remember(channelId, author, prompt, answer) {
  if (!channelId || !answer) return;
  try {
    await rememberTurn(channelId, author || "valaki", prompt || "[üzenet]");
    await rememberTurn(channelId, "Astra", String(answer).slice(0, 1500));
  } catch (err) {
    console.error("Emlékezet:", publicError(err));
  }
}

async function recall(channelId, question) {
  try {
    const matching = await recallMessages(channelId, question);
    return matching.length ? matching : await recallMessages(channelId, "");
  } catch (err) {
    console.error("Emlékezet:", publicError(err));
    return [];
  }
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

function hasImages(messages) {
  return messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"));
}

async function ask(messages, selected, timeoutMs, { maxTokens, signal, strict = false } = {}) {
  try {
    return { text: await chat(messages, { model: selected, timeoutMs, maxTokens, signal }), model: selected };
  } catch (err) {
    if (signal?.aborted || err?.status === 401 || err?.status === 403) throw err;
    const spare = [fallbackFor(selected)];
    if (!strict && !hasImages(messages)) spare.push(models.flash);
    for (const fallback of new Set(spare)) {
      if (!fallback || fallback === selected) continue;
      console.error(`${selected}: ${publicError(err)} Helyette: ${fallback}`);
      try {
        return {
          text: await chat(messages, { model: fallback, timeoutMs: Math.min(timeoutMs, 90_000), signal }),
          model: fallback,
        };
      } catch (next) {
        if (signal?.aborted) throw next;
        console.error(`${fallback}: ${publicError(next)}`);
      }
    }
    throw err;
  }
}

async function runPlan(plan, prepared) {
  const system = prepared.thanks
    ? `${systemPrompt}\nA felhasználó csak megköszönte az előző választ. Egy rövid, természetes mondat. Ne magyarázz hibát, ne kérj új fájlt, ne elemezz.`
    : systemPrompt;
  const withImages = chatMessages(system, prepared.messages, prepared.extra, prepared.images);
  const question = prepared.question || "Nézd meg a csatolmányt.";
  const { signal } = prepared;

  if (plan.steps?.includes("vision") && plan.steps.includes("code")) {
    const extracted = await ask(
      [
        {
          role: "system",
          content: "Írd ki szó szerint a képen látható feladat vagy kód teljes szövegét, a képleteket LaTeX-ben. Ha ábra van, írd le. Ne oldd meg.",
        },
        { role: "user", content: [{ type: "text", text: question }, ...prepared.images] },
      ],
      models.vision,
      90_000,
      { maxTokens: 2500, signal },
    );
    const solved = await ask(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: `${userBlob(prepared.messages, prepared.extra)}\n\nA kép szövege:\n${extracted.text}` },
      ],
      models.code,
      plan.timeoutMs,
      { signal },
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
      { signal },
    ).catch(() => ({ text: "", model: models.mid }));
    const solved = await ask(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: blob },
      ],
      models.code,
      plan.timeoutMs,
      { signal },
    );
    const outline = await outlined;
    return { answer: solved.text, outline: String(outline.text || "").slice(0, 500), model: solved.model };
  }

  const selected = plan.model || modelForStep(plan.steps?.[0]);
  const options = { signal, strict: plan.source === "request" };
  let result = await ask(withImages, selected, plan.timeoutMs, options);
  if (prepared.text && /nincs konkrét feladat|pontosítsd|nem látom a (?:feladat|csatol|fájl|dokumentum)/i.test(result.text)) {
    result = await ask(
      chatMessages(
        `${systemPrompt}\nA dokumentum vagy a kép az üzenetben van. Válaszolj arra. Ne kérj pontosítást, és ne mondd, hogy nem látod.`,
        prepared.messages,
        prepared.extra,
        prepared.images,
      ),
      selected,
      plan.timeoutMs,
      options,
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

// Karakterben mérve ennyi dokumentum megy egy modellnek tömörítés nélkül.
const DOCUMENT_BUDGET = { reason: 60_000, code: 24_000, mid: 24_000, vision_code: 16_000, vision: 12_000, chat: 12_000 };

async function executePlan(initial, messages, meta) {
  let plan = initial;
  const question = readSignals(messages).text.trim();
  if (plan.draft && plan.task === "chat" && plan.model === models.flash && !needsAmk(question)) {
    remember(meta.channelId, meta.author, question, plan.draft);
    return pack(plan, { answer: plan.draft, outline: "", model: models.flash });
  }

  const solving = Boolean(plan.steps?.includes("code") || plan.task === "code" || plan.task === "vision_code");
  const loaded = await loadMessages(messages, solving);
  const images = imageContent(loaded.fresh.images, loaded.remoteImages);
  plan = adjustPlan(plan, {
    files: loaded.fresh.texts.length,
    images: images.length,
    chars: question.length + loaded.fresh.texts.reduce((sum, part) => sum + part.text.length, 0),
  });
  const condensed = await compactDocuments(loaded.fresh.texts, question, chat, DOCUMENT_BUDGET[plan.task] ?? 24_000);
  const notes = [...(loaded.fresh.notes || []), condensed.note].filter(Boolean);
  const amk = needsAmk(question) ? await waitForContext(question) : "";
  const memory =
    needsHistory(question) && meta.channelId ? await recall(meta.channelId, question) : [];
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
    images,
    signal: meta.signal,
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

async function withHeavy(work, signal) {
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
    // Aki közben bontotta a kapcsolatot, annak már nem dolgozunk.
    if (signal?.aborted) throw httpError(499, "A kérést közben megszakították.", "invalid_request_error", "client_closed");
    return await work();
  } finally {
    releaseQueue();
  }
}

export async function completeChat({ messages, model, channelId = "", author = "", signal } = {}) {
  const plan = await planChat(messages, model);
  const run = () =>
    executePlan(plan, messages, {
      channelId: String(channelId || ""),
      author: String(author || ""),
      signal,
    });
  if (plan.lane !== "heavy") return run();
  return withHeavy(run, signal);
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

export async function summarizeText({ text, instruction, stream = false, signal } = {}) {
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
    signal,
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

export async function submitAnswer(input = {}, signal) {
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
    signal,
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
