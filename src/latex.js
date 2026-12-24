import { Resvg } from "@resvg/resvg-js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";
import { mathjax } from "mathjax-full/js/mathjax.js";
import { SVG } from "mathjax-full/js/output/svg.js";

const INK = "#111827";
const PAPER = "#f4f6f8";
const PADDING = 18;
const MAX_WIDTH = 2400;
const EX = 0.442;

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
const document = mathjax.document("", {
  // A require és a html külső tartalmat húzhatna be, a newcommand átírná a következő képletek parancsait, a noerrors elrejtené a hibát.
  InputJax: new TeX({
    packages: AllPackages.filter((name) => !["require", "autoload", "html", "newcommand", "configmacros", "noerrors", "noundefined"].includes(name)),
    formatError: (_, err) => {
      throw err;
    },
  }),
  OutputJax: new SVG({ fontCache: "none" }),
});

// Magyar szövegnél a rendszer betűi kellenek, a képlet többi része vektoros.
const needsSystemFont = (svg) => /<text\b/.test(svg);

export function renderLatex(tex, displayMode) {
  const source = tex?.trim();
  if (!source || source.length > 2000) return null;
  try {
    const size = displayMode ? 44 : 34;
    const node = document.convert(source, { display: displayMode, em: size, ex: size * EX, containerWidth: 80 * size });
    const inner = adaptor.innerHTML(node);
    const open = /^<svg\b[^>]*>/.exec(inner)?.[0] ?? "";
    const viewBox = /viewBox="([^"]+)"/.exec(open)?.[1];
    if (!viewBox) throw new Error("A képletből nem lett SVG.");
    const [, , unitsWide, unitsHigh] = viewBox.split(" ").map(Number);
    const width = Math.max(8, (unitsWide / 1000) * size);
    const height = Math.max(8, (unitsHigh / 1000) * size);
    const formula = inner
      .replace(open, `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" x="${PADDING}" y="${PADDING}" width="${width}" height="${height}" viewBox="${viewBox}">`)
      .replaceAll("currentColor", INK);
    const outerWidth = Math.ceil(width + PADDING * 2);
    const outerHeight = Math.ceil(height + PADDING * 2);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${outerWidth}" height="${outerHeight}"><rect width="100%" height="100%" rx="12" fill="${PAPER}"/>${formula}</svg>`;
    const zoom = Math.min(2, MAX_WIDTH / outerWidth);
    const png = new Resvg(svg, {
      font: { loadSystemFonts: needsSystemFont(svg), serifFamily: "Times New Roman" },
      fitTo: { mode: "zoom", value: zoom },
    })
      .render()
      .asPng();
    return Buffer.from(png);
  } catch (err) {
    console.error("LaTeX render hiba:", err?.message || err);
    return null;
  }
}

const SYMBOLS = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", eta: "η", theta: "θ", lambda: "λ",
  mu: "μ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", varphi: "φ", omega: "ω",
  Delta: "Δ", Sigma: "Σ", Omega: "Ω", Phi: "Φ",
  cdot: "·", times: "×", pm: "±", le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈",
  infty: "∞", to: "→", rightarrow: "→", Rightarrow: "⇒", in: "∈", degree: "°", ldots: "…", dots: "…",
};
const SUPER = { 0: "⁰", 1: "¹", 2: "²", 3: "³", 4: "⁴", 5: "⁵", 6: "⁶", 7: "⁷", 8: "⁸", 9: "⁹", n: "ⁿ", "-": "⁻", "+": "⁺" };
const SUB = { 0: "₀", 1: "₁", 2: "₂", 3: "₃", 4: "₄", 5: "₅", 6: "₆", 7: "₇", 8: "₈", 9: "₉" };

function script(map) {
  return (whole, braced, single) => {
    const chars = [...(braced ?? single)];
    return chars.every((char) => map[char]) ? chars.map((char) => map[char]).join("") : whole;
  };
}

// A soron belüli egyszerű képlet szövegként megy, így a mondat egyben marad. Ami ennél összetettebb, abból kép lesz.
export function simpleMath(tex) {
  const text = tex
    .replace(/\\([A-Za-z]+)\s?/g, (whole, name) => (Object.hasOwn(SYMBOLS, name) ? SYMBOLS[name] : whole))
    .replace(/\^(?:\{([^{}]+)\}|([^\s{}\\]))/g, script(SUPER))
    .replace(/_(?:\{([^{}]+)\}|([^\s{}\\]))/g, script(SUB))
    .replace(/\\[,;: ]/g, " ")
    .trim();
  if (!text || /[\\^_{}`]/.test(text)) return null;
  return text.replace(/\*/g, "\\*");
}
