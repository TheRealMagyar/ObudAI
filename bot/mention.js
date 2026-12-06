import { buildReplies, sendPayloads } from "../src/format.js";
import { classifyTurn, isThanks, needsFilesAbove } from "../src/router.js";
import { busyText, chatMessages, errorText, postChat, postRoute, publicError } from "./api.js";

const HISTORY_LIMIT = 25;
const RECENT_LIMIT = 4;
const TRANSCRIPT_MAX = 2200;

function isBotError(message) {
  return /Nem tudtam válaszolni|Nem sikerült elemezni|Unexpected token|időkorlátja lejárt/.test(message.content || "");
}

const STATUS_LINE = /^(?:Megkaptam|Megvan[.,]|Ez a következő|Már vár egy következő|Várj, még egy feladat|Túl sűrű volt)/;

function isNoise(message) {
  const text = message.content || "";
  return isBotError(message) || STATUS_LINE.test(text);
}

function attachmentNames(message) {
  return [...(message.attachments?.values?.() ?? [])].map((item) => item.name || "");
}

function hasFile(message) {
  return Boolean(message.attachments?.size) || (message.embeds ?? []).some((embed) => embed.image || embed.thumbnail);
}

function targetFile(instruction, newestFirst) {
  const words = (instruction.toLowerCase().match(/[a-z0-9áéíóöőúüű-]{3,}/gi) || []).filter(
    (word) => !["pdf", "fajl", "file", "kep", "oldd", "meg", "fenti", "felett", "fentebb", "nevű", "nevu"].includes(word),
  );
  const named = newestFirst.find((item) =>
    attachmentNames(item).some((name) => {
      const base = name.toLowerCase();
      return words.some((word) => base.includes(word));
    }),
  );
  return named || newestFirst.find(hasFile) || null;
}

function authorName(message) {
  return message.member?.displayName || message.author?.username || "ismeretlen";
}

function line(message) {
  let text = (message.content || "").replace(/<@!?\d+>/g, "").replace(/\s+/g, " ").trim();
  const names = attachmentNames(message);
  if (names.length) text = `${text} [fájl: ${names.join(", ")}]`.trim();
  if (!text && hasFile(message)) text = "[kép vagy fájl]";
  if (!text) text = "[üres]";
  const row = `${authorName(message)}: ${text}`;
  return row.length > 180 ? `${row.slice(0, 179)}…` : row;
}

function capTranscript(messages) {
  const text = messages.map((item) => line(item)).join("\n");
  if (text.length <= TRANSCRIPT_MAX) return text || "(nincs korábbi üzenet)";
  return `(a régebbi rész kimaradt)\n${text.slice(text.length - TRANSCRIPT_MAX)}`;
}

function contextUntilFile(instruction, newestFirst) {
  const target = targetFile(instruction, newestFirst);
  if (!target) return [...newestFirst.filter((item) => !isNoise(item)).slice(0, RECENT_LIMIT)].reverse();
  const index = newestFirst.indexOf(target);
  return [...newestFirst.slice(0, index + 1)].reverse().filter((item) => !isNoise(item));
}

async function downloadFile(url, name, mime) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > 25 * 1024 * 1024) return null;
  return { name: name || "fajl", mime: mime || "", base64: buffer.toString("base64") };
}

async function filesFrom(messages) {
  const files = [];
  const seen = new Set();
  for (const message of messages) {
    for (const attachment of message.attachments?.values?.() ?? []) {
      if (!attachment.url || seen.has(attachment.url)) continue;
      seen.add(attachment.url);
      const file = await downloadFile(attachment.url, attachment.name, attachment.contentType || "");
      if (file) files.push(file);
    }
    for (const embed of message.embeds ?? []) {
      const url = embed.image?.url || embed.thumbnail?.url;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      const file = await downloadFile(url, embed.title || "beagyazott-kep", "image/jpeg");
      if (file) files.push(file);
    }
  }
  return files;
}

function ackStarted(message) {
  message.react("👀").catch(() => {});
  const fileName = message.attachments.first()?.name;
  const text = fileName ? `Megvan. Nekiállok: ${fileName}` : "Megvan. Nekiállok.";
  message.reply({ content: text, allowedMentions: { parse: ["users"], repliedUser: true } }).catch(() => {});
}

async function deliver(message, body) {
  if (body?.error && !body.answer) {
    await message.reply(`Nem tudtam válaszolni: ${body.error}`).catch(() => {});
    return;
  }
  if (body?.outline) await message.reply(String(body.outline).slice(0, 500)).catch(() => {});
  await sendPayloads(message, buildReplies(body?.answer || ""));
}

export async function handleMention(message, client) {
  if (!message.mentions.has(client.user)) return;

  if (!message.content.trim() && message.attachments.size === 0 && message.embeds.length === 0) {
    await message.reply(
      "Nem látom az üzenet szövegét. A Discord Developer Portalon kapcsold be a Message Content Intentet, majd indítsd újra a botot.",
    );
    return;
  }

  const typing = setInterval(() => {
    message.channel.sendTyping().catch(() => {});
  }, 8000);

  try {
    await message.channel.sendTyping();
    const instruction = message.content.replace(/<@!?\d+>/g, " ").replace(/\s+/g, " ").trim();
    const hasFiles = message.attachments.size > 0 || message.embeds.some((embed) => embed.image || embed.thumbnail);
    const kind = classifyTurn({ prompt: instruction, hasFiles });
    const fetched = await message.channel.messages.fetch({
      limit: kind === "chat" || kind === "thanks" ? 8 : HISTORY_LIMIT,
      before: message.id,
    });
    const newestFirst = [...fetched.values()];
    const replied = message.reference?.messageId ? await message.fetchReference().catch(() => null) : null;
    const usable = newestFirst.filter((item) => !isNoise(item));
    let context = "";
    const fileMessages = [];

    if (isThanks(instruction)) {
      const lastGood = usable.find((item) => item.author?.bot && item.content && !STATUS_LINE.test(item.content));
      context = lastGood ? line(lastGood) : "";
    } else {
      const transcript =
        kind === "history"
          ? [...usable].reverse()
          : kind === "task" && needsFilesAbove(instruction)
            ? contextUntilFile(instruction, newestFirst)
            : [...usable.slice(0, RECENT_LIMIT)].reverse();
      if (replied && kind !== "chat") transcript.push(replied);
      context = transcript.length ? capTranscript(transcript) : "";
      if (kind === "task") fileMessages.push(message);
      if (replied && kind !== "chat") fileMessages.push(replied);
      if ((kind === "task" || kind === "history") && needsFilesAbove(instruction) && message.attachments.size === 0) {
        const target = targetFile(instruction, newestFirst);
        if (target) fileMessages.push(target);
      }
    }

    const files = isThanks(instruction) || kind === "chat" ? [] : await filesFrom(fileMessages);
    const messages = chatMessages({ text: instruction, context, files });
    const route = await postRoute({ model: "obudai", messages });
    if (route.status === 429) {
      await message.reply(busyText(route.body)).catch(() => {});
      return;
    }
    if (!route.ok) {
      await message.reply(`Nem tudtam válaszolni: ${errorText(route.body)}`).catch(() => {});
      return;
    }
    if (route.body.lane === "heavy") ackStarted(message);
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
    await deliver(message, {
      answer: result.body.choices?.[0]?.message?.content || "",
      outline: result.body.outline || "",
    });
  } catch (err) {
    console.error(err);
    await message.reply(`Nem tudtam válaszolni: ${publicError(err)}`).catch(() => {});
  } finally {
    clearInterval(typing);
  }
}
