import assert from "node:assert/strict";
import { completionText } from "../src/completion.js";
import { contentHash } from "../src/db.js";
import {
  adjustPlan,
  classifyTurn,
  createWorkQueue,
  describeRoute,
  isThanks,
  listRouterModels,
  models,
  parseDecision,
  planForTask,
  routeMessages,
  takeHeavySlot,
} from "../src/router.js";

assert.equal(classifyTurn({ prompt: "köszi" }), "thanks");
assert.equal(classifyTurn({ prompt: "köszke" }), "thanks");
assert.equal(classifyTurn({ prompt: "oldd meg ezt", hasFiles: true }), "task");
assert.equal(classifyTurn({ prompt: "mi van a képen?" }), "task");
assert.equal(classifyTurn({ prompt: "menő" }), "chat");
assert.equal(classifyTurn({ prompt: "" }), "history");

const queue = createWorkQueue();
queue.begin();
assert.equal(queue.busy, true);
assert.equal(classifyTurn({ prompt: "menő" }), "chat");
assert.equal(queue.enqueue({ id: "zh" }), true);
assert.equal(queue.enqueue({ id: "masik" }), false);
assert.deepEqual(queue.done(), { id: "zh" });
assert.equal(queue.busy, true);
assert.equal(queue.done(), null);
assert.equal(queue.busy, false);

const json = JSON.stringify({
  choices: [{ message: { content: "<think>titok</think>Helló", reasoning_content: "ne menj ki" } }],
});
const sse = [
  `data: ${JSON.stringify({ choices: [{ delta: { content: "<think>titok</think>Hel" } }] })}`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: "ló", reasoning_content: "ne menj ki" } }] })}`,
  "data: [DONE]",
  "",
].join("\n");
assert.equal(completionText(json), "Helló");
assert.equal(completionText(sse), "Helló");
assert.equal(
  completionText(JSON.stringify({ choices: [{ message: { content: "", reasoning_content: "csak gondolkodás" } }] })),
  "",
);
assert.equal(
  completionText(JSON.stringify({ choices: [{ message: { content: "", reasoning_content: "Gondolat\n```py\nprint(1)\n```" } }] })),
  "```py\nprint(1)\n```",
);
assert.equal(
  completionText(JSON.stringify({ choices: [{ message: { content: "Okay, let's see the image." } }] })),
  "",
);

const bytes = Buffer.from("ZH2 feladat 1 2 3");
assert.equal(contentHash(bytes), contentHash(Buffer.from(bytes)));
assert.notEqual(contentHash(bytes), contentHash(Buffer.from("masik")));

const hello = routeMessages([{ role: "user", content: "Szia, mi a helyzet?" }]);
assert.equal(hello.task, "chat");
assert.equal(hello.lane, "fast");
assert.equal(hello.model, models.flash);
assert.equal(hello.source, "signals");

const python = routeMessages([{ role: "user", content: "Írj egy python függvényt, ami kiírja a hellót." }]);
assert.equal(python.task, "code");
assert.equal(python.model, models.code);
assert.equal(python.fallback, models.codeFast);
assert.deepEqual(python.steps, ["outline", "code"]);
assert.equal(python.lane, "heavy");

const picture = routeMessages([
  {
    role: "user",
    content: [
      { type: "text", text: "mi látszik?" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aaaa" } },
    ],
  },
]);
assert.equal(picture.task, "vision");
assert.equal(picture.model, models.vision);
assert.deepEqual(picture.steps, ["vision"]);

const pictured = routeMessages([
  {
    role: "user",
    content: [
      { type: "text", text: "oldd meg a képen lévő feladatot" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aaaa" } },
    ],
  },
]);
assert.equal(pictured.task, "vision_code");
assert.equal(pictured.lane, "heavy");
assert.equal(pictured.parallel, false);
assert.deepEqual(describeRoute(pictured).steps.map((step) => step.model), [models.vision, models.code]);

const long = routeMessages([{ role: "user", content: "a".repeat(8001) }]);
assert.equal(long.task, "reason");
assert.equal(long.model, models.reason);
assert.equal(long.fallback, models.mid);
assert.equal(routeMessages([{ role: "user", content: "b".repeat(8000) }]).task, "mid");
assert.equal(routeMessages([{ role: "user", content: "c".repeat(2000) }]).model, models.mid);

const pinned = routeMessages([{ role: "user", content: "Írj egy python függvényt." }], { model: "gpt-oss:120b" });
assert.equal(pinned.model, "gpt-oss:120b");
assert.equal(pinned.task, "explicit");
assert.equal(pinned.source, "request");
assert.equal(pinned.draft, "");
assert.equal(routeMessages([{ role: "user", content: "Szia!" }], { model: "obudai" }).model, models.flash);
assert.equal(routeMessages([{ role: "user", content: "Szia!" }], { model: "  " }).task, "chat");

const drafted = routeMessages([{ role: "user", content: "Szia!" }], {
  decision: { task: "chat", reason: "rövid", answer: "Helló" },
});
assert.equal(drafted.task, "chat");
assert.equal(drafted.draft, "Helló");
assert.equal(drafted.model, models.flash);
assert.equal(drafted.source, "inspector");

const forced = routeMessages([{ role: "user", content: "Szia!" }], {
  decision: { task: "reason", reason: "hosszú gondolat" },
});
assert.equal(forced.model, models.reason);
assert.equal(forced.reason, "hosszú gondolat");

const messy = routeMessages([{ role: "user", content: "Szia!" }], { decision: "nem json" });
assert.equal(messy.task, "chat");
assert.equal(messy.source, "signals");
assert.equal(parseDecision("hello"), null);
assert.equal(parseDecision('{"task":"chat","reason":"üdv","answer":"Szia"}').answer, "Szia");
assert.equal(parseDecision('{"task":"code","reason":"py","answer":"ne ezt"}').answer, "");
assert.equal(parseDecision('előszó {"task":"mid","reason":"magyarázat"} utána').task, "mid");
assert.equal(parseDecision('{"task":"nope"}'), null);

const ignoredPhoto = routeMessages(
  [
    {
      role: "user",
      content: [
        { type: "text", text: "szia" },
        { type: "image_url", image_url: { url: "data:image/png;base64,aaaa" } },
      ],
    },
  ],
  { decision: { task: "chat", reason: "üdv", answer: "Szia" } },
);
assert.equal(ignoredPhoto.task, "vision");
assert.equal(ignoredPhoto.draft, "");
assert.equal(ignoredPhoto.model, models.vision);

assert.equal(planForTask("chat").model, models.flash);
assert.equal(planForTask("code").model, models.code);
assert.equal(planForTask("code").fallback, models.codeFast);
assert.equal(planForTask("vision").model, models.vision);
assert.deepEqual(planForTask("vision_code").steps, ["vision", "code"]);
assert.equal(planForTask("reason").model, models.reason);
assert.equal(planForTask("reason").fallback, models.mid);
assert.equal(planForTask("mid").model, models.mid);

const note = routeMessages([
  {
    role: "user",
    content: [
      { type: "text", text: "nézd meg" },
      { type: "file", file: { name: "a.txt", mime: "text/plain", data: Buffer.from("hello").toString("base64") } },
    ],
  },
]);
assert.equal(note.task, "mid");
assert.equal(note.model, models.mid);

const huge = routeMessages([
  {
    role: "user",
    content: [
      { type: "text", text: "foglald össze" },
      { type: "file", name: "jegyzet.txt", mime: "text/plain", data: Buffer.from("d".repeat(9000)).toString("base64") },
    ],
  },
]);
assert.equal(huge.task, "reason");
assert.equal(huge.model, models.reason);

const catalog = listRouterModels();
assert.equal(catalog[0].id, "obudai");
assert.equal(catalog[0].owned_by, "obudai");
const ids = new Set(catalog.map((item) => item.id));
for (const id of [models.flash, models.mid, models.vision, models.codeFast, models.code, models.reason]) {
  assert.equal(ids.has(id), true);
}
assert.equal(catalog.length, ids.size);

for (const text of ["köszi", "köszönöm szépen!", "nagyon köszi 🙏", "thanks", "köszi a segítséget"]) assert.equal(isThanks(text), true, text);
for (const text of ["mi a koszinusz tétel", "köszi, mikor lesz a vizsga", "köszi, és ez?", "írj egy köszöntőt"]) {
  assert.equal(isThanks(text), false, text);
}

const unreadFile = routeMessages(
  [{ role: "user", content: [{ type: "text", text: "foglald össze" }, { type: "file", name: "a.txt", data: "aGVsbG8=" }] }],
  { decision: { task: "chat", answer: "Kitalált válasz" } },
);
assert.equal(unreadFile.task, "mid");
assert.equal(unreadFile.draft, "");

const smallPdf = routeMessages([
  {
    role: "user",
    content: [{ type: "text", text: "miről szól?" }, { type: "file", name: "a.pdf", data: "A".repeat(400_000) }],
  },
]);
assert.equal(smallPdf.task, "mid");
assert.equal(adjustPlan(smallPdf, { files: 1, chars: 9000 }).task, "reason");
assert.equal(adjustPlan(planForTask("reason"), { files: 1, chars: 500 }).task, "mid");
assert.equal(adjustPlan(planForTask("code"), { images: 2 }).task, "vision_code");
assert.equal(adjustPlan(planForTask("mid"), { images: 1 }).task, "vision");
assert.equal(adjustPlan(planForTask("vision_code"), { images: 0 }).task, "code");
assert.equal(adjustPlan(pinned, { images: 1 }), pinned);

const line = createWorkQueue();
assert.equal(takeHeavySlot(line).status, "started");
assert.equal(takeHeavySlot(line).status, "queued");
assert.equal(takeHeavySlot(line).status, "full");
