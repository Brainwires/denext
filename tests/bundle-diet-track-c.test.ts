// Bundle Diet Track C unit & bundle-tree-shaking tests:
// - Compact leaf `src/jsx/attr-security.ts` (and `render-to-string.ts` re-exports)
// - `UNITLESS_STYLE` 27 vendor-prefixed property deduplication
// - Lazy `src/client/svg-runtime.ts` & `src/client/fiber/events-enter-leave.ts`
// - Production `--define __DENEXT_DEV__=false` DCE & chunk-isolation verification

import { assert, assertEquals } from "@std/assert";
import {
  isOnAttr,
  isValidAttrName,
  refusesUrlAttr,
  sanitizeUrlAttr,
} from "../src/jsx/attr-security.ts";
import {
  isValidAttrName as reExportedIsValidAttrName,
  refusesUrlAttr as reExportedRefusesUrlAttr,
  sanitizeUrlAttr as reExportedSanitizeUrlAttr,
} from "../src/jsx/render-to-string.ts";
import { cssPropertyValue, isUnitlessStyle, serializeStyle } from "../src/jsx/dom-attributes.ts";
import {
  applyProps,
  domAttrName,
  hasSvgRuntime,
  loadSvgRuntime,
  setSvgRuntime,
} from "../src/client/dom-props.ts";
import { loadEnterLeave, setEnterLeaveDispatcher } from "../src/client/fiber/events.ts";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { type FakeElement, makeDom } from "./helpers/dom.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

Deno.test("attr-security: leaf exports match render-to-string re-exports and cover all URL/data rules", () => {
  assertEquals(isValidAttrName, reExportedIsValidAttrName);
  assertEquals(refusesUrlAttr, reExportedRefusesUrlAttr);
  assertEquals(sanitizeUrlAttr, reExportedSanitizeUrlAttr);

  assertEquals(isOnAttr("onClick"), true);
  assertEquals(isOnAttr("ONMOUSEOVER"), true);
  assertEquals(isOnAttr("once"), true);
  assertEquals(isOnAttr("data-on"), false);
  assertEquals(isOnAttr("o"), false);

  // All 10 URL attributes (both lowercase and mixed/UPPERCASE)
  for (
    const attr of [
      "href",
      "HREF",
      "src",
      "SRC",
      "action",
      "Action",
      "formaction",
      "formAction",
      "poster",
      "xlink:href",
      "XLINK:HREF",
      "cite",
      "background",
      "ping",
      "data",
      "DATA",
    ]
  ) {
    assertEquals(refusesUrlAttr("a", attr, "javascript:alert(1)"), true, attr);
    assertEquals(refusesUrlAttr("a", attr, "  \tJaVa\nScRiPt:1"), true, attr);
    assertEquals(refusesUrlAttr("a", attr, "vbscript:1"), true, attr);
    assertEquals(refusesUrlAttr("a", attr, "livescript:1"), true, attr);
    assertEquals(refusesUrlAttr("a", attr, "mocha:1"), true, attr);
    assertEquals(refusesUrlAttr("a", attr, "https://example.com"), false, attr);
    assertEquals(refusesUrlAttr("a", attr, "/relative:path"), false, attr);
    assertEquals(refusesUrlAttr("a", attr, "#hash:part"), false, attr);
    assertEquals(refusesUrlAttr("a", attr, "?q=javascript:1"), false, attr);
    assertEquals(refusesUrlAttr("a", attr, ""), false, attr);
  }

  // `data:` refused on navigation targets & scripty tags' src/data (including uppercase attrs)
  for (const navAttr of ["href", "HREF", "xlink:href", "action", "formAction", "cite", "ping"]) {
    assertEquals(refusesUrlAttr("a", navAttr, "data:text/html,hi"), true, navAttr);
  }
  for (const tag of ["script", "iframe", "frame", "embed", "object"]) {
    assertEquals(refusesUrlAttr(tag, "src", "data:text/html,hi"), true, `${tag} src`);
    assertEquals(refusesUrlAttr(tag, "SRC", "data:text/html,hi"), true, `${tag} SRC`);
    assertEquals(refusesUrlAttr(tag, "data", "data:text/html,hi"), true, `${tag} data`);
    assertEquals(refusesUrlAttr(tag, "DATA", "data:text/html,hi"), true, `${tag} DATA`);
    assertEquals(refusesUrlAttr(tag, "poster", "data:image/png;base64,AA"), false, `${tag} poster`);
  }
  // Safe `data:` on media/non-scripty tags
  assertEquals(refusesUrlAttr("img", "src", "data:image/png;base64," + "A".repeat(100_000)), false);
  assertEquals(refusesUrlAttr("video", "poster", "data:image/jpeg;base64,AA"), false);
  assertEquals(refusesUrlAttr("div", "data", "data:text/plain,ok"), false);
  assertEquals(refusesUrlAttr("div", "data-href", "javascript:1"), false);
});

Deno.test("UNITLESS_STYLE: all 27 vendor-prefixed properties stay unitless; non-unitless get px", () => {
  const vendorUnitless = [
    "MozAnimationIterationCount",
    "MozBoxFlex",
    "MozBoxFlexGroup",
    "MozLineClamp",
    "msAnimationIterationCount",
    "msFlex",
    "msZoom",
    "msFlexGrow",
    "msFlexNegative",
    "msFlexOrder",
    "msFlexPositive",
    "msFlexShrink",
    "msGridColumn",
    "msGridColumnSpan",
    "msGridRow",
    "msGridRowSpan",
    "WebkitAnimationIterationCount",
    "WebkitBoxFlex",
    "WebKitBoxFlexGroup",
    "WebkitBoxOrdinalGroup",
    "WebkitColumnCount",
    "WebkitColumns",
    "WebkitFlex",
    "WebkitFlexGrow",
    "WebkitFlexPositive",
    "WebkitFlexShrink",
    "WebkitLineClamp",
  ];
  for (const prop of vendorUnitless) {
    assertEquals(isUnitlessStyle(prop), true, prop);
    assertEquals(cssPropertyValue(prop, 3), "3", prop);
  }
  for (
    const nonUnitless of [
      "width",
      "marginTop",
      "WebkitTransform",
      "MozBorderRadius",
      "msMarginTop",
      "WebkitPaddingStart",
      "Mozflex", // lowercase after prefix — not a valid camelCase vendor prop
    ]
  ) {
    assertEquals(isUnitlessStyle(nonUnitless), false, nonUnitless);
    assertEquals(cssPropertyValue(nonUnitless, 3), "3px", nonUnitless);
  }
  assertEquals(
    serializeStyle({ WebkitLineClamp: 3, MozBoxFlex: 2, msFlexGrow: 1, marginTop: 8 }),
    "-webkit-line-clamp:3;-moz-box-flex:2;-ms-flex-grow:1;margin-top:8px",
  );
});

Deno.test("svg-runtime: dynamic loadSvgRuntime handles SVG camelCase and NS attributes", async () => {
  setSvgRuntime(null);
  assertEquals(hasSvgRuntime(), false);
  await loadSvgRuntime();
  assertEquals(hasSvgRuntime(), true);

  const { doc } = makeDom();
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg") as Any;
  const nsWrites: Array<[string, string, string]> = [];
  const nsRemovals: Array<[string, string]> = [];
  svg.setAttributeNS = (ns: string, attr: string, val: string) => {
    nsWrites.push([ns, attr, val]);
    svg.setAttribute(attr, val);
  };
  svg.removeAttributeNS = (ns: string, local: string) => {
    nsRemovals.push([ns, local]);
    svg.removeAttribute(local);
  };

  assertEquals(domAttrName(svg, "strokeWidth"), "stroke-width");
  assertEquals(domAttrName(svg, "viewBox"), "viewBox");
  assertEquals(domAttrName(svg, "preserveAspectRatio"), "preserveAspectRatio");
  assertEquals(domAttrName(svg, "xlinkHref"), "xlink:href");
  assertEquals(domAttrName(svg, "xmlLang"), "xml:lang");
  assertEquals(domAttrName(svg, "xmlnsXlink"), "xmlns:xlink");
  assertEquals(domAttrName(svg, "dataFoo"), "dataFoo");
  assertEquals(domAttrName(svg, "ariaLabel"), "ariaLabel");

  const noop = () => {};
  applyProps(svg, {}, {}, { strokeWidth: 2, viewBox: "0 0 24 24", xlinkHref: "#icon" }, noop);
  assertEquals(svg.getAttribute("stroke-width"), "2");
  assertEquals(svg.getAttribute("viewBox"), "0 0 24 24");
  assertEquals(nsWrites, [["http://www.w3.org/1999/xlink", "xlink:href", "#icon"]]);

  applyProps(svg, {}, { xlinkHref: "#icon" }, {}, noop);
  assertEquals(nsRemovals, [["http://www.w3.org/1999/xlink", "href"]]);
});

Deno.test("events-enter-leave: dynamic loadEnterLeave dispatches mouse/pointer enter & leave", async () => {
  setEnterLeaveDispatcher(null);
  await loadEnterLeave();

  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const seen: string[] = [];
  createRoot(container as Any).render(
    h(
      "div",
      {
        onMouseEnter: (e: Any) => seen.push(`enter:${e.type}:${e.bubbles}`),
        onMouseLeave: (e: Any) => seen.push(`leave:${e.type}:${e.bubbles}`),
      },
      h("span", null, "hi"),
    ),
  );
  flushSync();

  const span = (container.childNodes[0] as FakeElement).childNodes[0] as FakeElement;
  span.dispatch("mouseover", { relatedTarget: null });
  span.dispatch("mouseout", { relatedTarget: null });
  assertEquals(seen, ["enter:mouseenter:false", "leave:mouseleave:false"]);
});

Deno.test("production bundle (--define __DENEXT_DEV__=false): tree-shakes dev code and splits lazy chunks cleanly", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_track_c_" });
  try {
    // Part 1: jsx-runtime + attr-security + dom-attributes stay pure leaf modules (zero SSR/dev leakage)
    const leafEntry = `${dir}/leaf.ts`;
    const leafOut = `${dir}/leaf-out`;
    const attrSecUrl = new URL("../src/jsx/attr-security.ts", import.meta.url).href;
    const domAttrsUrl = new URL("../src/jsx/dom-attributes.ts", import.meta.url).href;
    const jsxUrl = new URL("../src/jsx/jsx-runtime.ts", import.meta.url).href;
    await Deno.writeTextFile(
      leafEntry,
      `import { isValidAttrName, refusesUrlAttr } from ${JSON.stringify(attrSecUrl)};\n` +
        `import { cssPropertyValue } from ${JSON.stringify(domAttrsUrl)};\n` +
        `import { jsx } from ${JSON.stringify(jsxUrl)};\n` +
        `export { cssPropertyValue, isValidAttrName, jsx, refusesUrlAttr };\n`,
    );
    const leafProc = await new Deno.Command(Deno.execPath(), {
      args: [
        "bundle",
        "--platform=browser",
        "--minify",
        "--code-splitting",
        "--outdir",
        leafOut,
        "--define",
        "__DENEXT_DEV__=false",
        leafEntry,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(leafProc.code, 0, new TextDecoder().decode(leafProc.stderr));
    const leafJs = await Deno.readTextFile(`${leafOut}/leaf.js`);
    assert(!leafJs.includes("denext.jsxDev"), "JSX_DEV pure-eliminated");
    assert(!leafJs.includes("denext.serverOwners"), "SERVER_OWNERS pure-eliminated");
    assert(!leafJs.includes("denext.renderScope"), "render-scope not pulled into leaf");
    assert(!leafJs.includes("WebkitAnimationIterationCount"), "vendor style entries deduped");
    assert(!leafJs.includes("MozAnimationIterationCount"), "Moz style entries deduped");

    // Part 2: full reconciler bundle with --define __DENEXT_DEV__=false
    const entry = `${dir}/entry.ts`;
    const outDir = `${dir}/out`;
    const reconcilerUrl = new URL("../src/client/reconciler.ts", import.meta.url).href;
    await Deno.writeTextFile(
      entry,
      `import { createRoot, flushSync, setDocument } from ${JSON.stringify(reconcilerUrl)};\n` +
        `import { jsx } from ${JSON.stringify(jsxUrl)};\n` +
        `export { createRoot, flushSync, jsx, setDocument };\n`,
    );
    const proc = await new Deno.Command(Deno.execPath(), {
      args: [
        "bundle",
        "--platform=browser",
        "--minify",
        "--code-splitting",
        "--outdir",
        outDir,
        "--define",
        "__DENEXT_DEV__=false",
        "--define",
        "__DENEXT_CLASS_COMPONENTS__=false",
        "--define",
        "__DENEXT_FORM_ACTIONS__=false",
        "--define",
        "__DENEXT_HOOK_BOUNDARIES__=false",
        entry,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(proc.stderr);
    assertEquals(proc.code, 0, stderr);

    const files = new Map<string, string>();
    for await (const e of Deno.readDir(outDir)) {
      if (e.isFile && e.name.endsWith(".js")) {
        files.set(e.name, await Deno.readTextFile(`${outDir}/${e.name}`));
      }
    }
    const entryJs = files.get("entry.js");
    assert(entryJs, "entry.js emitted");

    // 1. Dev warnings & dev JSX symbol eliminated
    assert(!entryJs.includes("denext.jsxDev"), "JSX_DEV pure-eliminated");
    assert(!entryJs.includes("dangerouslySetInnerHTML on <"), "devWarnings eliminated");
    assert(!entryJs.includes("refused a dangerous URL"), "warnRefusedUrl eliminated");

    // 2. UNITLESS_STYLE vendor prefixes deduplicated
    assert(!entryJs.includes("WebkitAnimationIterationCount"), "vendor style entries deduped");
    assert(!entryJs.includes("MozAnimationIterationCount"), "Moz style entries deduped");

    // 3. svg-runtime emitted as a standalone lazy chunk (NOT in entry.js, ZERO imports)
    assert(!entryJs.includes("limitingConeAngle"), "SVG_KEEP_CAMELCASE not in startup entry.js");
    const svgChunk = [...files.entries()].find(([n]) => n.startsWith("svg-runtime-"));
    assert(svgChunk, `svg-runtime-* chunk emitted: ${[...files.keys()].join(", ")}`);
    assert(
      svgChunk[1].includes("limitingConeAngle"),
      "SVG_KEEP_CAMELCASE lives in svg-runtime chunk",
    );
    assert(!/\bimport\b/.test(svgChunk[1]), "svg-runtime chunk has zero imports");

    // 4. events-enter-leave emitted as a standalone lazy chunk (NOT in entry.js, ZERO imports)
    assert(!entryJs.includes("new Proxy"), "enter/leave Proxy not in startup entry.js");
    const elChunk = [...files.entries()].find(([n]) => n.startsWith("events-enter-leave-"));
    assert(elChunk, `events-enter-leave-* chunk emitted: ${[...files.keys()].join(", ")}`);
    assert(elChunk[1].includes("new Proxy"), "enter/leave Proxy lives in events-enter-leave chunk");
    assert(!/\bimport\b/.test(elChunk[1]), "events-enter-leave chunk has zero imports");

    // 5. End-to-end execution of the production bundle: SVG suspends, loads svg-runtime chunk, and renders!
    const prod = await import(`file://${outDir}/entry.js`);
    const { doc, container } = makeDom();
    prod.setDocument(doc as Any);
    const seen: string[] = [];
    prod.createRoot(container as Any).render(
      prod.jsx("div", {
        onMouseEnter: (e: Any) => seen.push(`enter:${e.type}`),
        children: prod.jsx("svg", { viewBox: "0 0 24 24", strokeWidth: 2 }),
      }),
    );
    // Allow lazy svg-runtime & events-enter-leave chunks to load and retry render
    for (let i = 0; i < 20 && container.childNodes.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const div = container.childNodes[0] as FakeElement;
    assert(div, "production bundle retried and mounted after svg-runtime chunk loaded");
    const svg = div.childNodes[0] as FakeElement;
    assertEquals(svg.getAttribute("stroke-width"), "2");
    assertEquals(svg.getAttribute("viewBox"), "0 0 24 24");
    await new Promise((r) => setTimeout(r, 20));
    div.dispatch("mouseover", { relatedTarget: null });
    assertEquals(seen, ["enter:mouseenter"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
