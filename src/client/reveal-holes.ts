/// <reference path="../globals.d.ts" />
// Ordering-safety sweep for streamed Suspense/PPR holes.
//
// The inline swap runtime (src/server/swap-runtime.ts) reveals each streamed
// `<template data-dnx-r="id">` into its `[data-dnx-b="id"]` placeholder via a
// MutationObserver + a final DOMContentLoaded scan, and exposes `window.__dnxScan`.
// A route bundle's hydration runs from a deferred `<script type="module">`, which
// executes just BEFORE DOMContentLoaded — so, defensively, any template not yet
// swapped by the observer is swapped synchronously here before `hydrateRoot` reads
// the DOM. Delegating to `window.__dnxScan` avoids duplicating the scan loop in
// production bundles; the fallback remains for dev/unit tests without the inline script.

/**
 * Synchronously swap every remaining `<template data-dnx-r>` into its placeholder.
 * Safe to call more than once and safe to interleave with the inline swap runtime.
 */
export function revealStreamedHoles(): void {
  const scan = (globalThis as { __dnxScan?: () => void }).__dnxScan;
  if (scan) return scan();
  if (typeof __DENEXT_DEV__ === "undefined" || __DENEXT_DEV__) {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") {
      return;
    }
    const templates = document.querySelectorAll("template[data-dnx-r]");
    for (const t of templates) {
      const tpl = t as HTMLTemplateElement;
      const id = tpl.getAttribute("data-dnx-r");
      if (!id) continue;
      const placeholder = document.querySelector(`[data-dnx-b="${id}"]`);
      if (placeholder) {
        placeholder.innerHTML = "";
        placeholder.appendChild(tpl.content.cloneNode(true));
      }
      tpl.remove();
    }
  }
}
