import assert from "node:assert/strict";
import test from "node:test";
import { buildReplies, chunkText } from "../src/format.js";
import { renderLatex, simpleMath } from "../src/latex.js";
import { completionText } from "../src/completion.js";

const answer = (content) => completionText(JSON.stringify({ choices: [{ message: { content } }] }));

test("a kódban lévő komment nem lesz félkövér, és nem kér embedet", () => {
  const code = "```python\n# komment\ndef f():\n    return 1\n```";
  assert.equal(buildReplies(code)[0].content, code);
  const mixed = buildReplies(`# Cím\n${code}`)[0].embeds[0].data.description;
  assert.equal(mixed, `**Cím**\n${code}`);
});

test("a hosszú kód darabolva is megtartja a behúzást és a nyelvet", () => {
  const lines = Array.from({ length: 300 }, (_, index) => `    ertek_${index} = ${index}`);
  const parts = chunkText(`\`\`\`python\n${lines.join("\n")}\n\`\`\``, 1900);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.length <= 1900);
    assert.ok(part.startsWith("```python\n") && part.endsWith("```"));
  }
  const back = parts.map((part) => part.replace(/^```python\n/, "").replace(/\n```$/, "")).join("\n");
  assert.equal(back, lines.join("\n"));
});

test("a soron belüli egyszerű képlet a mondatban marad, az összetettből kép lesz", () => {
  assert.equal(simpleMath("x^2+\\alpha"), "x²+α");
  assert.equal(simpleMath("\\frac{1}{2}"), null);
  const simple = buildReplies("Legyen $x^2=4$, akkor $x=2$.");
  assert.equal(simple[0].content, "Legyen x²=4, akkor x=2.");
  assert.equal(simple[0].files, undefined);
  assert.equal(buildReplies("Ez az: $$\\frac{1}{2}$$")[0].files.length, 1);
  assert.equal(buildReplies("Ez 5$ vagy 10$ lesz.")[0].content, "Ez 5$ vagy 10$ lesz.");
});

test("a képlet PNG, a hibás képlet nem dob", () => {
  assert.equal(renderLatex("\\sum_{i=1}^n i", true).subarray(1, 4).toString(), "PNG");
  assert.equal(renderLatex("\\frac{1", true), null);
});

test("a válasz eleje miatt nem veszik el a szöveg", () => {
  assert.equal(answer("Ok, figyelj, ez egyszerű."), "Ok, figyelj, ez egyszerű.");
  assert.equal(answer("First, install Node."), "First, install Node.");
  assert.equal(answer("gondolat</think>Szia"), "Szia");
  assert.equal(answer("Okay, the user is asking about X."), "");
});
