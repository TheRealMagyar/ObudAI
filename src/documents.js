import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
import JSZip from "jszip";
import sharp from "sharp";
import * as XLSX from "@e965/xlsx";
import { contentHash, getCachedFile, saveCachedFile } from "./db.js";

const PARSE_MS = 120_000;
const STAGE_MS = 240_000;
const MAX_FILES = 4;
const MAX_IMAGES = 6;
const IMAGE_BYTES = 8 * 1024 * 1024;
const CHUNK = 24_000;
const MAX_CHUNKS = 6;

const TEXT_EXT = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "js", "mjs", "cjs",
  "ts", "tsx", "jsx", "py", "java", "c", "h", "cpp", "hpp", "cs", "go", "rs",
  "rb", "php", "html", "htm", "css", "xml", "yml", "yaml", "toml", "ini",
  "cfg", "log", "sql", "sh", "bash", "ps1", "tex", "r", "kt", "swift", "lua",
  "pl", "vue", "svelte",
]);

export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} időkorlátja lejárt.`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function shrinkImage(buffer, mime) {
  try {
    const data = await sharp(buffer, { animated: false, limitInputPixels: 120_000_000 })
      .rotate()
      .resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    return { data, mime: "image/jpeg" };
  } catch (err) {
    console.error("Kép kicsinyítés:", err instanceof Error ? err.message : err);
    return { data: buffer, mime };
  }
}

function extension(name) {
  const base = String(name ?? "").split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot + 1).toLowerCase();
}

function looksLikeText(buffer) {
  const sample = buffer.subarray(0, 4096);
  if (!sample.length || sample.includes(0)) return false;
  let odd = 0;
  for (const byte of sample) {
    if (byte < 9 || (byte > 13 && byte < 32)) odd += 1;
  }
  return odd / sample.length < 0.05;
}

function sniffImage(buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return "image/jpeg";
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

function imageFromName(name, contentType) {
  const type = contentType.toLowerCase().split(";")[0].trim();
  if (type.startsWith("image/")) return type === "image/jpg" ? "image/jpeg" : type;
  const ext = extension(name);
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  return "";
}

async function readPdf(buffer) {
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  let pageNote = "";
  try {
    let text = "";
    try {
      const parsed = await withTimeout(
        parser.getText({ first: 40, pageJoiner: "\n\n" }),
        PARSE_MS,
        "PDF",
      );
      text = (parsed.text || "").replace(/\u0000/g, "").trim();
      if (parsed.total > (parsed.pages?.length ?? 0)) {
        pageNote = "A PDF első 40 oldalát olvastam, a többi oldal kimaradt.";
      }
    } catch (err) {
      console.error("PDF szöveg:", err instanceof Error ? err.message : err);
    }
    if (text.length >= 40) return { text, images: [], note: pageNote };
    try {
      const shot = await withTimeout(
        parser.getScreenshot({ first: 3, imageBuffer: true, scale: 2 }),
        PARSE_MS,
        "PDF-oldal",
      );
      const images = [];
      for (const page of shot.pages ?? []) {
        if (!page.data?.byteLength) continue;
        images.push({
          ...(await shrinkImage(Buffer.from(page.data), "image/png")),
          name: `oldal-${page.pageNumber}.jpg`,
        });
        if (images.length === 3) break;
      }
      if (images.length) return { text, images, note: pageNote };
    } catch (err) {
      console.error("PDF kép:", err instanceof Error ? err.message : err);
    }

    if (text) return { text, images: [], note: pageNote };
    return { text: "", images: [], note: "A PDF-ből nem jött szöveg, és az oldalak képét sem sikerült elkészíteni." };
  } finally {
    await parser.destroy().catch(() => {});
  }
}

async function readDocx(buffer) {
  const parsed = await withTimeout(mammoth.extractRawText({ buffer }), PARSE_MS, "DOCX");
  return (parsed.value || "").trim();
}

function readSheet(buffer) {
  const book = XLSX.read(buffer, { type: "buffer" });
  return book.SheetNames.map((name) => {
    const csv = XLSX.utils.sheet_to_csv(book.Sheets[name] || {}, { blankrows: false }).trim();
    return csv ? `# ${name}\n${csv}` : "";
  }).filter(Boolean).join("\n\n").trim();
}

async function readPptx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const slides = [];
  for (const name of names) {
    const xml = await zip.files[name].async("string");
    const bits = [...xml.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map((match) =>
      match[1]
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, "&"),
    );
    if (bits.length) slides.push(bits.join(" "));
  }
  return slides.map((slide, index) => `Dia ${index + 1}: ${slide}`).join("\n");
}

// A régi magyar szövegfájlok gyakran Windows-1250 kódolásúak.
export function decodeText(buffer) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder("windows-1250").decode(buffer);
  }
  return text.replace(/^\uFEFF/, "").replace(/\u0000/g, "").trim();
}

export async function readBuffer(name, buffer, contentType = "", expectImage = false) {
  const sniffed = sniffImage(buffer);
  if (sniffed) {
    const small = await shrinkImage(buffer, sniffed);
    if (small.data.length > IMAGE_BYTES) {
      return { text: "", images: [], note: `${name}: a kép nagyobb 8 MB-nál, a látó modellnek nem küldtem el.` };
    }
    return { text: "", images: [{ mime: small.mime, data: small.data, name }], note: "" };
  }
  if (expectImage || imageFromName(name, contentType).startsWith("image/")) {
    return { text: "", images: [], note: `${name}: a fájl nem olvasható kép, a többi fájlt igen.` };
  }

  const ext = extension(name);
  const type = contentType.toLowerCase();
  try {
    if (ext === "pdf" || type === "application/pdf") {
      const result = await readPdf(buffer);
      return { text: result.text || "", images: result.images || [], note: result.note || "" };
    }
    if (ext === "docx" || type.includes("wordprocessingml")) {
      const text = await readDocx(buffer);
      return text
        ? { text, images: [], note: "" }
        : { text: "", images: [], note: `${name}: a DOCX-ből nem jött szöveg.` };
    }
    if (ext === "xlsx" || ext === "xls" || type.includes("spreadsheet") || type.includes("ms-excel")) {
      const text = readSheet(buffer);
      return text
        ? { text, images: [], note: "" }
        : { text: "", images: [], note: `${name}: a táblázatból nem jött szöveg.` };
    }
    if (ext === "pptx" || type.includes("presentationml")) {
      const text = await readPptx(buffer);
      return text
        ? { text, images: [], note: "" }
        : { text: "", images: [], note: `${name}: a prezentációból nem jött szöveg.` };
    }
    if (ext === "doc") {
      return { text: "", images: [], note: `${name}: a régi .doc formátumot nem tudom olvasni. Mentsd DOCX-be vagy PDF-be.` };
    }
    if (TEXT_EXT.has(ext) || type.startsWith("text/") || looksLikeText(buffer)) {
      return { text: decodeText(buffer), images: [], note: "" };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(name, message);
    return { text: "", images: [], note: `${name}: ${message}` };
  }

  return { text: "", images: [], note: `${name}: ezt a fájltípust nem tudom olvasni, a többi fájlt igen.` };
}

export async function gatherBuffers(files) {
  const texts = [];
  const images = [];
  const notes = [];
  const selected = files.slice(0, MAX_FILES);
  if (files.length > MAX_FILES) {
    notes.push(`Csak az első ${MAX_FILES} fájlt olvastam, ${files.length - MAX_FILES} kimaradt, hogy a válasz megérkezzen.`);
  }

  const started = Date.now();
  for (const file of selected) {
    const remaining = STAGE_MS - (Date.now() - started);
    if (remaining < 1000) {
      notes.push(`${file.name || "fájl"}: a fájlszakasz ideje lejárt, ezt már nem olvastam.`);
      continue;
    }
    try {
      const { buffer } = file;
      if (!buffer) throw new Error("Nincs fájltartalom.");
      const hash = contentHash(buffer);
      const imageFile = Boolean(file.expectImage) || /\.(png|jpe?g|webp|gif)$/i.test(file.name || "");
      const cached = imageFile ? "" : await getCachedFile(hash).catch(() => "");
      const usable = cached.trim().length >= 40 && !(file.solving && cached.trim().length < 1800);
      if (usable) {
        texts.push({ name: file.name || "dokumentum", text: cached.trim() });
        continue;
      }
      const result = await withTimeout(
        readBuffer(file.name || "fajl", buffer, file.contentType || "", Boolean(file.expectImage)),
        remaining,
        file.name || "fájl",
      );
      if (result.note) notes.push(result.note.startsWith(file.name || "") ? result.note : `${file.name}: ${result.note}`);
      if (result.text?.trim()) {
        const text = result.text.trim();
        texts.push({ name: file.name || "dokumentum", text });
        if (!imageFile) saveCachedFile(hash, file.name, text).catch(() => {});
      }
      for (const image of result.images ?? []) {
        if (images.length >= MAX_IMAGES) {
          notes.push(`${image.name}: a látó modellnek legfeljebb ${MAX_IMAGES} képet küldök, ez kimaradt.`);
          continue;
        }
        images.push(image);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      notes.push(`${file.name || "fájl"}: ${message}`);
    }
  }

  return { texts, images, notes };
}

async function condenseChunk(chunk, index, count, question, chat, limit) {
  const text = await chat(
    [
      {
        role: "system",
        content: [
          `Egy hosszú dokumentum ${index + 1}/${count}. részét kapod. Írd ki belőle, ami a kérdéshez kell, legfeljebb ${limit} karakterben.`,
          "A feladatok szövegét, a neveket, számokat, dátumokat és helyszíneket szó szerint őrizd meg.",
          "Ne válaszold meg a kérdést, és ne oldd meg a feladatokat.",
        ].join("\n"),
      },
      { role: "user", content: `Kérdés: ${question || "Miről szól?"}\n\n${chunk}` },
    ],
    { timeoutMs: 45_000 },
  );
  return text.slice(0, limit * 2);
}

export async function compactDocuments(parts, question, chat, limit = 24_000) {
  const combined = parts
    .filter((part) => part?.text?.trim())
    .map((part) => `Fájl: ${part.name}\n${part.text.trim()}`)
    .join("\n\n");
  if (combined.length <= limit) return { text: combined, note: "" };

  const chunks = [];
  for (let index = 0; index < combined.length && chunks.length < MAX_CHUNKS; index += CHUNK) {
    chunks.push(combined.slice(index, index + CHUNK));
  }
  const share = Math.floor(limit / chunks.length);
  const results = await Promise.allSettled(
    chunks.map((chunk, index) => condenseChunk(chunk, index, chunks.length, question, chat, Math.min(share, 5000))),
  );
  const failed = results.filter((result) => result.status === "rejected").length;
  const text = results
    .map((result, index) => (result.status === "fulfilled" ? result.value : chunks[index].slice(0, share)))
    .join("\n\n");
  const notes = ["A hosszú csatolmányt részenként, a kérdéshez tömörítettem."];
  if (combined.length > CHUNK * MAX_CHUNKS) {
    notes.push(`A dokumentum nagyon hosszú, az első ${CHUNK * MAX_CHUNKS} karakterét néztem meg.`);
  }
  if (failed) notes.push(`${failed} résznél a tömörítés nem készült el, ott csak a rész eleje van meg.`);
  return { text: text.slice(0, limit), note: notes.join(" ") };
}

export function imageParts(images) {
  return images.map((image) => ({
    type: "image_url",
    image_url: { url: `data:${image.mime};base64,${image.data.toString("base64")}` },
  }));
}
