import { loadAmkDocs, saveAmkDocs } from "./db.js";

const ORIGIN = "https://amk.uni-obuda.hu";
const REFRESH_MS = 6 * 60 * 60 * 1000;
const TEXT_CAP = 4000;
const CONTEXT_CAP = 12_000;
const RESOURCES = [
  { path: "posts", kind: "hír" },
  { path: "pages", kind: "oldal" },
  { path: "szemelyek", kind: "személy" },
  { path: "dualis-partnerek", kind: "duális partner" },
  { path: "tribe_events", kind: "esemény" },
];

const STOP = new Set([
  "a", "az", "es", "hogy", "van", "mi", "mit", "egy", "is", "ne", "meg", "de",
  "vagy", "ha", "nem", "ez", "ezt", "ezen", "azt", "ami", "volt", "lesz", "kell",
  "csak", "mar", "the", "and", "for", "with", "from",
]);

let docs = [];
let lastError = null;
let pending = null;
let timer = null;

function codePoint(value) {
  return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : " ";
}

export function htmlToText(html) {
  return String(html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&hellip;/gi, "…")
    .replace(/&ndash;/gi, "–")
    .replace(/&mdash;/gi, "—")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => codePoint(Number(dec)))
    .replace(/&amp;/gi, "&")
    .replace(/\s+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function fold(text) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

function tokens(text) {
  return fold(text)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !STOP.has(token));
}

function sentence(text) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const end = clean.search(/(?<!\d)[.!?](?=\s+\p{Lu}|$)/u);
  const cut = end === -1 ? clean : clean.slice(0, end + 1);
  return cut.length > 220 ? `${cut.slice(0, 217)}...` : cut;
}

export function normalizeWpItem(item, kind) {
  const url = item?.link || "";
  if (!url || url.includes("/en/")) return null;
  const title = htmlToText(item?.title?.rendered || "");
  const text = htmlToText(item?.content?.rendered || item?.excerpt?.rendered || "").slice(0, TEXT_CAP);
  if (!title && !text) return null;
  return { kind, title: title || url, url, date: item?.date || "", text: text || title };
}

async function fetchAll(path) {
  const items = [];
  for (let page = 1; page <= 40; page += 1) {
    const response = await fetch(
      `${ORIGIN}/wp-json/wp/v2/${path}?per_page=100&page=${page}&_fields=id,date,link,title,excerpt,content`,
      {
        headers: { "User-Agent": "ObudAI/1.0" },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (response.status === 400 && page > 1) break;
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    const batch = await response.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

async function refresh() {
  if (pending) return pending;
  pending = (async () => {
    const next = [];
    const errors = [];
    for (const resource of RESOURCES) {
      try {
        const batch = await fetchAll(resource.path);
        for (const item of batch) {
          const doc = normalizeWpItem(item, resource.kind);
          if (doc) next.push(doc);
        }
      } catch (err) {
        errors.push(err);
        // Ami most nem jött le, abból a korábbi példány marad.
        next.push(...docs.filter((doc) => doc.kind === resource.kind));
        console.error(`AMK ${resource.path}:`, err instanceof Error ? err.message : err);
      }
    }
    if (errors.length === RESOURCES.length) {
      lastError = errors[0];
    } else if (next.length) {
      docs = next;
      lastError = errors[0] ?? null;
      console.log(`AMK index: ${docs.length} oldal`);
      saveAmkDocs(next).catch((err) => console.error("AMK mentés:", err instanceof Error ? err.message : err));
    }
  })().finally(() => {
    pending = null;
  });
  return pending;
}

export function startAmk() {
  (async () => {
    try {
      const cached = await loadAmkDocs();
      if (cached.length) {
        docs = cached;
        lastError = null;
        console.log(`AMK cache: ${docs.length} oldal`);
      }
    } catch (err) {
      console.error("AMK cache:", err instanceof Error ? err.message : err);
    }
    await refresh();
  })().catch((err) => console.error("AMK index:", err instanceof Error ? err.message : err));
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    refresh().catch((err) => console.error("AMK index:", err instanceof Error ? err.message : err));
  }, REFRESH_MS);
  timer.unref?.();
}

export function renderContext(source, question) {
  if (!source.length) return "";
  const news = source
    .filter((doc) => doc.kind === "hír")
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 6);
  const query = tokens(question || "");
  const ranked = query.length
    ? source
        .map((doc) => {
          const titleTokens = new Set(tokens(doc.title));
          const bodyTokens = new Set(tokens(doc.text));
          const score = query.reduce((sum, token) => {
            if (titleTokens.has(token)) return sum + 5;
            if (bodyTokens.has(token)) return sum + 1;
            return sum;
          }, 0);
          return { doc, score };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || b.doc.date.localeCompare(a.doc.date))
        .slice(0, 5)
    : [];

  const lines = ["AMK források (https://amk.uni-obuda.hu/):", "", "Friss hírek:"];
  if (!news.length) lines.push("- Nincs friss hír az indexben.");
  for (const doc of news) {
    const when = doc.date.slice(0, 10).replaceAll("-", ".");
    lines.push(`- ${when} ${doc.title} — ${doc.url}`);
    const lead = sentence(doc.text);
    if (lead) lines.push(`  ${lead}`);
  }
  if (ranked.length) {
    lines.push("", "Illeszkedő oldalak:");
    for (const { doc } of ranked) {
      lines.push(`[${doc.kind}] ${doc.title} — ${doc.url}`);
      lines.push(doc.text.slice(0, 1500));
      lines.push("");
    }
  }
  const block = lines.join("\n").trim();
  return block.length > CONTEXT_CAP ? `${block.slice(0, CONTEXT_CAP)}\n…` : block;
}

export function contextFor(question) {
  if (!docs.length && lastError) return "A kari oldal (amk.uni-obuda.hu) most nem elérhető.";
  return renderContext(docs, question);
}

export async function waitForContext(question) {
  if (docs.length || lastError || !pending) return contextFor(question);
  await Promise.race([
    pending.catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
  return contextFor(question);
}

export async function latestHeadlines(limit = 8) {
  if (!docs.length && pending) {
    await Promise.race([
      pending.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 20_000)),
    ]);
  }
  const items = docs
    .filter((doc) => doc.kind === "hír")
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, limit);
  return { items, unavailable: !items.length && Boolean(lastError) };
}
