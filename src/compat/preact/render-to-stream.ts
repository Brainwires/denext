// Internal Preact markup helpers and progressive Suspense streaming engine shared by
// `denext/preact/render-to-string` (`renderToReadableStream`) and
// `denext/preact/render-to-string/stream-node` (`renderToPipeableStream`).

import { nextMacrotask, withinMacrotask } from "../../runtime/next-macrotask.ts";
import { isThenable } from "../../runtime/suspense.ts";
import { SWAP_RUNTIME_BODY } from "../../server/swap-runtime.ts";
import { booleanAttrName } from "../../jsx/dom-attributes.ts";
import { hostTagOf } from "../../jsx/host-tag.ts";
import {
  hostChildren,
  type MarkupFlavor,
  type ProviderScope,
  serializeAttributes,
  VOID_ELEMENTS,
} from "../../jsx/render-to-string.ts";
import { takeSettled, VNodeRenderer } from "../../jsx/renderer-base.ts";
import { enterScope, type IdScope, rootScope, scopePrefix } from "../../jsx/tree-id.ts";
import type { VNode, VNodeChild, VNodeChildren } from "../../jsx/types.ts";

const PREACT_TEXT_ESCAPE = /[&<"]/g;
const PREACT_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", '"': "&quot;" };

/** Preact's text / attribute escaping: `&`, `<` and `"` only. */
function preactEscape(value: string): string {
  return value.replace(PREACT_TEXT_ESCAPE, (c) => PREACT_ENTITIES[c]);
}

/** `props` with `className` dropped under a `class`, and boolean props lowercased. */
function preactProps(props: Record<string, unknown>): Record<string, unknown> {
  const out = { ...props };
  if (out.class !== undefined) delete out.className;
  for (const name in props) {
    const lower = name.toLowerCase();
    if (lower === name || booleanAttrName(name) === undefined) continue;
    delete out[name];
    out[lower] = props[name];
  }
  return out;
}

/**
 * The attribute text in Preact's form. Every value denext writes is double-quoted with `"`
 * escaped, so an empty value (`=""`) and the `&gt;` / `&#39;` entities are only ever its own.
 */
function preactAttributes(props: Record<string, unknown>, tag: string): string {
  return serializeAttributes(preactProps(props), tag)
    .replace(/ ([^\s="]+)=""/g, " $1")
    .replace(/&gt;|&#39;/g, (m) => (m === "&gt;" ? ">" : "'"))
    .replace(/ style="([^"]*[^;"])"/, ' style="$1;"');
}

/** The message preact-render-to-string throws when a synchronous render suspends. */
const SYNC_SUSPENDED = 'Use "renderToStringAsync" for suspenseful rendering.';

/** Preact's markup conventions for denext's server renderer. */
export const PREACT_MARKUP: MarkupFlavor = {
  text: preactEscape,
  attributes: preactAttributes,
  voidClose: "/",
  suspendedMarks: ["<!--$s-->", "<!--/$s-->"],
  syncSuspended() {
    throw new Error(SYNC_SUSPENDED);
  },
};

interface SettledHole {
  id: string;
  html: string;
  ok: boolean;
}

interface BoundarySlot {
  done: Promise<SettledHole>;
  fallback: string;
  settled: SettledHole | null;
  suspended: boolean;
}

const PREACT_BOUNDARY: unique symbol = /* @__PURE__ */ Symbol("denext.preactStreamBoundary");

/**
 * Suspense boundary bookkeeping for Preact streaming: inline-settled boundaries that never
 * suspended carry no markers; ones that suspended and settled before flush use Preact's
 * `<!--$s-->…<!--/$s-->` markers; still-pending boundaries flush their fallback in a
 * `data-dnx-b` placeholder and stream `<template data-dnx-r>` chunks as they resolve.
 */
class PreactBoundaries {
  private readonly slots = new Map<string, BoundarySlot>();
  private readonly inFlight = new Set<BoundarySlot>();
  private readonly marker: string;
  private wakeQuiet: (() => void) | null = null;

  constructor() {
    const [a, b] = crypto.getRandomValues(new Uint32Array(2));
    this.marker = `\u0000dnx-pb:${a.toString(16)}${b.toString(16)}:`;
  }

  openAndTrack(
    id: string,
    scopes: ProviderScope[],
    startRender: (holeScopes: ProviderScope[]) => Promise<SettledHole>,
  ): Promise<SettledHole> {
    const holeScopes = [...scopes, new Map([[PREACT_BOUNDARY, id]])];
    let done!: Promise<SettledHole>;
    const slot: BoundarySlot = {
      get done() {
        return done;
      },
      set done(p: Promise<SettledHole>) {
        done = p;
      },
      fallback: "",
      settled: null,
      suspended: false,
    };
    this.slots.set(id, slot);
    this.inFlight.add(slot);
    let render: Promise<SettledHole>;
    try {
      render = startRender(holeScopes);
    } catch (err) {
      this.releaseSlot(slot);
      slot.settled = { id, html: "", ok: false };
      slot.done = Promise.resolve(slot.settled);
      throw err;
    }
    slot.done = render.then(async (settled) => {
      this.releaseSlot(slot);
      if (slot.suspended) await nextMacrotask();
      slot.settled = settled;
      return settled;
    });
    return slot.done;
  }

  suspendedIn(scopes: ProviderScope[]): void {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const id = scopes[i].get(PREACT_BOUNDARY) as string | undefined;
      if (id === undefined) continue;
      const slot = this.slots.get(id);
      if (slot && !slot.suspended) {
        slot.suspended = true;
        this.releaseSlot(slot);
      }
      return;
    }
  }

  async waitShellPass(): Promise<void> {
    if (this.inFlight.size === 0) return;
    await withinMacrotask(new Promise<void>((resolve) => (this.wakeQuiet = resolve)));
  }

  recordFallback(id: string, fallback: string): string {
    this.slots.get(id)!.fallback = fallback;
    return `${this.marker}${id}\u0000`;
  }

  expand(html: string, pending: Set<Promise<SettledHole>>): string {
    if (!html.includes(this.marker)) return html;
    const segments = html.split(this.marker);
    let out = segments[0];
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i];
      const sep = seg.indexOf("\u0000");
      if (sep === -1) {
        out += this.marker + seg;
        continue;
      }
      out += this.resolveSlot(seg.slice(0, sep), pending) + seg.slice(sep + 1);
    }
    return out;
  }

  private resolveSlot(id: string, pending: Set<Promise<SettledHole>>): string {
    const slot = this.slots.get(id)!;
    const settled = slot.settled;
    if (settled?.ok) {
      const content = this.expand(settled.html, pending);
      return slot.suspended ? `<!--$s-->${content}<!--/$s-->` : content;
    }
    if (!settled) {
      pending.add(
        slot.done.then((s) => (s.ok ? { ...s, html: this.expand(s.html, pending) } : s)),
      );
    }
    const failed = settled ? " data-dnx-failed" : "";
    return `<div data-dnx-b="${id}"${failed}>${this.expand(slot.fallback, pending)}</div>`;
  }

  private releaseSlot(slot: BoundarySlot): void {
    if (!this.inFlight.delete(slot) || this.inFlight.size > 0) return;
    const wake = this.wakeQuiet;
    this.wakeQuiet = null;
    wake?.();
  }
}

interface PreactSharedState {
  nextId: number;
  readonly active: Set<Promise<SettledHole>>;
  readonly boundaries: PreactBoundaries;
}

class PreactStreamRenderer extends VNodeRenderer<string> {
  readonly shared: PreactSharedState;

  constructor(
    private readonly onHoleError?: (error: unknown) => void,
    shared?: PreactSharedState,
    idPrefix = "",
  ) {
    super(idPrefix);
    this.shared = shared ?? {
      nextId: 0,
      active: new Set<Promise<SettledHole>>(),
      boundaries: new PreactBoundaries(),
    };
  }

  get active(): Set<Promise<SettledHole>> {
    return this.shared.active;
  }

  get boundaries(): PreactBoundaries {
    return this.shared.boundaries;
  }

  renderChildren(children: VNodeChildren, scopes: ProviderScope[]): string | Promise<string> {
    if (!Array.isArray(children)) return this.renderChild(children as VNodeChild, scopes);
    if (children.length === 0) return "";
    if (children.length === 1) return this.renderChild(children[0], scopes);
    const parts = new Array<string | Promise<string>>(children.length);
    for (let i = 0; i < children.length; i++) {
      const part = this.renderChild(children[i], scopes);
      parts[i] = part;
      if (isThenable(part)) return this.finishAsync(children, parts, i + 1, scopes);
    }
    return (parts as string[]).join("");
  }

  private finishAsync(
    children: readonly VNodeChild[],
    parts: (string | Promise<string>)[],
    from: number,
    scopes: ProviderScope[],
  ): Promise<string> {
    for (let i = from; i < children.length; i++) {
      try {
        parts[i] = this.renderChild(children[i], scopes);
      } catch (err) {
        for (let j = 0; j < i; j++) {
          if (isThenable(parts[j])) (parts[j] as Promise<string>).catch(() => {});
        }
        throw err;
      }
    }
    return Promise.all(parts).then((resolved) => resolved.join(""));
  }

  protected empty(): string {
    return "";
  }

  protected text(value: string | number): string {
    return preactEscape(String(value));
  }

  protected override suspended(scopes: ProviderScope[]): void {
    this.boundaries.suspendedIn(scopes);
  }

  private async renderFallbackInScope(
    id: string,
    boundaryScope: IdScope,
    fallback: VNodeChildren,
    scopes: ProviderScope[],
  ): Promise<string> {
    // Isolate each fallback in its own child renderer/IdScope so concurrent async fallbacks
    // never clobber `this.ids.scope` across `await`.
    const child = new PreactStreamRenderer(
      this.onHoleError,
      this.shared,
      scopePrefix(boundaryScope),
    );
    child.ids.scope = boundaryScope;
    try {
      const html = await child.renderChildren(fallback, scopes);
      return this.boundaries.recordFallback(id, html);
    } finally {
      child.release();
    }
  }

  protected renderSuspense(
    props: Record<string, unknown>,
    scopes: ProviderScope[],
  ): Promise<string> {
    const id = `dnx${this.shared.nextId++}`;
    const boundaryScope = enterScope(this.ids.scope);
    const holePrefix = scopePrefix(boundaryScope);
    const holeScope = rootScope(holePrefix);
    const done = this.boundaries.openAndTrack(id, scopes, (holeScopes) => {
      const holeRenderer = new PreactStreamRenderer(this.onHoleError, this.shared, holePrefix);
      return holeRenderer
        .resolve(props.children as VNodeChildren, holeScopes, holeScope)
        .then(
          (html) => {
            holeRenderer.release();
            return { id, html, ok: true };
          },
          (err) => {
            holeRenderer.release();
            this.onHoleError?.(err);
            return { id, html: "", ok: false };
          },
        );
    });
    this.active.add(done);
    return this.renderFallbackInScope(id, boundaryScope, props.fallback as VNodeChildren, scopes);
  }

  protected renderHost(node: VNode, scopes: ProviderScope[]): string | Promise<string> {
    const props = node.props ?? {};
    const tag = hostTagOf(node);
    const attrs = preactAttributes(props, tag);
    if (VOID_ELEMENTS.has(tag)) return `<${tag}${attrs}/>`;
    const dangerous = props.dangerouslySetInnerHTML as { __html: string } | undefined;
    if (dangerous && typeof dangerous.__html === "string") {
      return `<${tag}${attrs}>${dangerous.__html}</${tag}>`;
    }
    const inner = this.renderChildren(hostChildren(tag, props), scopes);
    return isThenable(inner)
      ? (inner as Promise<string>).then((s) => `<${tag}${attrs}>${s}</${tag}>`)
      : `<${tag}${attrs}>${inner}</${tag}>`;
  }
}

interface PreactStreamOptions {
  nonce?: string;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
}

interface PreactStreamHandle {
  stream: ReadableStream<Uint8Array> & { allReady: Promise<void> };
  shellReady: Promise<void>;
}

/** Inline reveal script, carrying `nonce` when configured. */
function swapScript(nonce?: string): string {
  const attr = nonce ? ` nonce="${preactEscape(nonce)}"` : "";
  return `<script${attr}>${SWAP_RUNTIME_BODY}</script>`;
}

/** Split an `<html>…</html>` document around its closing tags so templates stream inside it. */
function splitDocumentTail(html: string): { open: string; close: string } | null {
  if (!/^<html[\s>]/i.test(html)) return null;
  const close = /<\/body>\s*<\/html>\s*$/i.exec(html) ?? /<\/html>\s*$/i.exec(html);
  return close ? { open: html.slice(0, close.index), close: close[0] } : null;
}

/**
 * Render `vnode` into a pull-gated UTF-8 HTML stream with Preact's markup conventions and
 * progressive Suspense streaming.
 */
export function createPreactStream(
  vnode: VNode,
  options: PreactStreamOptions = {},
): PreactStreamHandle {
  const encoder = new TextEncoder();
  const renderer = new PreactStreamRenderer(options.onError);
  const allReady = Promise.withResolvers<void>();
  const shellReady = Promise.withResolvers<void>();
  // Pre-handle both so an unobserved rejection never surfaces as an unhandled rejection.
  allReady.promise.catch(() => {});
  shellReady.promise.catch(() => {});

  const signal = options.signal;
  const stopped = Promise.withResolvers<undefined>();
  let onAbort: (() => void) | null = null;
  const cleanupAbort = () => {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
      onAbort = null;
    }
  };
  type StreamPhase =
    | "rendering-shell"
    | "shell-ready"
    | "streaming-holes"
    | "closed"
    | "cancelled"
    | "aborted"
    | "errored";
  const st: {
    phase: StreamPhase;
    streamFinished: boolean;
    allReadyFinished: boolean;
  } = {
    phase: "rendering-shell",
    streamFinished: false,
    allReadyFinished: false,
  };
  const currentPhase = (): StreamPhase => st.phase;
  const maybeCleanupAbort = () => {
    const p = currentPhase();
    if (
      (st.streamFinished && st.allReadyFinished) ||
      p === "cancelled" ||
      p === "aborted" ||
      p === "errored"
    ) {
      cleanupAbort();
    }
  };
  const abortReason = () => signal?.reason ?? new DOMException("Aborted", "AbortError");

  if (signal) {
    onAbort = () => {
      onAbort = null;
      const p = currentPhase();
      const wasRenderingShell = p === "rendering-shell";
      if (p !== "closed" && p !== "cancelled" && p !== "errored") {
        st.phase = "aborted";
      }
      stopped.resolve(undefined);
      const reason = abortReason();
      if (wasRenderingShell) shellReady.reject(reason);
      allReady.reject(reason);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const aborted = stopped.promise;

  const streamed = new Set<Promise<SettledHole>>();
  let shell: string | null = null;
  let heldClose = "";

  const trackAllReady = async () => {
    while (
      renderer.active.size > 0 &&
      currentPhase() !== "cancelled" &&
      currentPhase() !== "aborted" &&
      !signal?.aborted
    ) {
      await Promise.race([takeSettled(renderer.active), aborted]);
    }
    st.allReadyFinished = true;
    maybeCleanupAbort();
    if (currentPhase() !== "aborted" && !signal?.aborted) allReady.resolve();
  };

  const write = (controller: ReadableStreamDefaultController<Uint8Array>, text: string) =>
    controller.enqueue(encoder.encode(text));

  const finish = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const p = currentPhase();
    if (p === "closed" || p === "cancelled" || p === "errored" || st.streamFinished) return;
    st.streamFinished = true;
    if (p !== "aborted") st.phase = "closed";
    if (heldClose) write(controller, heldClose);
    controller.close();
    maybeCleanupAbort();
  };

  const flushShell = (controller: ReadableStreamDefaultController<Uint8Array>, raw: string) => {
    const p = currentPhase();
    if (p === "cancelled" || p === "errored" || p === "closed") return;
    if (p === "aborted" || signal?.aborted) {
      finish(controller);
      return;
    }
    const body = renderer.boundaries.expand(raw, streamed);
    const runtime = streamed.size > 0 ? swapScript(options.nonce) : "";
    const doc = runtime ? splitDocumentTail(body) : null;
    if (doc) {
      heldClose = doc.close;
      write(controller, `${doc.open}${runtime}`);
    } else {
      write(controller, `${body}${runtime}`);
    }
    if (streamed.size === 0) finish(controller);
    else st.phase = "streaming-holes";
  };

  const flushNext = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    const p0 = currentPhase();
    if (p0 === "cancelled" || p0 === "errored" || p0 === "closed") return;
    if (p0 === "aborted" || signal?.aborted) {
      finish(controller);
      return;
    }
    while (
      streamed.size > 0 &&
      currentPhase() !== "cancelled" &&
      currentPhase() !== "aborted" &&
      !signal?.aborted
    ) {
      const hole = await Promise.race([takeSettled(streamed), aborted]);
      if (currentPhase() === "cancelled" || currentPhase() === "aborted" || signal?.aborted) break;
      if (!hole) break;
      if (hole.ok) {
        write(controller, `<template data-dnx-r="${hole.id}">${hole.html}</template>`);
        return;
      }
    }
    if (currentPhase() !== "cancelled" && currentPhase() !== "errored") finish(controller);
  };

  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (currentPhase() === "aborted" || signal?.aborted) {
          const reason = abortReason();
          st.allReadyFinished = true;
          st.streamFinished = true;
          cleanupAbort();
          shellReady.reject(reason);
          allReady.reject(reason);
          controller.error(reason);
          return;
        }
        const renderPromise = renderer.resolve(vnode, []);
        renderPromise.catch(() => {});
        const rendered = await Promise.race([renderPromise, aborted]);
        if (currentPhase() === "cancelled") {
          st.allReadyFinished = true;
          st.streamFinished = true;
          cleanupAbort();
          return;
        }
        if (currentPhase() === "aborted" || signal?.aborted || rendered === undefined) {
          const reason = abortReason();
          st.allReadyFinished = true;
          st.streamFinished = true;
          cleanupAbort();
          shellReady.reject(reason);
          allReady.reject(reason);
          controller.error(reason);
          return;
        }
        await Promise.race([renderer.boundaries.waitShellPass(), aborted]);
        if (currentPhase() === "cancelled") {
          st.allReadyFinished = true;
          st.streamFinished = true;
          cleanupAbort();
          return;
        }
        if (currentPhase() === "aborted" || signal?.aborted) {
          const reason = abortReason();
          st.allReadyFinished = true;
          st.streamFinished = true;
          cleanupAbort();
          shellReady.reject(reason);
          allReady.reject(reason);
          controller.error(reason);
          return;
        }
        shell = rendered;
        st.phase = "shell-ready";
        shellReady.resolve();
        void trackAllReady();
      } catch (err) {
        st.allReadyFinished = true;
        st.streamFinished = true;
        cleanupAbort();
        if (currentPhase() === "cancelled") return;
        st.phase = "errored";
        options.onError?.(err);
        allReady.reject(err);
        shellReady.reject(err);
        controller.error(err);
      } finally {
        renderer.release();
      }
    },
    async pull(controller) {
      if (shell !== null) {
        const html = shell;
        shell = null;
        flushShell(controller, html);
        return;
      }
      await flushNext(controller);
    },
    cancel() {
      st.phase = "cancelled";
      st.streamFinished = true;
      st.allReadyFinished = true;
      cleanupAbort();
      stopped.resolve(undefined);
      allReady.resolve();
    },
  }, { highWaterMark: 0 });

  return {
    stream: Object.assign(readable, { allReady: allReady.promise }),
    shellReady: shellReady.promise,
  };
}
