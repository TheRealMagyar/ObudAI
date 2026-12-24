import { buildReplies, sendPayloads } from "../src/format.js";
import { classifyTurn, isThanks, needsFilesAbove } from "../src/router.js";
import { busyText, chatMessages, errorText, postChat, postRoute, publicError } from "./api.js";
import { fetchFiles, isOwnFormula, sourcesFrom } from "./files.js";

const HISTORY_LIMIT = 25;
const RECENT_LIMIT = 4;
const LINE_MAX = 400;
const REPLIED_MAX = 3000;
const TRANSCRIPT_MAX = 6000;
const BOT_ERROR = /Nem tudtam válaszolni|Nem sikerült elemezni|Unexpected token|időkorlátja lejárt/;
const STATUS_LINE = /^(?:Megkaptam|Megvan[.,]|Ez a következő|Már vár egy következő|Várj, még egy feladat|Túl sűrű volt)/;
const FILE_WORDS = new Set([
  "pdf", "fajl", "fájl", "file", "kep", "kép", "képet", "képen", "oldd", "meg", "fenti", "felett", "fentebb", "nevű", "nevu",
]);

function isNoise(message) {
  if (!message.author?.bot) return false;
  const text = message.content || "";
  return BOT_ERROR.test(text) || STATUS_LINE.test(text);
}

function attachmentNames(message) {
  return [...(message.attachments?.values?.() ?? [])].map((item) => item.name || "").filter((name) => !isOwnFormula(name));
}

function hasFile(message) {
  return sourcesFrom([message]).length > 0;
}

export function targetFile(instruction, newestFirst, botId) {
  const candidates = newestFirst.filter((item) => item.author?.id !== botId && hasFile(item));
  const words = (instruction.toLowerCase().match(/[a-z0-9áéíóöőúüű-]{3,}/gi) || []).filter((word) => !FILE_WORDS.has(word));
  const named = candidates.find((item) =>
    attachmentNames(item).some((name) => words.some((word) => name.toLowerCase().includes(word))),
  );
  return named || candidates[0] || null;
}

function authorName(message) {
  return message.member?.displayName || message.author?.username || "ismeretlen";
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function plainText(message) {
  const embeds = (message.embeds ?? []).map((embed) => embed.description || embed.title || "");
  return [message.content || "", ...embeds].join("\n").replace(/<@!?\d+>/g, "").trim();
}

export function line(message, max = LINE_MAX) {
  let text = plainText(message);
  if (max <= LINE_MAX) text = text.replace(/\s+/g, " ");
  const names = attachmentNames(message);
  if (names.length) text = `${text} [fájl: ${names.join(", ")}]`.trim();
  if (!text) text = hasFile(message) ? "[kép vagy fájl]" : "[üres]";
  return clip(`${authorName(message)}: ${text}`, max);
}

function transcriptOf(messages) {
  const text = messages.map((item) => line(item)).join("\n");
  if (text.length <= TRANSCRIPT_MAX) return text;
  return `(a régebbi rész kimaradt)\n${text.slice(-TRANSCRIPT_MAX)}`;
}

export function instructionFrom(message, botId) {
  return (message.content || "")
    .replace(/<@!?(\d+)>/g, (_, id) => {
      if (id === botId) return "";
      const user = message.mentions?.users?.get?.(id);
      return user ? `@${user.displayName || user.username}` : "";
    })
    .trim();
}

export function collectTurn({ message, replied = null, newestFirst = [], botId = "" }) {
  const instruction = instructionFrom(message, botId);
  const kind = classifyTurn({ prompt: instruction, hasFiles: hasFile(message) });
  const usable = newestFirst.filter((item) => !isNoise(item));

  if (isThanks(instruction) && !hasFile(message)) {
    const lastGood = usable.find((item) => item.author?.id === botId);
    return { instruction, kind, context: lastGood ? line(lastGood) : "", fileMessages: [] };
  }

  const fileMessages = [message];
  if (replied) fileMessages.push(replied);
  let target = null;
  if (!fileMessages.some(hasFile)) {
    if (needsFilesAbove(instruction)) target = targetFile(instruction, newestFirst, botId);
    else if (!instruction && !replied) target = targetFile("", newestFirst.slice(0, RECENT_LIMIT), botId);
    if (target) fileMessages.push(target);
  }

  let recent = usable.slice(0, RECENT_LIMIT);
  if (kind === "history" && !target) recent = usable;
  else if (target) recent = newestFirst.slice(0, Math.max(newestFirst.indexOf(target) + 1, RECENT_LIMIT)).filter((item) => !isNoise(item));
  const parts = [];
  const transcript = recent.filter((item) => item.id !== replied?.id).reverse();
  if (transcript.length) parts.push(transcriptOf(transcript));
  if (replied) parts.push(`Erre az üzenetre válaszol:\n${line(replied, REPLIED_MAX)}`);
  return { instruction, kind, context: parts.join("\n\n"), fileMessages };
}

async function ackStarted(message) {
  message.react("👀").catch(() => {});
  const fileName = message.attachments.first()?.name;
  const text = fileName ? `Megvan. Nekiállok: ${fileName}` : "Megvan. Nekiállok.";
  await message.reply({ content: text }).catch(() => {});
}

export async function handleMention(message, client) {
  if (!message.content.trim() && message.attachments.size === 0 && message.embeds.length === 0) {
    await message
      .reply(
        "Nem látom az üzenet szövegét. A Discord Developer Portalon kapcsold be a Message Content Intentet, majd indítsd újra a botot.",
      )
      .catch(() => {});
    return;
  }

  const showTyping = () => message.channel.sendTyping().catch(() => {});
  const typing = setInterval(showTyping, 8000);

  try {
    showTyping();
    const [fetched, replied] = await Promise.all([
      message.channel.messages.fetch({ limit: HISTORY_LIMIT, before: message.id }).catch((err) => {
        console.error("Előzmény:", err instanceof Error ? err.message : err);
        return new Map();
      }),
      message.reference?.messageId ? message.fetchReference().catch(() => null) : null,
    ]);
    const turn = collectTurn({ message, replied, newestFirst: [...fetched.values()], botId: client.user.id });
    const { files, notes } = await fetchFiles(sourcesFrom(turn.fileMessages));
    const messages = chatMessages({ text: turn.instruction, context: turn.context, files, notes });

    const route = await postRoute({ model: "obudai", messages });
    if (route.status === 429) {
      await message.reply(busyText(route.body)).catch(() => {});
      return;
    }
    if (!route.ok) {
      await message.reply(`Nem tudtam válaszolni: ${errorText(route.body)}`).catch(() => {});
      return;
    }
    if (route.body.lane === "heavy") await ackStarted(message);

    const result = await postChat({
      model: "obudai",
      messages,
      channelId: message.channelId,
      author: authorName(message),
    });
    if (result.status === 429) {
      await message.reply(busyText(result.body)).catch(() => {});
      return;
    }
    if (!result.ok) {
      await message.reply(`Nem tudtam válaszolni: ${errorText(result.body)}`).catch(() => {});
      return;
    }
    if (result.body.outline) await message.reply(String(result.body.outline).slice(0, 500)).catch(() => {});
    await sendPayloads(message, buildReplies(result.body.choices?.[0]?.message?.content || ""));
  } catch (err) {
    console.error(err);
    await message.reply(`Nem tudtam válaszolni: ${publicError(err)}`).catch(() => {});
  } finally {
    clearInterval(typing);
  }
}
