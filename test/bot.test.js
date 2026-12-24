import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { commandsCommand, helpCommand, helpEmbed } from "../bot/commands/help.js";
import { elemezdCommand } from "../bot/commands/elemezd.js";
import { embedCommand, parseColor } from "../bot/commands/embed.js";
import { hirekCommand } from "../bot/commands/hirek.js";
import { monddCommand } from "../bot/commands/mondd.js";
import { reactionRoleCommand } from "../bot/commands/reactionrole.js";
import { sameEmoji } from "../bot/discord-state.js";
import { chatMessages } from "../bot/api.js";
import { sourcesFrom } from "../bot/files.js";
import { collectTurn } from "../bot/mention.js";

const commands = [helpCommand, commandsCommand, elemezdCommand, hirekCommand, reactionRoleCommand, embedCommand, monddCommand];
const BOT = "900000000000000001";
let nextId = 1;

function message(content, { bot = false, files = [], embeds = [], author = "Anna" } = {}) {
  return {
    id: String(nextId++),
    content,
    author: { id: bot ? BOT : "5", bot, username: author },
    attachments: new Map(files.map((name) => [name, { name, url: `https://cdn/${name}`, size: 10 }])),
    embeds,
  };
}

test("a Discord elfogadja a parancsokat: a kötelező opciók elöl vannak", () => {
  const check = (options = [], where) => {
    let optional = false;
    for (const option of options) {
      if (option.options) check(option.options, `${where} ${option.name}`);
      if (option.required) assert.equal(optional, false, `${where}: ${option.name} egy opcionális után áll`);
      else optional = true;
    }
  };
  for (const command of commands) {
    const json = command.data.toJSON();
    check(json.options, json.name);
  }
});

test("a súgó minden parancsot felsorol, és az index mindet betölti", async () => {
  const help = JSON.stringify(helpEmbed().toJSON());
  const index = await readFile(new URL("../bot/index.js", import.meta.url), "utf8");
  for (const command of commands) assert.ok(help.includes(`/${command.data.name}`), command.data.name);
  for (const [, file] of index.matchAll(/from "\.\/(.+?)"/g)) await readFile(new URL(`../bot/${file}`, import.meta.url));
});

test("a megválaszolt üzenet és a fájlja mindig bekerül", () => {
  const replied = message("A határidő péntek.", { files: ["terv.pdf"] });
  const turn = collectTurn({ message: message(`<@${BOT}> ez igaz?`), replied, botId: BOT });
  assert.equal(turn.instruction, "ez igaz?");
  assert.match(turn.context, /A határidő péntek/);
  assert.deepEqual(sourcesFrom(turn.fileMessages).map((item) => item.name), ["terv.pdf"]);
});

test("a beillesztett kód behúzása megmarad", () => {
  const turn = collectTurn({ message: message(`<@${BOT}> javítsd:\ndef f():\n    return 1`), botId: BOT });
  assert.equal(turn.instruction, "javítsd:\ndef f():\n    return 1");
});

test("a kért fájlt név szerint keresi, a bot képletképét nem veszi fájlnak", () => {
  const history = [
    message("tessék", { bot: true, files: ["formula-1.png"] }),
    message("", { files: ["masik.pdf"] }),
    message("", { files: ["zh2.pdf"] }),
  ];
  const pick = (text) =>
    sourcesFrom(collectTurn({ message: message(text), newestFirst: history, botId: BOT }).fileMessages).map((item) => item.name);
  assert.deepEqual(pick(`<@${BOT}> oldd meg a zh2 pdf-et`), ["zh2.pdf"]);
  assert.deepEqual(pick(`<@${BOT}> mi van a fenti fájlban`), ["masik.pdf"]);
  assert.deepEqual(pick(`<@${BOT}>`), ["masik.pdf"]);
  assert.deepEqual(pick(`<@${BOT}> szia`), []);
});

test("a bot embedben küldött válasza olvasható előzmény, a státuszsora nem kerül be", () => {
  const history = [
    message("Megvan. Nekiállok.", { bot: true }),
    message("", { bot: true, embeds: [{ description: "A fa egy gráf." }] }),
    message("Megvan, köszi!"),
  ];
  const { context } = collectTurn({ message: message(`<@${BOT}> és a kör?`), newestFirst: history, botId: BOT });
  assert.match(context, /A fa egy gráf/);
  assert.match(context, /Megvan, köszi!/);
  assert.doesNotMatch(context, /Nekiállok/);
});

test("beágyazott képet csak a Discord proxyjáról tölt le", () => {
  const evil = message("", { embeds: [{ image: { url: "http://127.0.0.1/titok" } }] });
  assert.deepEqual(sourcesFrom([evil]), []);
});

test("fájl nélkül nem beszél csatolmányról", () => {
  assert.doesNotMatch(JSON.stringify(chatMessages({ context: "Anna: szia" })), /csatolmány/);
});

test("emoji és szín", () => {
  assert.equal(sameEmoji("❤️", { name: "❤", id: null }), true);
  assert.equal(parseColor("#fff"), 0xffffff);
  assert.equal(parseColor("piros"), null);
});
