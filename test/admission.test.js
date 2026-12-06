import assert from "node:assert/strict";
import { createWorkQueue, planIncoming, takeHeavySlot } from "../src/router.js";

const thanks = planIncoming({ prompt: "köszi" });
assert.equal(thanks.lane, "fast");
assert.equal(thanks.kind, "thanks");

const ping = planIncoming({ prompt: "menő" });
assert.equal(ping.lane, "fast");
assert.equal(ping.kind, "chat");

const homework = planIncoming({ prompt: "oldd meg ezt", hasFiles: true, documentChars: 3000 });
assert.equal(homework.lane, "heavy");
assert.equal(homework.kind, "task");

const photo = planIncoming({ prompt: "mi van a képen?", hasImages: true });
assert.equal(photo.lane, "heavy");

const queue = createWorkQueue();
assert.equal(takeHeavySlot(queue).status, "started");
assert.equal(queue.busy, true);
assert.equal(planIncoming({ prompt: "menő" }).lane, "fast");
assert.equal(takeHeavySlot(queue).status, "queued");
assert.equal(takeHeavySlot(queue).status, "full");
assert.equal(queue.busy, true);
const next = queue.done();
assert.ok(next);
assert.equal(queue.busy, true);
assert.equal(queue.done(), null);
assert.equal(queue.busy, false);

console.log("státusz tesztek rendben");
