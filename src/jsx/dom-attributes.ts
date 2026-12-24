// React DOM's prop → attribute table and inline-style serialization, shared by the SSR
// serializer (`render-to-string.ts`) and the client reconciler (`client/dom-props.ts`).
//
// The reference is React 19's server config (`ReactFizzConfigDOM` `pushAttribute` /
// `pushStyleAttribute`) plus `shared/getAttributeAlias` and `shared/isUnitlessNumber`.
// This module is a leaf: tables and pure string functions, no imports.

/**
 * Props React emits as a present-or-absent boolean attribute (`disabled=""`), mapped to the
 * attribute name. React keeps the prop's own spelling (`readOnly=""`, `noValidate=""`) —
 * HTML attribute names are case-insensitive — and lowercases only `autoFocus`, `multiple`
 * and `muted`. `checked`/`selected` come from React's `<input>`/`<option>` handling.
 */
const BOOLEAN_PROP_NAMES = [
  "allowFullScreen",
  "async",
  "autoPlay",
  "checked",
  "controls",
  "default",
  "defer",
  "disabled",
  "disablePictureInPicture",
  "disableRemotePlayback",
  "formNoValidate",
  "hidden",
  "inert",
  "itemScope",
  "loop",
  "noModule",
  "noValidate",
  "open",
  "playsInline",
  "readOnly",
  "required",
  "reversed",
  "scoped",
  "seamless",
  "selected",
];

/** Built on first use: a module-level `new Map([...names.map()])` would pin it in client bundles. */
let booleanProps: ReadonlyMap<string, string> | undefined;

/** The attribute a React boolean prop renders as, or undefined when `prop` is not one. */
export function booleanAttrName(prop: string): string | undefined {
  booleanProps ??= new Map([
    ...BOOLEAN_PROP_NAMES.map((p) => [p, p] as const),
    ["autoFocus", "autofocus"],
    ["multiple", "multiple"],
    ["muted", "muted"],
  ]);
  return booleanProps.get(prop);
}

/**
 * Props React renames (`getAttributeAlias` plus the `pushAttribute` special cases): the HTML
 * renames, the `xlink:`/`xml:`/`xmlns:` namespaced SVG attributes, and the hyphenated SVG
 * presentation attributes. Everything else is emitted as written (`maxLength`,
 * `contentEditable` and `autoComplete` stay camelCased, as React leaves them).
 */
const ATTR_ALIASES: Readonly<Record<string, string>> = {
  className: "class",
  htmlFor: "for",
  httpEquiv: "http-equiv",
  acceptCharset: "accept-charset",
  tabIndex: "tabindex",
  crossOrigin: "crossorigin",
  xlinkActuate: "xlink:actuate",
  xlinkArcrole: "xlink:arcrole",
  xlinkHref: "xlink:href",
  xlinkRole: "xlink:role",
  xlinkShow: "xlink:show",
  xlinkTitle: "xlink:title",
  xlinkType: "xlink:type",
  xmlBase: "xml:base",
  xmlLang: "xml:lang",
  xmlSpace: "xml:space",
  xmlnsXlink: "xmlns:xlink",
};

/** SVG presentation attributes React hyphenates (`strokeWidth` → `stroke-width`). */
const HYPHENATED_SVG = /* @__PURE__ */ new Set([
  "accentHeight",
  "alignmentBaseline",
  "arabicForm",
  "baselineShift",
  "capHeight",
  "clipPath",
  "clipRule",
  "colorInterpolation",
  "colorInterpolationFilters",
  "colorProfile",
  "colorRendering",
  "dominantBaseline",
  "enableBackground",
  "fillOpacity",
  "fillRule",
  "floodColor",
  "floodOpacity",
  "fontFamily",
  "fontSize",
  "fontSizeAdjust",
  "fontStretch",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "glyphName",
  "glyphOrientationHorizontal",
  "glyphOrientationVertical",
  "horizAdvX",
  "horizOriginX",
  "imageRendering",
  "letterSpacing",
  "lightingColor",
  "markerEnd",
  "markerMid",
  "markerStart",
  "overlinePosition",
  "overlineThickness",
  "paintOrder",
  "pointerEvents",
  "renderingIntent",
  "shapeRendering",
  "stopColor",
  "stopOpacity",
  "strikethroughPosition",
  "strikethroughThickness",
  "strokeDasharray",
  "strokeDashoffset",
  "strokeLinecap",
  "strokeLinejoin",
  "strokeMiterlimit",
  "strokeOpacity",
  "strokeWidth",
  "textAnchor",
  "textDecoration",
  "textRendering",
  "transformOrigin",
  "underlinePosition",
  "underlineThickness",
  "unicodeBidi",
  "unicodeRange",
  "unitsPerEm",
  "vAlphabetic",
  "vHanging",
  "vIdeographic",
  "vMathematical",
  "vectorEffect",
  "vertAdvY",
  "vertOriginX",
  "vertOriginY",
  "wordSpacing",
  "writingMode",
  "xHeight",
]);

/**
 * The attribute name React renders `prop` as, or undefined when React emits the prop as
 * written. A renamed prop is a string attribute: React drops a boolean value for it.
 */
export function aliasedAttrName(prop: string): string | undefined {
  const alias = ATTR_ALIASES[prop];
  if (alias !== undefined) return alias;
  return HYPHENATED_SVG.has(prop)
    ? prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)
    : undefined;
}

/** Props React writes as plain strings or URLs, never by presence: a boolean value is dropped. */
const STRING_ONLY_PROPS = /* @__PURE__ */ new Set([
  "dir",
  "role",
  "viewBox",
  "width",
  "height",
  "src",
  "href",
  "action",
  "formAction",
]);

/** Whether React omits `prop` when its value is a boolean (a renamed or string-only prop). */
export function dropsBooleanValue(prop: string): boolean {
  return STRING_ONLY_PROPS.has(prop) || aliasedAttrName(prop) !== undefined;
}

/**
 * Whether a boolean value for attribute `name` renders as `"true"`/`"false"` (matched
 * case-insensitively, so the React prop `spellCheck` and the attribute `spellcheck` agree).
 * React 19's booleanish-string props (`setProp`'s `contentEditable`/`spellCheck`/`draggable`/
 * `value`/`autoReverse`/`externalResourcesRequired`/`focusable`/`preserveAlpha` case) plus
 * every `aria-*`/`data-*` (`setValueForAttribute`). `autocapitalize` is a denext addition
 * kept from earlier releases. A regex literal, not a module-level `Set`, so importing this into
 * the client reconciler pins no table in the bundle and stays small.
 */
export function isBooleanishAttr(name: string): boolean {
  return /^(?:aria-|data-)|^(?:contenteditable|draggable|spellcheck|value|autoreverse|externalresourcesrequired|focusable|preservealpha|autocapitalize)$/i
    .test(name);
}

/**
 * Whether React drops an empty `src`/`href` on `tag` (it would re-request the page) — every
 * element except `<a href="">`, which React keeps as a "reload" link (React 19's `setProp` and
 * Fizz's `pushStartAnchor`).
 */
export function dropsEmptyUrl(prop: string, value: unknown, tag: string | undefined): boolean {
  return value === "" && (prop === "src" || (prop === "href" && tag !== "a"));
}

/**
 * Whether React omits a non-boolean `value` for `prop`: `cols`/`rows`/`size`/`span` must be
 * a number ≥ 1 and `rowSpan`/`start` a number, and an empty `src`/`href` is dropped except
 * `<a href="">` (see {@link dropsEmptyUrl}).
 */
export function omitsAttrValue(prop: string, value: unknown, tag?: string): boolean {
  if (prop === "cols" || prop === "rows" || prop === "size" || prop === "span") {
    return isNaN(value as number) || !((value as number) >= 1);
  }
  if (prop === "rowSpan" || prop === "start") return isNaN(value as number);
  return dropsEmptyUrl(prop, value, tag);
}

/**
 * Style properties that take a unitless number (React's `isUnitlessNumber`, keyed by the
 * style-object key): a raw number is NOT given a `px` suffix.
 */
const UNITLESS_STYLE = /* @__PURE__ */ new Set(
  // One space-separated string: a fraction of an array literal's bytes in every bundle.
  /* @__PURE__ */ (
    "animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth " +
    "boxFlex boxFlexGroup boxOrdinalGroup columnCount columns flex flexGrow flexPositive " +
    "flexShrink flexNegative flexOrder gridArea gridRow gridRowEnd gridRowSpan gridRowStart " +
    "gridColumn gridColumnEnd gridColumnSpan gridColumnStart fontWeight lineClamp lineHeight " +
    "opacity order orphans scale tabSize widows zIndex zoom fillOpacity floodOpacity " +
    "stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth"
  ).split(" "),
);

const VENDOR_STYLE_PREFIX = /^(?:Web[kK]it|Moz|ms)([A-Z])/;

/** Whether `prop` (including `Webkit*`/`WebKit*`/`Moz*`/`ms*` vendor variants) is unitless. */
export function isUnitlessStyle(prop: string): boolean {
  if (UNITLESS_STYLE.has(prop)) return true;
  const m = VENDOR_STYLE_PREFIX.exec(prop);
  return m !== null && UNITLESS_STYLE.has(m[1].toLowerCase() + prop.slice(m[0].length));
}

const CSS_PROP_CACHE_MAX = 2048;
/** Lazy cache (avoids pinning a module-level `Map` in client bundles that skip styles). */
let cssPropCache: Map<string, string> | undefined;

/**
 * A style-object key as its CSS property name (React's `hyphenateStyleName`): custom
 * properties (`--x`) as written; otherwise `marginTop` → `margin-top`, `WebkitTransform` →
 * `-webkit-transform`, `msTransition` → `-ms-transition`.
 */
export function cssPropertyName(prop: string): string {
  if (prop.startsWith("--")) return prop;
  const cached = cssPropCache?.get(prop);
  if (cached !== undefined) return cached;
  const name = prop.replace(/([A-Z])/g, "-$1").toLowerCase().replace(/^ms-/, "-ms-");
  cssPropCache ??= new Map();
  if (cssPropCache.size >= CSS_PROP_CACHE_MAX) cssPropCache.clear();
  cssPropCache.set(prop, name);
  return name;
}

/**
 * A style value as CSS text, or null when React skips the property (`null`/`undefined`,
 * a boolean, or `""`). A non-zero number gets `px` unless the property is unitless or
 * custom; strings are trimmed.
 */
export function cssPropertyValue(prop: string, value: unknown): string | null {
  if (value == null || typeof value === "boolean" || value === "") return null;
  if (typeof value === "number" && value !== 0 && !prop.startsWith("--")) {
    return isUnitlessStyle(prop) ? String(value) : `${value}px`;
  }
  return String(value).trim();
}

/**
 * Serialize a style object (`{ marginTop: 4 }`) to CSS text as React's server does:
 * `name:value` pairs joined by `;` with no trailing separator, skipped values omitted.
 */
export function serializeStyle(style: Record<string, unknown>): string {
  let css = "";
  for (const prop in style) {
    if (!Object.hasOwn(style, prop)) continue;
    const value = cssPropertyValue(prop, style[prop]);
    if (value === null) continue;
    if (css !== "") css += ";";
    css += cssPropertyName(prop) + ":" + value;
  }
  return css;
}
