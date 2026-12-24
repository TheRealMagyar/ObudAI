import assert from "node:assert/strict";
import test from "node:test";
import { htmlToText, normalizeWpItem, renderContext } from "../src/amk.js";

test("a hibás HTML-kód nem dob, az entitás egyszer oldódik fel", () => {
  assert.equal(htmlToText("<p>a &amp;lt; b &#8211; c &#99999999999;</p>"), "a &lt; b – c");
});

test("a hír dátummal, linkkel és teljes első mondattal kerül a promptba", () => {
  const doc = normalizeWpItem(
    {
      link: "https://amk.uni-obuda.hu/nyilt-nap/",
      date: "2026-10-01T10:00:00",
      title: { rendered: "Nyílt nap" },
      content: { rendered: "<p>A nyílt nap 2026. október 3. napján lesz. Gyere el.</p>" },
    },
    "hír",
  );
  const context = renderContext([doc], "mikor lesz a nyílt nap?");
  assert.match(context, /2026\.10\.01 Nyílt nap — https:\/\/amk/);
  assert.match(context, /\n {2}A nyílt nap 2026\. október 3\. napján lesz\.\n/);
});
