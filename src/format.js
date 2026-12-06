import { existsSync } from "node:fs";
import { AttachmentBuilder, EmbedBuilder } from "discord.js";
import katex from "katex";
import { Resvg } from "@resvg/resvg-js";

const COLOR = 0x6e2a3c;
const CONTENT_LIMIT = 1900;
const EMBED_LIMIT = 3500;
const EMBED_BUDGET = 5600;
const allowedMentions = { parse: ["users"], repliedUser: true };

const fontFiles = [
  "C:\\Windows\\Fonts\\cambria.ttc",
  "C:\\Windows\\Fonts\\seguisym.ttf",
  "C:\\Windows\\Fonts\\segoeui.ttf",
  "C:\\Windows\\Fonts\\segoeuii.ttf",
].filter((file) => existsSync(file));

const fontOptions = {
  font: {
    loadSystemFonts: true,
    fontFiles,
    defaultFontFamily: "Segoe UI",
    sansSerifFamily: "Segoe UI",
  },
  textRendering: 1,
};

const measureCache = new Map();
const LOOSE_OPS = new Set(["=", "<", ">", "≤", "≥", "≈", "≠", "±", "×", "·", "+", "−", "-", "–", "→", "←"]);
const LARGE_OPS = new Set(["∑", "∏", "∫", "∮", "⋃", "⋂", "∐", "⨁", "⨂", "⋁", "⋀"]);
const FENCES = new Set(["(", ")", "[", "]", "{", "}", "|", "‖"]);

const num = (value) => (Math.round(value * 100) / 100).toString();

function empty() {
  return { width: 0, height: 0, depth: 0, body: "" };
}

function escapeXml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decode(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (_, entity) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X"
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    }
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity] ?? _;
  });
}

function parseStartTag(token) {
  const selfClosing = /\/\s*$/.test(token);
  const body = token.replace(/\/\s*$/, "").trim();
  const nameEnd = body.search(/\s/);
  const tag = (nameEnd === -1 ? body : body.slice(0, nameEnd)).toLowerCase();
  const attrs = {};
  const rest = nameEnd === -1 ? "" : body.slice(nameEnd);
  for (const match of rest.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1]] = decode(match[2]);
  }
  return { tag, attrs, selfClosing };
}

function parseNodes(xml, index) {
  const nodes = [];
  let i = index;
  while (i < xml.length) {
    if (xml.startsWith("</", i)) break;
    if (xml[i] === "<") {
      if (xml.startsWith("<!--", i)) {
        const end = xml.indexOf("-->", i);
        i = end === -1 ? xml.length : end + 3;
        continue;
      }
      const close = xml.indexOf(">", i);
      if (close === -1) break;
      const { tag, attrs, selfClosing } = parseStartTag(xml.slice(i + 1, close));
      i = close + 1;
      if (tag.startsWith("!") || tag.startsWith("?")) continue;
      if (selfClosing) {
        nodes.push({ tag, attrs, children: [] });
        continue;
      }
      const inner = parseNodes(xml, i);
      i = inner.i;
      if (xml.startsWith("</", i)) {
        const end = xml.indexOf(">", i);
        i = end === -1 ? xml.length : end + 1;
      }
      nodes.push({ tag, attrs, children: inner.nodes });
      continue;
    }
    const next = xml.indexOf("<", i);
    const text = decode(xml.slice(i, next === -1 ? xml.length : next));
    if (text) nodes.push({ tag: "#text", text, attrs: {}, children: [] });
    i = next === -1 ? xml.length : next;
  }
  return { nodes, i };
}

function nodeText(node) {
  if (!node) return "";
  if (node.tag === "#text") return node.text;
  return node.children.map(nodeText).join("");
}

function elementChildren(node) {
  return node.children.filter((child) => child.tag !== "#text" || child.text.trim());
}

function measureToken(text, size, italic, family) {
  const key = `${size}|${italic}|${family}|${text}`;
  const cached = measureCache.get(key);
  if (cached) return cached;

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="600">
  <text x="20" y="300" font-size="${num(size)}" font-family="${family}" font-style="${italic ? "italic" : "normal"}" fill="#111827">${escapeXml(text)}</text>
</svg>`;
  const bbox = new Resvg(svg, fontOptions).innerBBox();
  const metrics = bbox
    ? {
        width: bbox.width + size * 0.08,
        height: Math.max(size * 0.35, 300 - bbox.y) + size * 0.04,
        depth: Math.max(0, bbox.y + bbox.height - 300) + size * 0.04,
      }
    : { width: text.length * size * 0.62, height: size * 0.75, depth: size * 0.22 };
  measureCache.set(key, metrics);
  return metrics;
}

function layoutToken(text, size, tag) {
  const value = text.replace(/\s+/g, " ");
  if (!value.trim()) return empty();
  const italic = tag === "mi";
  const family = tag === "mo" ? "Segoe UI Symbol, Segoe UI, sans-serif" : "Segoe UI, sans-serif";
  const metrics = measureToken(value, size, italic, family);
  return {
    ...metrics,
    body: `<text x="0" y="0" font-size="${num(size)}" font-family="${family}" font-style="${italic ? "italic" : "normal"}" fill="#111827" xml:space="preserve">${escapeXml(value)}</text>`,
  };
}

function place(box, x, baseline) {
  if (!box?.body) return "";
  return `<g transform="translate(${num(x)} ${num(baseline)})">${box.body}</g>`;
}

function isFence(node) {
  if (!node || node.tag !== "mo" || node.attrs?.stretchy === "false") return false;
  return FENCES.has(nodeText(node).trim());
}

function isLargeOp(node) {
  return node?.tag === "mo" && LARGE_OPS.has(nodeText(node).trim());
}

function gapBefore(node, size) {
  if (node.tag !== "mo") return size * 0.06;
  return LOOSE_OPS.has(nodeText(node).trim()) ? size * 0.22 : size * 0.08;
}

function layoutFence(node, size, height, depth) {
  const text = nodeText(node).trim();
  const span = height + depth;
  const width = Math.max(size * 0.38, span * 0.11);
  const top = -height;
  const bottom = depth;
  const stroke = Math.max(1.7, size * 0.045);
  const mid = (top + bottom) / 2;
  let d;
  if (text === "(") d = `M ${num(width)} ${num(top)} Q ${num(stroke)} ${num(mid)} ${num(width)} ${num(bottom)}`;
  else if (text === ")") d = `M 0 ${num(top)} Q ${num(width - stroke)} ${num(mid)} 0 ${num(bottom)}`;
  else if (text === "[") d = `M ${num(width)} ${num(top)} H ${num(stroke)} V ${num(bottom)} H ${num(width)}`;
  else if (text === "]") d = `M 0 ${num(top)} H ${num(width - stroke)} V ${num(bottom)} H 0`;
  else if (text === "{") {
    d = `M ${num(width)} ${num(top)} Q ${num(stroke)} ${num(top + span * 0.25)} ${num(stroke)} ${num(mid)} Q ${num(stroke)} ${num(bottom - span * 0.25)} ${num(width)} ${num(bottom)}`;
  } else if (text === "}") {
    d = `M 0 ${num(top)} Q ${num(width - stroke)} ${num(top + span * 0.25)} ${num(width - stroke)} ${num(mid)} Q ${num(width - stroke)} ${num(bottom - span * 0.25)} 0 ${num(bottom)}`;
  } else d = `M ${num(width / 2)} ${num(top)} V ${num(bottom)}`;

  return {
    width: width + stroke,
    height,
    depth,
    body: `<path d="${d}" fill="none" stroke="#111827" stroke-width="${num(stroke)}" stroke-linecap="round" stroke-linejoin="round"/>`,
  };
}

function layoutRow(children, size) {
  const items = [];
  for (const child of children) {
    if (child.tag === "#text" && !child.text.trim()) continue;
    items.push({ node: child, fence: isFence(child) });
  }
  if (!items.length) return empty();

  const laid = items.map((item) => ({
    ...item,
    box: item.fence ? null : layout(item.node, size),
  }));

  let height = 0;
  let depth = 0;
  for (const item of laid) {
    if (!item.box) continue;
    height = Math.max(height, item.box.height);
    depth = Math.max(depth, item.box.depth);
  }
  if (height === 0) height = size * 0.72;

  const tall = height + depth > size * 1.45;
  for (const item of laid) {
    if (!item.fence) continue;
    item.box = tall ? layoutFence(item.node, size, height, depth) : layout(item.node, size);
    height = Math.max(height, item.box.height);
    depth = Math.max(depth, item.box.depth);
  }

  let width = 0;
  let body = "";
  laid.forEach((item, index) => {
    if (index > 0) width += gapBefore(item.node, size);
    body += place(item.box, width, 0);
    width += item.box.width;
  });
  return { width, height, depth, body };
}

function layoutScripts(kids, size, mode) {
  const base = kids[0] ? layout(kids[0], size) : empty();
  const sub = mode !== "sup" && kids[1] ? layout(kids[1], size * 0.68) : null;
  const sup = mode === "sup" ? (kids[1] ? layout(kids[1], size * 0.68) : null) : (kids[2] ? layout(kids[2], size * 0.68) : null);
  const gap = size * 0.05;
  const width = base.width + gap + Math.max(sub?.width ?? 0, sup?.width ?? 0);
  const x = base.width + gap;
  let height = base.height;
  let depth = base.depth;
  let body = place(base, 0, 0);

  if (sup) {
    const shift = Math.max(base.height * 0.42, size * 0.35);
    height = Math.max(height, shift + sup.height);
    depth = Math.max(depth, sup.depth - shift);
    body += place(sup, x, -shift);
  }
  if (sub) {
    const shift = Math.max(base.depth + sub.height * 0.55, size * 0.28);
    height = Math.max(height, sub.height - shift);
    depth = Math.max(depth, shift + sub.depth);
    body += place(sub, x, shift);
  }
  return { width, height, depth, body };
}

function layoutUnderOver(kids, size, mode) {
  const baseNode = kids[0];
  const base = baseNode ? layout(baseNode, isLargeOp(baseNode) ? size * 1.55 : size) : empty();
  const under = mode !== "over" && kids[1] ? layout(kids[1], size * 0.62) : null;
  const overNode = mode === "over" ? kids[1] : kids[2];
  const over = overNode ? layout(overNode, size * 0.62) : null;
  const gap = size * 0.1;
  const width = Math.max(base.width, under?.width ?? 0, over?.width ?? 0);
  let height = base.height;
  let depth = base.depth;
  let body = place(base, (width - base.width) / 2, 0);

  if (over) {
    const y = -(base.height + gap + over.depth);
    height = Math.max(height, -y + over.height);
    body += place(over, (width - over.width) / 2, y);
  }
  if (under) {
    const y = base.depth + gap + under.height;
    depth = Math.max(depth, y + under.depth);
    body += place(under, (width - under.width) / 2, y);
  }
  return { width, height, depth, body };
}

function layoutFrac(node, size) {
  const kids = elementChildren(node);
  const numBox = kids[0] ? layout(kids[0], size * 0.86) : empty();
  const denBox = kids[1] ? layout(kids[1], size * 0.86) : empty();
  const thickness = node.attrs?.linethickness;
  const hideBar = thickness === "0" || thickness === "0px" || thickness === "0em";
  const pad = size * 0.22;
  const width = Math.max(numBox.width, denBox.width) + pad * 2;
  const gap = size * (hideBar ? 0.08 : 0.16);
  const bar = hideBar ? 0 : Math.max(1.7, size * 0.045);
  const barY = -size * 0.22;
  const numBaseline = barY - gap - numBox.depth;
  const denBaseline = barY + bar + gap + denBox.height;
  const body = [
    place(numBox, (width - numBox.width) / 2, numBaseline),
    hideBar ? "" : `<rect x="0" y="${num(barY)}" width="${num(width)}" height="${num(bar)}" fill="#111827"/>`,
    place(denBox, (width - denBox.width) / 2, denBaseline),
  ].join("");
  return {
    width,
    height: -(numBaseline - numBox.height),
    depth: denBaseline + denBox.depth,
    body,
  };
}

function radical(inner, index, size) {
  const stroke = Math.max(1.8, size * 0.042);
  const radW = size * 0.78;
  const padTop = size * 0.18;
  const indexWidth = index ? index.width * 0.85 : 0;
  const width = indexWidth + radW + inner.width + size * 0.12;
  const height = inner.height + padTop;
  const depth = Math.max(inner.depth, size * 0.08);
  const top = -height;
  const bottom = Math.max(depth * 0.35, size * 0.12);
  const startX = indexWidth + stroke;
  const path = `M ${num(startX)} ${num(top + (height + bottom) * 0.55)} L ${num(startX + radW * 0.38)} ${num(bottom)} L ${num(startX + radW * 0.72)} ${num(top + stroke)} H ${num(width - stroke)}`;
  let body = `<path d="${path}" fill="none" stroke="#111827" stroke-width="${num(stroke)}" stroke-linejoin="round" stroke-linecap="round"/>`;
  body += place(inner, indexWidth + radW, 0);
  if (index) body += place(index, 0, top + index.height * 0.2);
  return { width, height, depth, body };
}

function layoutTable(node, size) {
  const rows = elementChildren(node).filter((child) => child.tag === "mtr" || child.tag === "mlabeledtr");
  const grid = rows.map((row) =>
    elementChildren(row)
      .filter((cell) => cell.tag === "mtd")
      .map((cell) => layoutRow(elementChildren(cell), size * 0.95)),
  );
  const cols = Math.max(0, ...grid.map((row) => row.length));
  if (!cols) return empty();

  const colW = Array(cols).fill(0);
  const rowH = [];
  const rowD = [];
  grid.forEach((row, rowIndex) => {
    let rowHeight = size * 0.3;
    let rowDepth = size * 0.12;
    row.forEach((cell, column) => {
      colW[column] = Math.max(colW[column], cell.width);
      rowHeight = Math.max(rowHeight, cell.height);
      rowDepth = Math.max(rowDepth, cell.depth);
    });
    rowH[rowIndex] = rowHeight;
    rowD[rowIndex] = rowDepth;
  });

  const colGap = size * 0.6;
  const rowGap = size * 0.28;
  const width = colW.reduce((sum, value) => sum + value, 0) + colGap * Math.max(0, cols - 1);
  const total = rowH.reduce((sum, value, index) => sum + value + rowD[index], 0) + rowGap * Math.max(0, rows.length - 1);
  let cursor = -total / 2;
  let body = "";
  grid.forEach((row, rowIndex) => {
    const baseline = cursor + rowH[rowIndex];
    let x = 0;
    row.forEach((cell, column) => {
      body += place(cell, x + (colW[column] - cell.width) / 2, baseline);
      x += colW[column] + colGap;
    });
    cursor = baseline + rowD[rowIndex] + rowGap;
  });
  return { width, height: total / 2, depth: total / 2, body };
}

function layoutSpace(node, size) {
  const raw = node.attrs?.width ?? "0em";
  const value = Number.parseFloat(raw);
  const width = raw.endsWith("px") ? value : value * size;
  return { width: Number.isFinite(width) ? width : 0, height: 0, depth: 0, body: "" };
}

function layout(node, size) {
  if (!node) return empty();
  if (node.tag === "#text") return layoutToken(node.text, size, "mtext");

  const tag = node.tag;
  const kids = elementChildren(node);
  if (tag === "semantics") {
    const real = kids.find((child) => child.tag !== "annotation" && child.tag !== "annotation-xml");
    return real ? layout(real, size) : empty();
  }
  if (tag === "math" || tag === "mrow" || tag === "mstyle" || tag === "mpadded") return layoutRow(kids, size);
  if (tag === "mi" || tag === "mn" || tag === "mo" || tag === "mtext" || tag === "ms") {
    return layoutToken(nodeText(node), size, tag);
  }
  if (tag === "mspace") return layoutSpace(node, size);
  if (tag === "msup") return layoutScripts(kids, size, "sup");
  if (tag === "msub") return layoutScripts(kids, size, "sub");
  if (tag === "msubsup") return layoutScripts(kids, size, "subsup");
  if (tag === "mfrac") return layoutFrac(node, size);
  if (tag === "msqrt") return radical(layoutRow(kids, size), null, size);
  if (tag === "mroot") return radical(kids[0] ? layout(kids[0], size) : empty(), kids[1] ? layout(kids[1], size * 0.55) : null, size);
  if (tag === "munder") return layoutUnderOver(kids, size, "under");
  if (tag === "mover") return layoutUnderOver(kids, size, "over");
  if (tag === "munderover") return layoutUnderOver(kids, size, "underover");
  if (tag === "mtable") return layoutTable(node, size);
  if (tag === "mphantom") return { ...layoutRow(kids, size), body: "" };
  return layoutRow(kids, size);
}

function formulaToSvg(tex, displayMode) {
  const html = katex.renderToString(tex, { throwOnError: true, displayMode, output: "mathml" });
  const mathml = html.match(/<math\b[^>]*>[\s\S]*?<\/math>/)?.[0];
  if (!mathml) throw new Error("A KaTeX nem adott MathML-t.");
  const root = parseNodes(mathml, 0).nodes[0];
  const box = layout(root, displayMode ? 46 : 32);
  const pad = 18;
  const width = Math.max(24, Math.ceil(box.width + pad * 2));
  const height = Math.max(24, Math.ceil(box.height + box.depth + pad * 2));
  const baseline = pad + box.height;
  return {
    width,
    svg: `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" rx="12" fill="#f4f6f8"/>
  <g transform="translate(${pad} ${num(baseline)})">${box.body}</g>
</svg>`,
  };
}

export function renderLatex(tex, displayMode) {
  const source = tex?.trim();
  if (!source || source.length > 2000) return null;
  try {
    const { width, svg } = formulaToSvg(source, displayMode);
    const png = new Resvg(svg, {
      ...fontOptions,
      background: "#f4f6f8",
      fitTo: { mode: "zoom", value: width > 1400 ? 1 : 2 },
    }).render().asPng();
    return Buffer.from(png);
  } catch (err) {
    console.error("LaTeX render hiba:", err instanceof Error ? err.message : err);
    return null;
  }
}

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
  const tokenRe = /```[\s\S]*?```|`[^`\n]+`|\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\$)([^$\n]+?)\$(?!\$)/g;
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
    if (text.trim()) blocks.push({ type: "text", text: text.trim() });
    text = "";
  };

  for (const piece of splitPieces(markdown)) {
    if (piece.type === "text") {
      text += piece.value;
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

function balanceFences(parts) {
  let carry = false;
  return parts.map((part) => {
    let out = carry ? `\`\`\`\n${part}` : part;
    const count = out.match(/```/g)?.length ?? 0;
    if (count % 2 === 1) {
      out += "\n```";
      carry = true;
    } else {
      carry = false;
    }
    return out;
  });
}

function chunkText(text, limit) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf("\n", limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(" ", limit);
    if (cut < 1) cut = limit;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return balanceFences(parts).filter(Boolean);
}

function textLength(blocks) {
  return blocks.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
}

function embedWeight(embed) {
  const data = embed.data;
  return (data.title?.length ?? 0) + (data.description?.length ?? 0) + (data.footer?.text?.length ?? 0);
}

function toEmbedDescription(text) {
  return text.replace(/^#{1,6}\s+(.+)$/gm, "**$1**").trim();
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
  const useEmbed = forceEmbed || /^#{1,6}\s/m.test(clean) || textLength(blocks) > 1500;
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
