import { createHash } from "node:crypto";
import mysql from "mysql2/promise";

let pool = null;

function configured() {
  return Boolean(process.env.MYSQL_HOST && process.env.MYSQL_USER && process.env.MYSQL_DATABASE);
}

export function urlHash(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function contentHash(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function hashSecret(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

const RETRY_MS = 60_000;

export async function initDb() {
  if (!configured()) {
    console.log("MySQL nincs beállítva, a bot memória nélkül fut.");
    return false;
  }
  try {
    pool = await connect();
    console.log("MySQL kész.");
    return true;
  } catch (err) {
    console.error("MySQL:", err instanceof Error ? err.message || err.code : err, "Egy perc múlva újrapróbálom.");
    setTimeout(initDb, RETRY_MS).unref();
    return false;
  }
}

async function connect() {
  const next = mysql.createPool({
    host: process.env.MYSQL_HOST,
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD || "",
    database: process.env.MYSQL_DATABASE,
    waitForConnections: true,
    connectionLimit: 4,
    connectTimeout: 10_000,
    charset: "utf8mb4",
  });
  try {
    await next.query(`CREATE TABLE IF NOT EXISTS amk_pages (
      url_hash CHAR(64) PRIMARY KEY,
      url VARCHAR(1024) NOT NULL,
      kind VARCHAR(32) NOT NULL,
      title VARCHAR(512) NOT NULL,
      published VARCHAR(40) NOT NULL,
      body MEDIUMTEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await next.query(`CREATE TABLE IF NOT EXISTS file_cache (
      url_hash CHAR(64) PRIMARY KEY,
      file_name VARCHAR(255) NOT NULL,
      summary MEDIUMTEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await next.query(`CREATE TABLE IF NOT EXISTS channel_memory (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      channel_id VARCHAR(32) NOT NULL,
      author VARCHAR(80) NOT NULL,
      body TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY channel_recent (channel_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await next.query(`CREATE TABLE IF NOT EXISTS api_keys (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      key_hash CHAR(64) NOT NULL,
      label VARCHAR(80) NOT NULL DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_api_key_hash (key_hash)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } catch (err) {
    await next.end().catch(() => {});
    throw err;
  }
  return next;
}

function db() {
  return pool;
}

export function databaseReady() {
  return Boolean(pool);
}

export async function loadAmkDocs() {
  if (!db()) return [];
  const [rows] = await db().query("SELECT url, kind, title, published, body FROM amk_pages");
  return rows.map((row) => ({
    url: row.url,
    kind: row.kind,
    title: row.title,
    date: row.published || "",
    text: row.body || "",
  }));
}

export async function saveAmkDocs(docs) {
  if (!db() || !docs.length) return;
  const chunkSize = 80;
  for (let index = 0; index < docs.length; index += chunkSize) {
    const slice = docs.slice(index, index + chunkSize);
    const values = slice.map((doc) => [
      urlHash(doc.url),
      doc.url.slice(0, 1024),
      doc.kind.slice(0, 32),
      doc.title.slice(0, 512),
      (doc.date || "").slice(0, 40),
      doc.text || "",
    ]);
    await db().query(
      `INSERT INTO amk_pages (url_hash, url, kind, title, published, body) VALUES ?
       ON DUPLICATE KEY UPDATE kind=VALUES(kind), title=VALUES(title), published=VALUES(published), body=VALUES(body)`,
      [values],
    );
  }
}

export async function getCachedFile(hash) {
  if (!db() || !hash) return "";
  const [rows] = await db().query("SELECT summary FROM file_cache WHERE url_hash = ? LIMIT 1", [hash]);
  return rows[0]?.summary || "";
}

export async function saveCachedFile(hash, fileName, text) {
  const body = text?.trim();
  if (!db() || !hash || !body) return;
  await db().query(
    `INSERT INTO file_cache (url_hash, file_name, summary) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE file_name=VALUES(file_name), summary=VALUES(summary)`,
    [hash, (fileName || "fajl").slice(0, 255), body.slice(0, 500_000)],
  );
}

export async function rememberTurn(channelId, author, body) {
  const text = body?.trim();
  if (!db() || !channelId || !text) return;
  await db().query("INSERT INTO channel_memory (channel_id, author, body) VALUES (?, ?, ?)", [
    String(channelId).slice(0, 32),
    (author || "ismeretlen").slice(0, 80),
    text.slice(0, 4000),
  ]);
}

export async function saveApiKey(secret, label = "") {
  if (!db()) {
    const err = new Error("A MySQL nincs beállítva, kulcsot nem tudok tárolni.");
    err.statusCode = 503;
    err.type = "server_error";
    err.code = "keys_unavailable";
    throw err;
  }
  const [result] = await db().query("INSERT INTO api_keys (key_hash, label) VALUES (?, ?)", [
    hashSecret(secret),
    String(label || "").slice(0, 80),
  ]);
  return Number(result.insertId);
}

export async function findApiKey(secret) {
  if (!db() || !secret) return null;
  const [rows] = await db().query("SELECT id, label FROM api_keys WHERE key_hash = ? LIMIT 1", [hashSecret(secret)]);
  if (!rows[0]) return null;
  return { id: Number(rows[0].id), label: rows[0].label || "" };
}

export async function recallMessages(channelId, question, limit = 6) {
  if (!db() || !channelId) return [];
  const words = String(question || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 3)
    .slice(0, 4);
  if (!words.length) {
    const [recent] = await db().query(
      "SELECT author, body FROM channel_memory WHERE channel_id = ? ORDER BY id DESC LIMIT ?",
      [String(channelId), limit],
    );
    return recent.reverse();
  }
  const where = words.map(() => "body LIKE ?").join(" OR ");
  const params = words.map((word) => `%${word.replace(/[%_]/g, "")}%`);
  const [rows] = await db().query(
    `SELECT author, body FROM channel_memory WHERE channel_id = ? AND (${where}) ORDER BY id DESC LIMIT ?`,
    [String(channelId), ...params, limit],
  );
  return rows.reverse();
}
