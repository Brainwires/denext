// On-demand SVG/MathML attribute runtime, loaded on first `<svg>` or `<math>` in production
// builds (`dom-props.ts`'s `loadSvgRuntime`). Imports nothing so the bundler emits it as one
// standalone `svg-runtime-*` chunk without splitting any shared runtime chunk.

/** Runtime hooks installed into `dom-props.ts` when SVG/MathML elements are rendered. */
export interface SvgRuntime {
  /** Convert a React prop name (after `className`/`htmlFor`) to the DOM attribute name. */
  attrName(el: Element, name: string): string;
  /** Write a DOM attribute, using `setAttributeNS` for `xlink:`/`xml:`/`xmlns:` attrs. */
  writeAttr(el: Element, attr: string, value: string): void;
  /** Remove a DOM attribute, using `removeAttributeNS` for `xlink:`/`xml:`/`xmlns:` attrs. */
  removeAttr(el: Element, attr: string): void;
}

const SVG_NS = "http://www.w3.org/2000/svg";

const NS_URIS: Record<string, string> = {
  xlink: "http://www.w3.org/1999/xlink",
  xml: "http://www.w3.org/XML/1998/namespace",
  xmlns: "http://www.w3.org/2000/xmlns/",
};
const NS_ALIAS = /^(xlink|xmlns|xml)([A-Z][a-z]+)$/;

// SVG attributes that are genuinely camelCase in the DOM and must NOT be kebab-cased.
// Everything else camelCase on an SVG element is a React-style presentation attribute
// (strokeWidth → stroke-width, strokeLinecap → stroke-linecap, …) that SVG spells with
// hyphens; without the conversion the attribute is ignored and the graphic renders with
// the wrong (default) stroke/fill/etc — e.g. lucide icons come out hairline-thin.
const SVG_KEEP_CAMELCASE = /* @__PURE__ */ new Set(
  /* @__PURE__ */ (
    "viewBox preserveAspectRatio attributeName attributeType baseFrequency baseProfile " +
    "calcMode clipPathUnits diffuseConstant edgeMode filterUnits gradientTransform " +
    "gradientUnits kernelMatrix kernelUnitLength keyPoints keySplines keyTimes lengthAdjust " +
    "limitingConeAngle markerHeight markerUnits markerWidth maskContentUnits maskUnits " +
    "numOctaves pathLength patternContentUnits patternTransform patternUnits pointsAtX " +
    "pointsAtY pointsAtZ primitiveUnits refX refY repeatCount repeatDur requiredExtensions " +
    "specularConstant specularExponent spreadMethod startOffset stdDeviation stitchTiles " +
    "surfaceScale systemLanguage tableValues targetX targetY textLength viewTarget " +
    "xChannelSelector yChannelSelector zoomAndPan"
  ).split(" "),
);

function attrName(el: Element, name: string): string {
  const m = NS_ALIAS.exec(name);
  if (m) return `${m[1]}:${m[2].toLowerCase()}`;
  if (name.includes(":")) return name;
  if (
    el.namespaceURI === SVG_NS && /[a-z][A-Z]/.test(name) &&
    !SVG_KEEP_CAMELCASE.has(name) && !name.startsWith("data") && !name.startsWith("aria")
  ) {
    return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  }
  return name;
}

function writeAttr(el: Element, attr: string, value: string): void {
  const i = attr.indexOf(":");
  const ns = i > 0 ? NS_URIS[attr.slice(0, i)] : undefined;
  if (ns && el.setAttributeNS) el.setAttributeNS(ns, attr, value);
  else el.setAttribute(attr, value);
}

function removeAttr(el: Element, attr: string): void {
  const i = attr.indexOf(":");
  const ns = i > 0 ? NS_URIS[attr.slice(0, i)] : undefined;
  if (ns && el.removeAttributeNS) el.removeAttributeNS(ns, attr.slice(i + 1));
  else el.removeAttribute(attr);
}

/** The SVG/MathML attribute runtime installed into `dom-props.ts`. */
export const svgRuntime: SvgRuntime = { attrName, writeAttr, removeAttr };
