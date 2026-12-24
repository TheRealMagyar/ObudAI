import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const statePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../data/discord-state.json");

let state = { reactionRoles: [] };
let loading = null;
let queue = Promise.resolve();

function emojiId(stored) {
  const text = String(stored || "");
  const custom = text.match(/^<a?:[A-Za-z0-9_]{2,32}:(\d{17,20})>$/);
  if (custom) return custom[1];
  if (/^\d{17,20}$/.test(text)) return text;
  return null;
}

// A Discord hol küldi az U+FE0F jelet az emoji végén, hol nem.
function plainEmoji(text) {
  return String(text || "").replace(/\uFE0F/g, "");
}

export function canonicalEmoji(raw) {
  const text = String(raw || "").trim();
  const custom = text.match(/^<(a)?:([A-Za-z0-9_]{2,32}):(\d{17,20})>$/);
  if (custom) {
    const stored = `<${custom[1] ? "a" : ""}:${custom[2]}:${custom[3]}>`;
    return { stored, react: stored, id: custom[3], name: custom[2] };
  }
  if (/^\d{17,20}$/.test(text)) return { stored: text, react: text, id: text, name: null };
  if (!text || text.length > 64 || /[\s\u0000-\u001f\u007f]/.test(text)) return null;
  if (/^<a?:/.test(text) || /^:[A-Za-z0-9_]{2,32}:$/.test(text)) return null;
  return { stored: text, react: text, id: null, name: text };
}

export function sameEmoji(stored, emoji) {
  const id = emojiId(stored);
  if (id) return emoji?.id === id;
  if (emoji?.id) return false;
  return Boolean(emoji?.name) && plainEmoji(emoji.name) === plainEmoji(stored);
}

export function sameStoredEmoji(left, right) {
  const leftId = emojiId(left);
  const rightId = emojiId(right);
  if (leftId || rightId) return Boolean(leftId) && leftId === rightId;
  return plainEmoji(left) === plainEmoji(right);
}

function isRow(row) {
  return (
    row &&
    typeof row.guildId === "string" &&
    typeof row.channelId === "string" &&
    typeof row.messageId === "string" &&
    typeof row.emoji === "string" &&
    typeof row.roleId === "string"
  );
}

async function readState() {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      state = { reactionRoles: [] };
    } else {
      state = parsed;
      if (!Array.isArray(state.reactionRoles)) state.reactionRoles = [];
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      const backup = `${statePath}.hibas-${Date.now()}`;
      await fs.rename(statePath, backup).catch(() => {});
      console.error(`A discord állapot olvasása nem sikerült. Üres listával indulok, a régi fájl: ${backup}`);
    }
    state = { reactionRoles: [] };
  }
  state.reactionRoles = state.reactionRoles.filter(isRow);
}

function ensureLoaded() {
  if (!loading) loading = readState();
  return loading;
}

async function writeState() {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const draft = `${statePath}.tmp`;
  await fs.writeFile(draft, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(draft, statePath);
}

function enqueue(task) {
  const run = queue.then(task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function addReactionRole(row) {
  return enqueue(async () => {
    await ensureLoaded();
    const entry = {
      guildId: row.guildId,
      channelId: row.channelId,
      messageId: row.messageId,
      emoji: row.emoji,
      roleId: row.roleId,
    };
    const exists = state.reactionRoles.some(
      (item) =>
        item.guildId === entry.guildId &&
        item.channelId === entry.channelId &&
        item.messageId === entry.messageId &&
        item.roleId === entry.roleId &&
        sameStoredEmoji(item.emoji, entry.emoji),
    );
    if (exists) return false;
    state.reactionRoles.push(entry);
    try {
      await writeState();
    } catch (err) {
      state.reactionRoles.pop();
      throw err;
    }
    return true;
  });
}

export function removeReactionRoles(predicate) {
  return enqueue(async () => {
    await ensureLoaded();
    const removed = [];
    const kept = [];
    for (const row of state.reactionRoles) {
      if (predicate(row)) removed.push(row);
      else kept.push(row);
    }
    if (!removed.length) return removed;
    const previous = state.reactionRoles;
    state.reactionRoles = kept;
    try {
      await writeState();
    } catch (err) {
      state.reactionRoles = previous;
      throw err;
    }
    return removed;
  });
}

export async function reactionRoleRows() {
  await ensureLoaded();
  return state.reactionRoles.slice();
}
