/**
 * `denext/preact/render-to-string` — `preact-render-to-string` on denext (`denext migrate` maps
 * `preact-render-to-string` and `preact-render-to-string/stream` here): `renderToString` (also
 * the default export and `render`), `renderToStaticMarkup`, `renderToStringAsync` and
 * `renderToReadableStream`. The tree renders through denext's server renderer (hooks, context,
 * Suspense, class components), written with Preact's markup conventions:
 *
 * - void elements self-close (`<br/>`), and a boolean or empty attribute is bare (`disabled`,
 *   `alt`); boolean attributes are lowercased (`readonly`, `autofocus`);
 * - `class` wins over `className`;
 * - text and attribute values escape only `&`, `<` and `"`;
 * - a style object's declarations each end with `;`;
 * - no Suspense markers, except `<!--$s-->…<!--/$s-->` around a boundary that suspended in an
 *   async render, and a synchronous render that suspends throws (use `renderToStringAsync`);
 * - `renderToReadableStream` streams the shell with fallbacks first and flushes each suspended
 *   Suspense boundary as it resolves (with the optional CSP `nonce` on its inline reveal script).
 *
 * Differences: attributes keep denext's order (Preact writes an `<option>`'s `selected` first),
 * camelCase SVG presentation attributes are always hyphenated (`stroke-width`), a defaulted
 * `<input>` value yields to a controlled one (Preact writes both), and the `context` argument (a
 * legacy context object) is ignored.
 *
 * @module
 */

import type { VNode } from "../../jsx/types.ts";
import {
  type FlavoredRenderOptions,
  renderToString as renderAsync,
  renderToStringSync,
} from "../../jsx/render-to-string.ts";
import { createPreactStream, PREACT_MARKUP } from "./render-to-stream.ts";

/** The render options that select Preact's markup. */
const PREACT_RENDER: FlavoredRenderOptions = { markup: PREACT_MARKUP };

/**
 * Render a tree to HTML synchronously, with Preact's markup conventions. A component that
 * suspends makes it throw: render that tree with {@link renderToStringAsync}.
 *
 * @param vnode The tree.
 * @param _context A legacy context object (ignored on denext).
 * @returns The HTML.
 */
export function renderToString(
  vnode: VNode,
  _context?: unknown,
): string {
  return renderToStringSync(vnode, PREACT_RENDER);
}

/** preact-render-to-string's `render`: {@link renderToString}. */
export const render: typeof renderToString = renderToString;

/** preact-render-to-string's `renderToStaticMarkup`: {@link renderToString} (no hydration markup). */
export const renderToStaticMarkup: typeof renderToString = renderToString;

export default renderToString;

/**
 * Render a tree to HTML, waiting for every suspended subtree (a `lazy()` component, thrown
 * data) to resolve. A boundary that suspended is bracketed with `<!--$s-->` / `<!--/$s-->`.
 *
 * @param vnode The tree.
 * @param _context A legacy context object (ignored on denext).
 * @returns The HTML.
 */
export function renderToStringAsync(
  vnode: VNode,
  _context?: unknown,
): Promise<string> {
  return renderAsync(vnode, PREACT_RENDER);
}

/** Options of {@link renderToReadableStream}. */
export interface RenderToReadableStreamOptions {
  /** A CSP nonce added to the inline swap `<script>` emitted when Suspense boundaries stream. */
  nonce?: string;
  /** Aborts streaming when signaled; pending boundaries stop being flushed. */
  signal?: AbortSignal;
  /** Called on a shell or streamed-boundary render error. */
  onError?: (error: unknown) => void;
}

/** The stream {@link renderToReadableStream} returns: `allReady` settles once every boundary rendered. */
export interface RenderStream extends ReadableStream<Uint8Array> {
  /** Resolves when the shell and every Suspense boundary have rendered (rejects on shell error or abort). */
  allReady: Promise<void>;
}

/**
 * Render a tree to a streaming UTF-8 HTML `ReadableStream` (`preact-render-to-string/stream`).
 * Flushes the shell with fallbacks first while suspended Suspense boundaries resolve, then
 * streams each resolved boundary as a `<template>` revealed by one inline script (carrying
 * `options.nonce` when set). Awaiting `stream.allReady` before reading settles every boundary
 * first and writes them inline without fallback placeholders or scripts.
 *
 * @param vnode The tree.
 * @param options Stream options (`nonce`, `signal`, `onError`).
 * @param _context A legacy context object (ignored on denext).
 * @returns The stream, with `allReady`.
 */
export function renderToReadableStream(
  vnode: VNode,
  options?: RenderToReadableStreamOptions,
  _context?: unknown,
): RenderStream {
  return createPreactStream(vnode, options).stream;
}
