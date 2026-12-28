// `deno task doc-lint`: `deno doc --lint` over every module the published packages document
// (@denext/denext's entrypoints and the workspace packages'), then the docs' citation and anchor
// checks. The list lives here rather than in deno.json's task, which @denext/denext publishes
// (against JSR's 20 MiB package cap). The `next-auth/providers/*` modules are not listed: they
// come from @denext/auth's packages/auth/deno.json exports, which scripts/gen-auth-providers.ts
// writes.
//
//   deno task doc-lint
//
// Runs on whichever `deno` runs it (CI: stock Deno, pinned).

import { join } from "@std/path";

const ROOT = new URL("..", import.meta.url);

/** The documented modules, in order; the provider modules go after `PROVIDERS_AFTER`. */
export const DOC_LINT_MODULES: readonly string[] = [
  "mod.ts",
  "cli.ts",
  "src/cli/command.ts",
  "src/plugin/kit.ts",
  "src/plugin/vite-emitter.ts",
  "src/plugin/wasm-assets.ts",
  "src/ui/kit.ts",
  "src/jsx/jsx-runtime.ts",
  "src/server/mod.ts",
  "src/server/auth-kit.ts",
  "src/client/auth-kit.ts",
  "src/client/mod.ts",
  "src/devtools.ts",
  "src/live.ts",
  "src/lazy.ts",
  "src/class-runtime.ts",
  "src/feature.ts",
  "src/gleam.ts",
  "src/platform.ts",
  "src/result.ts",
  "src/markdown/mod.ts",
  "src/jsx-directives.ts",
  "src/virtual-masonry.ts",
  "src/mvu.ts",
  "src/mobile/mod.ts",
  "src/navigation/mod.ts",
  "src/build/desktop.ts",
  "src/desktop/updater.ts",
  "src/desktop/client.ts",
  "src/desktop/clerk.ts",
  "src/mobile/clerk.ts",
  "src/desktop/window.ts",
  "src/desktop/sidecar-worker.ts",
  "src/desktop/app.ts",
  "src/updates/mod.ts",
  "src/expo/apple-authentication.ts",
  "src/expo/application.ts",
  "src/expo/asset.ts",
  "src/expo/audio.ts",
  "src/expo/auth-session.ts",
  "src/expo/auth-session-facebook.ts",
  "src/expo/auth-session-google.ts",
  "src/expo/blur.ts",
  "src/expo/build-properties.ts",
  "src/expo/camera.ts",
  "src/expo/clipboard.ts",
  "src/expo/constants.ts",
  "src/expo/crypto.ts",
  "src/expo/dev-client.ts",
  "src/expo/device.ts",
  "src/expo/document-picker.ts",
  "src/expo/expo.ts",
  "src/expo/file-system.ts",
  "src/expo/file-system-legacy.ts",
  "src/expo/font.ts",
  "src/expo/glass-effect.ts",
  "src/expo/haptics.ts",
  "src/expo/image.ts",
  "src/expo/image-manipulator.ts",
  "src/expo/image-picker.ts",
  "src/expo/keep-awake.ts",
  "src/expo/linking.ts",
  "src/expo/local-authentication.ts",
  "src/expo/location.ts",
  "src/expo/manifest.ts",
  "src/expo/network.ts",
  "src/expo/maps.ts",
  "src/expo/media-library.ts",
  "src/expo/media-library-legacy.ts",
  "src/expo/navigation-bar.ts",
  "src/expo/notifications.ts",
  "src/expo/paste-input.ts",
  "src/expo/quick-actions.ts",
  "src/expo/screen-capture.ts",
  "src/expo/screen-orientation.ts",
  "src/expo/secure-store.ts",
  "src/expo/sharing.ts",
  "src/expo/splash-screen.ts",
  "src/expo/sqlite.ts",
  "src/expo/status-bar.ts",
  "src/expo/store-review.ts",
  "src/expo/symbols.ts",
  "src/expo/tracking-transparency.ts",
  "src/expo/ui-community-datetime-picker.ts",
  "src/expo/ui-community-masked-view.ts",
  "src/expo/ui-community-menu.ts",
  "src/expo/ui-community-pager-view.ts",
  "src/expo/ui-jetpack-compose.ts",
  "src/expo/ui-jetpack-compose-modifiers.ts",
  "src/expo/ui-swift-ui.ts",
  "src/expo/ui-swift-ui-modifiers.ts",
  "src/expo/updates.ts",
  "src/expo/video.ts",
  "src/expo/web-browser.ts",
  "src/expo/widgets.ts",
  "src/expo/battery.ts",
  "src/expo/cellular.ts",
  "src/expo/checkbox.ts",
  "src/expo/gl.ts",
  "src/expo/linear-gradient.ts",
  "src/expo/localization.ts",
  "src/expo/mail-composer.ts",
  "src/expo/mesh-gradient.ts",
  "src/expo/sensors.ts",
  "src/expo/sms.ts",
  "src/expo/speech.ts",
  "src/expo/system-ui.ts",
  "src/expo/video-thumbnails.ts",
  "src/expo/brightness.ts",
  "src/expo/intent-launcher.ts",
  "src/expo/print.ts",
  "src/expo/calendar.ts",
  "src/expo/calendar-legacy.ts",
  "src/expo/contacts.ts",
  "src/expo/contacts-legacy.ts",
  "src/runtime/compiler-runtime.ts",
  "src/client/client-runtime.ts",
  "src/lint/denext-plugin.ts",
  "src/compat/server-only.ts",
  "src/compat/client-only.ts",
  "src/compat/empty.ts",
  "src/compat/react.ts",
  "src/compat/react-dom.ts",
  "src/compat/react-dom-client.ts",
  "src/compat/react-dom-server.ts",
  "src/compat/test-utils.ts",
  "src/compat/react-dom-preload.ts",
  "src/compat/react-is.ts",
  "src/compat/react-compiler-runtime.ts",
  "src/compat/class-component.ts",
  "src/compat/class-detect.ts",
  "src/compat/slot.ts",
  "src/compat/refs.ts",
  "src/compat/better-sqlite3.ts",
  "src/server/prisma-adapter/mod.ts",
  "src/compat/fresh/mod.ts",
  "src/compat/fresh/runtime.ts",
  "src/compat/fresh/partial.ts",
  "src/compat/fresh/env.ts",
  "src/compat/fresh/server.ts",
  "src/compat/fresh/plugin-build.ts",
  "src/compat/preact/mod.ts",
  "src/compat/preact/hooks.ts",
  "src/compat/preact/compat.ts",
  "src/compat/preact/signals.ts",
  "src/compat/preact/jsx-runtime.ts",
  "src/compat/preact/render-to-string.ts",
  "src/compat/preact/render-to-string-jsx.ts",
  "src/compat/preact/render-to-string-stream-node.ts",
  "src/compat/preact/iso.ts",
  "src/runtime/profiler.ts",
  "src/build/next-compat-build.ts",
  "src/build/next-compat-public.ts",
  "src/build/next-mdx-recover.ts",
  "src/build/plugin-bundle.ts",
  "src/build/plugin-css.ts",
  "src/plugin/mod.ts",
  "src/testing/mod.ts",
  "src/standalone/mod.ts",
  "src/deploy/mod.ts",
  "src/compat/next/index.ts",
  "src/compat/next/head.ts",
  "src/compat/next/link.ts",
  "src/compat/next/form.ts",
  "src/compat/next/image.ts",
  "src/compat/next/script.ts",
  "src/compat/next/dynamic.ts",
  "src/compat/next/navigation.ts",
  "src/compat/next/headers.ts",
  "src/compat/next/cache.ts",
  "src/compat/next/og.ts",
  "src/compat/next/server.ts",
  "src/compat/next/cookies.ts",
  "src/compat/next/request.ts",
  "src/compat/next/font/local.ts",
  "src/compat/next/font/google.ts",
  "src/compat/next/font/registry.ts",
  "src/compat/next-intl/index.ts",
  "src/compat/next-intl/server.ts",
  "src/compat/next-intl/navigation.ts",
  "src/compat/next-intl/middleware.ts",
  "src/compat/next-intl/routing.ts",
  "src/compat/next-intl/context.ts",
  "src/compat/next-intl/icu.ts",
  "src/compat/next-intl/rich.ts",
  "packages/swc/mod.ts",
  "packages/lightningcss/mod.ts",
  "packages/photon/mod.ts",
  "packages/avif/mod.ts",
  "packages/og/mod.ts",
  "packages/htmx/mod.ts",
  "packages/htmx/types.ts",
  "packages/htmx/command.ts",
  // `packages/skia/{client,charts,widgets,primitives,utils}.ts` re-export upstream npm types
  // from `@brainwires/react-skia-pack` (same pattern as `packages/effect` and `packages/graphql`).
  "packages/skia/mod.ts",
  "packages/skia/constants.ts",
  "packages/skia/assets.ts",
  "packages/skia/server.ts",
  "packages/skia/command.ts",
  "packages/pages-router/mod.ts",
  "packages/pages-router/src/document.ts",
  "packages/pages-router/router.ts",
  "packages/pages-router/link.ts",
  "packages/pages-router/head.ts",
  "packages/pages-router/src/client-runtime.ts",
  "packages/react-router/mod.ts",
  "packages/react-router/routes.ts",
  "packages/react-router/dom.ts",
  "packages/tanstack-start/mod.ts",
  // `packages/effect/mod.ts` and `packages/graphql/{mod,command}.ts` expose upstream npm types
  // (`effect`, `graphql`, `graphql-yoga`) whose `.d.ts` declarations trigger `private-type-ref`.
  "packages/graphql/subscriptions.ts",
  "packages/graphql/client.ts",
  "packages/openapi/mod.ts",
  "packages/openapi/spec.ts",
  "packages/openapi/command.ts",
  "packages/openapi/types.ts",
  "packages/openapi/clients/mod.ts",
  "packages/content-collections/mod.ts",
  "packages/content-collections/config.ts",
  "packages/content-collections/runtime.ts",
  "packages/content-collections/markdown.ts",
  "packages/content-collections/command.ts",
  "packages/backend/mod.ts",
  "packages/backend/server.ts",
  "packages/backend/client.ts",
  "packages/auth/mod.ts",
  "packages/auth/next-auth/index.ts",
  "packages/auth/next-auth/react.ts",
  "packages/auth/next-auth/webauthn.ts",
  "packages/auth/next-auth/jwt.ts",
  "packages/auth/next-auth/next.ts",
  "packages/auth/next-auth/middleware.ts",
  "packages/auth/next-auth/adapters.ts",
  "packages/auth/next-auth/providers/index.ts",
  "packages/docs-corpus/mod.ts",
  "packages/docs-corpus/native-templates.ts",
  "packages/drive/mod.ts",
  "packages/drive/actions.ts",
  "packages/drive/protocol.ts",
  "packages/drive/stale.ts",
  "packages/drive/targets.ts",
  "packages/lean/mod.ts",
  "packages/lean/verify.ts",
  "packages/lean/codegen.ts",
  "packages/lean/runtime.ts",
  "packages/lean/oracle.ts",
  "packages/lean/command.ts",
];

/** The module the generated `next-auth/providers/*` modules are listed after. */
export const PROVIDERS_AFTER = "packages/auth/next-auth/providers/index.ts";

/** Where @denext/auth lives, repo-relative: its `deno.json` export targets are relative to it. */
export const AUTH_PACKAGE = "packages/auth";

/**
 * Every module `deno doc --lint` checks: {@linkcode DOC_LINT_MODULES} with the target of each
 * `./next-auth/providers/<id>` export of `exports` (@denext/auth's) after
 * {@linkcode PROVIDERS_AFTER}.
 *
 * @param exports @denext/auth's `deno.json` `exports`.
 * @param base The directory those export targets are relative to, repo-relative.
 * @returns The modules, repo-relative.
 */
export function docLintModules(
  exports: Readonly<Record<string, string>>,
  base: string = AUTH_PACKAGE,
): string[] {
  const providers = Object.entries(exports)
    .filter(([key]) => /^\.\/next-auth\/providers\/[^/]+$/.test(key))
    .map(([, target]) => `${base}/${target.replace(/^\.\//, "")}`);
  const at = DOC_LINT_MODULES.indexOf(PROVIDERS_AFTER);
  if (at < 0) throw new Error(`doc-lint: ${PROVIDERS_AFTER} is not listed`);
  return [...DOC_LINT_MODULES.slice(0, at + 1), ...providers, ...DOC_LINT_MODULES.slice(at + 1)];
}

/** Run `deno <args>` in the repository root; whether it succeeded. */
async function deno(args: string[]): Promise<boolean> {
  const out = await new Deno.Command(Deno.execPath(), { args, cwd: ROOT }).spawn().status;
  return out.success;
}

if (import.meta.main) {
  const config = JSON.parse(
    await Deno.readTextFile(new URL(`${AUTH_PACKAGE}/deno.json`, ROOT)),
  );
  const ok = await deno(["doc", "--lint", ...docLintModules(config.exports)]) &&
    await deno([
      "run",
      "-A",
      join("scripts", "check-doc-refs.ts"),
      "FEATURES.md",
      "KNOWN-DIFFERENCES.md",
    ]) &&
    await deno(["run", "-A", join("scripts", "check-doc-anchors.ts")]);
  if (!ok) Deno.exit(1);
}
