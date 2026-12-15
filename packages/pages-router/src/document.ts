/**
 * Custom `_document` support plus the `next/document` primitives
 * (`Html`/`Head`/`Main`/`NextScript`). A custom Document is rendered to a string
 * with unique placeholder tokens where the app HTML, `<head>` extras, and scripts
 * belong, then those tokens are substituted in. String substitution (rather than
 * shared render state) keeps concurrent requests isolated.
 *
 * @module
 */

import { createContext, Fragment, h, useContext } from "@denext/denext";
import type { VNode } from "@denext/denext";
import type { PageComponent } from "./render.ts";

export type { VNode } from "@denext/denext";
export type { PageComponent } from "./render.ts";

interface DocumentTokens {
  head: string;
  main: string;
  scripts: string;
}

const DEFAULT_TOKENS: DocumentTokens = {
  head: "__DENEXT_PAGES_HEAD__",
  main: "__DENEXT_PAGES_MAIN__",
  scripts: "__DENEXT_PAGES_SCRIPTS__",
};

const DocumentTokensContext = createContext<DocumentTokens>(DEFAULT_TOKENS);

/** `<Html>` — the document root. Renders `<html>` with its attributes. */
// deno-lint-ignore no-explicit-any
export function Html(props: any): VNode {
  const { children, ...rest } = props ?? {};
  return h("html", rest, children);
}

/** `<Head>` — document `<head>`; denext appends managed head tags after its children. */
// deno-lint-ignore no-explicit-any
export function Head(props: any): VNode {
  const { children, ...rest } = props ?? {};
  const { head } = useContext(DocumentTokensContext);
  return h("head", rest, children, head);
}

/** `<Main>` — where the rendered app HTML is spliced in. */
export function Main(): VNode {
  const { main } = useContext(DocumentTokensContext);
  return h("div", {
    id: "__next",
    dangerouslySetInnerHTML: { __html: main },
  });
}

/** `<NextScript>` — where the hydration data + client bundle scripts are spliced in. */
export function NextScript(): VNode {
  const { scripts } = useContext(DocumentTokensContext);
  return h(Fragment, null, scripts);
}

/** The default `_document` used when the app doesn't provide one. */
export function DefaultDocument(): VNode {
  return h(
    Html,
    null,
    h(Head, null),
    h("body", null, h(Main, null), h(NextScript, null)),
  );
}

/** Inputs for {@link renderWithDocument}. */
export interface DocumentParts {
  /** The rendered app HTML (goes inside `<div id="__next">`). */
  appHtml: string;
  /** Managed `<head>` HTML (charset/viewport + hoisted title/meta + styles). */
  headHtml: string;
  /** Script tags (`__NEXT_DATA__` + client bundle). */
  scriptsHtml: string;
}

/**
 * Render a (possibly custom) `_document` component to a full HTML document,
 * substituting the app HTML, head extras, and scripts into per-render random
 * placeholders in a single pass (preventing sentinel injection across fragments
 * and `String.prototype.replace` `$`-pattern expansion).
 *
 * @param Document The `_document` default export, or a default is used.
 * @param parts The rendered fragments to splice in.
 * @param renderDoc Renderer for the document tree (denext `renderToString`).
 */
export async function renderWithDocument(
  Document: PageComponent | null | undefined,
  parts: DocumentParts,
  renderDoc: (node: VNode) => Promise<string>,
): Promise<string> {
  const Doc = (Document ?? DefaultDocument) as PageComponent;
  const nonce = crypto.randomUUID();
  const tokens: DocumentTokens = {
    head: `__DENEXT_PAGES_HEAD_${nonce}__`,
    main: `__DENEXT_PAGES_MAIN_${nonce}__`,
    scripts: `__DENEXT_PAGES_SCRIPTS_${nonce}__`,
  };
  let template = await renderDoc(
    h(DocumentTokensContext.Provider, { value: tokens }, h(Doc, null)),
  );
  // Ensure managed head/scripts land inside <head>/<body> even if a custom _document
  // omitted <Head>/<NextScript>, BEFORE splicing any untrusted fragment content.
  if (!template.includes(tokens.head)) {
    template = template.replace("</head>", () => `${tokens.head}</head>`);
  }
  if (!template.includes(tokens.scripts)) {
    template = template.replace("</body>", () => `${tokens.scripts}</body>`);
  }
  const pattern = new RegExp(`${tokens.head}|${tokens.main}|${tokens.scripts}`, "g");
  const used = new Set<string>();
  const html = template.replace(pattern, (tok) => {
    if (used.has(tok)) return tok;
    used.add(tok);
    if (tok === tokens.head) return parts.headHtml;
    if (tok === tokens.main) return parts.appHtml;
    return parts.scriptsHtml;
  });
  return "<!DOCTYPE html>" + html;
}
