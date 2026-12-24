import { AttachmentBuilder, EmbedBuilder } from "discord.js";
import { renderLatex, simpleMath } from "./latex.js";

const COLOR = 0x6e2a3c;
const CONTENT_LIMIT = 1900;
const EMBED_LIMIT = 3500;
const EMBED_BUDGET = 5600;
const allowedMentions = { parse: ["users"], repliedUser: true };

function stripThinking(text) {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/gi, "").trim();
}

function isInlineMath(inner) {
  const text = inner.trim();
  if (!text || text.length > 300) return false;
  if (/^\d[\d\s.,]*$/.test(text)) return false;
  if (/[\\^_{}=]/.test(text)) return true;
  return /^[\w.+-]+$/.test(text) && text.length <= 16;
}

function splitPieces(input) {
  const pieces = [];
  const tokenRe = /```[\s\S]*?(?:```|$)|`[^`\n]+`|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\$)([^$\n]+?)\$(?!\$)/g;
  let last = 0;
  for (const match of input.matchAll(tokenRe)) {
    if (match.index > last) pieces.push({ type: "text", value: input.slice(last, match.index) });
    const raw = match[0];
    if (raw.startsWith("```") || raw.startsWith("`")) pieces.push({ type: "text", value: raw });
    else if (raw.startsWith("$$")) pieces.push({ type: "math", value: raw.slice(2, -2).trim(), display: true });
    else if (raw.startsWith("\\[")) pieces.push({ type: "math", value: raw.slice(2, -2).trim(), display: true });
    else if (raw.startsWith("\\(")) pieces.push({ type: "math", value: raw.slice(2, -2).trim(), display: false });
    else if (isInlineMath(raw.slice(1, -1))) pieces.push({ type: "math", value: raw.slice(1, -1).trim(), display: false });
    else pieces.push({ type: "text", value: raw });
    last = match.index + raw.length;
  }
  if (last < input.length) pieces.push({ type: "text", value: input.slice(last) });
  return pieces;
}

function renderBlocks(markdown) {
  const blocks = [];
  let text = "";
  let imageIndex = 0;
  const flush = () => {
    if (text.trim()) blocks.push({ type: "text", text: text.replace(/^\n+/, "").trimEnd() });
    text = "";
  };

  for (const piece of splitPieces(markdown)) {
    if (piece.type === "text") {
      text += piece.value;
      continue;
    }
    const plain = piece.display ? null : simpleMath(piece.value);
    if (plain) {
      text += plain;
      continue;
    }
    const png = renderLatex(piece.value, piece.display);
    if (!png) {
      text += `\n\`\`\`\n${piece.value}\n\`\`\`\n`;
      continue;
    }
    flush();
    imageIndex += 1;
    blocks.push({ type: "image", name: `formula-${imageIndex}.png`, data: png });
  }
  flush();
  return blocks;
}

export function chunkText(text, limit) {
  const parts = [];
  let rest = text.trimEnd().replace(/^\n+/, "");
  let open = null;
  while (rest) {
    const head = open === null ? "" : `\`\`\`${open}\n`;
    const room = limit - head.length - 4;
    let piece = rest;
    if (rest.length > room) {
      let cut = rest.lastIndexOf("\n\n", room);
      if (cut < room * 0.5) cut = rest.lastIndexOf("\n", room);
      if (cut < room * 0.5) cut = rest.lastIndexOf(" ", room);
      if (cut < 1) cut = room;
      piece = rest.slice(0, cut);
    }
    // A sortörést levágjuk, a behúzást nem, mert a kódban számít.
    rest = rest.slice(piece.length).replace(/^\n+/, "");
    for (const match of piece.matchAll(/```([\w+#.-]*)/g)) open = open === null ? match[1] : null;
    let out = head + piece.trimEnd();
    if (open !== null) {
      out += "\n```";
      if (rest.startsWith("```")) {
        rest = rest.slice(3).replace(/^\n+/, "");
        open = null;
      }
    }
    if (out.trim()) parts.push(out);
  }
  return parts;
}

function textLength(blocks) {
  return blocks.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
}

function embedWeight(embed) {
  const data = embed.data;
  return (data.title?.length ?? 0) + (data.description?.length ?? 0) + (data.footer?.text?.length ?? 0);
}

function toEmbedDescription(text) {
  return text
    .split(/(```[\s\S]*?(?:```|$))/)
    .map((part) => (part.startsWith("```") ? part : part.replace(/^#{1,6}\s+(.+)$/gm, "**$1**")))
    .join("")
    .trim();
}

function hasHeading(text) {
  return /^#{1,6}\s/m.test(text.replace(/```[\s\S]*?(?:```|$)/g, ""));
}

function finalize(current) {
  const payload = { allowedMentions };
  if (current.content) payload.content = current.content;
  if (current.embeds.length) payload.embeds = current.embeds;
  if (current.files.length) payload.files = current.files;
  if (!payload.content && !payload.embeds && !payload.files) return null;
  return payload;
}

export function buildReplies(markdown, { forceEmbed = false } = {}) {
  const clean = stripThinking(String(markdown ?? "")).replace(/\u0000/g, "");
  if (!clean) return [{ content: "Üres válasz.", allowedMentions }];

  const blocks = renderBlocks(clean);
  const useEmbed = forceEmbed || hasHeading(clean) || textLength(blocks) > 1500;
  const messages = [];
  let current = { content: "", embeds: [], files: [], weight: 0 };

  const flush = () => {
    const payload = finalize(current);
    if (payload) messages.push(payload);
    current = { content: "", embeds: [], files: [], weight: 0 };
  };

  for (const block of blocks) {
    if (block.type === "text") {
      if (!useEmbed && current.files.length) flush();
      for (const chunk of chunkText(block.text, useEmbed ? EMBED_LIMIT : CONTENT_LIMIT)) {
        if (useEmbed) {
          const description = toEmbedDescription(chunk);
          if (!description) continue;
          const embed = new EmbedBuilder().setColor(COLOR).setDescription(description);
          if (current.embeds.length >= 10 || current.weight + embedWeight(embed) > EMBED_BUDGET) flush();
          current.embeds.push(embed);
          current.weight += embedWeight(embed);
        } else {
          const next = current.content ? `${current.content}\n${chunk}` : chunk;
          if (current.files.length || next.length > CONTENT_LIMIT) flush();
          current.content = current.content ? `${current.content}\n${chunk}` : chunk;
        }
      }
      continue;
    }

    const file = new AttachmentBuilder(block.data, { name: block.name });
    const imageEmbed = useEmbed
      ? new EmbedBuilder().setColor(COLOR).setImage(`attachment://${block.name}`)
      : null;
    if (
      current.files.length >= 10 ||
      (imageEmbed && (current.embeds.length >= 10 || current.weight + embedWeight(imageEmbed) > EMBED_BUDGET))
    ) {
      flush();
    }
    current.files.push(file);
    if (imageEmbed) {
      current.embeds.push(imageEmbed);
      current.weight += embedWeight(imageEmbed);
    }
  }
  flush();

  if (!messages.length) return [{ content: "Üres válasz.", allowedMentions }];
  const embeds = messages.flatMap((message) => message.embeds ?? []);
  if (embeds.length) {
    embeds[0].setTitle("Astra");
    embeds[embeds.length - 1].setFooter({ text: "Csipkelődöm. A tény akkor is marad." });
  }
  return messages;
}

export async function sendPayloads(target, payloads) {
  const list = payloads.length ? payloads : [{ content: "Üres válasz.", allowedMentions }];
  const [first, ...rest] = list;

  if (typeof target.isChatInputCommand === "function" && target.isChatInputCommand()) {
    if (target.deferred || target.replied) await target.editReply(first);
    else await target.reply(first);
    for (const payload of rest) await target.followUp(payload);
    return;
  }

  const sent = await target.reply(first);
  for (const payload of rest) {
    await target.channel
      .send({ ...payload, reply: { messageReference: sent.id, failIfNotExists: false } })
      .catch(() => target.channel.send(payload));
  }
}
