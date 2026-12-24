const MAX_FILES = 4;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
// Az API 40 MB-os kérést fogad, a base64 pedig harmadával megnöveli a fájlt.
const MAX_TOTAL_BYTES = 28 * 1024 * 1024;

export function isOwnFormula(name) {
  return /^formula-\d+\.png$/.test(name || "");
}

export function sourcesFrom(messages) {
  const sources = [];
  const seen = new Set();
  const add = (source) => {
    if (!source.url || seen.has(source.url)) return;
    seen.add(source.url);
    sources.push(source);
  };
  for (const message of messages) {
    for (const attachment of message.attachments?.values?.() ?? []) {
      if (isOwnFormula(attachment.name)) continue;
      add({
        url: attachment.url,
        name: attachment.name || "fajl",
        mime: attachment.contentType || "",
        size: attachment.size || 0,
      });
    }
    for (const embed of message.embeds ?? []) {
      // A beágyazott kép eredeti címét bárki megadhatja. Csak a Discord proxyjáról töltünk le.
      const image = embed.image ?? embed.thumbnail;
      add({ url: image?.proxyURL, name: embed.title || "beagyazott-kep", mime: "image/jpeg", size: 0 });
    }
  }
  return sources;
}

export async function fetchFiles(sources) {
  const files = [];
  const notes = [];
  let total = 0;
  for (const source of sources) {
    if (files.length >= MAX_FILES) {
      notes.push(`${source.name}: egyszerre legfeljebb ${MAX_FILES} fájlt nézek meg, ez kimaradt.`);
      continue;
    }
    if (source.size > MAX_FILE_BYTES) {
      notes.push(`${source.name}: nagyobb 25 MB-nál, kimaradt.`);
      continue;
    }
    if (total + (source.size || 0) > MAX_TOTAL_BYTES) {
      notes.push(`${source.name}: a fájlok együtt túl nagyok, ez kimaradt.`);
      continue;
    }
    try {
      const response = await fetch(source.url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) {
        notes.push(`${source.name}: üres fájl.`);
        continue;
      }
      if (buffer.length > MAX_FILE_BYTES || total + buffer.length > MAX_TOTAL_BYTES) {
        notes.push(`${source.name}: túl nagy, kimaradt.`);
        continue;
      }
      total += buffer.length;
      files.push({ name: source.name, mime: source.mime, base64: buffer.toString("base64") });
    } catch (err) {
      console.error(`Letöltés (${source.name}):`, err instanceof Error ? err.message : err);
      notes.push(`${source.name}: nem sikerült letölteni.`);
    }
  }
  return { files, notes };
}
