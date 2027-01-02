// `migrate` (generate compat config for a Next.js or Vite-SPA app) and `codemod`
// (the standalone source-import rewrite half). Extracted verbatim from the 1.x
// `cli.ts` switch arms, now reading parsed flags instead of scanning `Deno.args`.

import { basename, dirname, resolve } from "@std/path";
import {
  type EligibleOptions,
  type EligibleOutcome,
  pinEligible,
} from "../../build/eligible-pins.ts";
import { dryRunMigration } from "../../build/migrate-io.ts";
import { applyUpgrade } from "../../build/upgrade.ts";
import { describeClash } from "../../build/local-checkout-imports.ts";
import type { CommandContext, CommandSpec } from "../command.ts";
import { type AppIconReport, type MigrateOptions, migrateProject } from "../../build/migrate.ts";
import {
  checkMigration,
  type MigrateCheckReport,
  type MigrateFinding,
} from "../../build/migrate-check.ts";
import { runCodemod } from "../../build/codemod.ts";
import { describeNativeLayout } from "../../build/expo-native-layout.ts";
import {
  type CapacitorMigrateInfo,
  type CapacitorStepsOutcome,
  runCapacitorSteps,
} from "../../build/migrate-capacitor.ts";
import type { CommandRunner } from "../../build/mobile-capabilities.ts";
import { commandMeta } from "../command-meta.ts";

/**
 * Print the codemod's planned source-import rewrites, then apply them — either
 * because `force` is set (`--yes`/`--write`), or after an interactive y/N confirm.
 * In a non-interactive shell without `force`, it stays a dry run and says so.
 */
async function applyCodemod(target: string, force: boolean): Promise<void> {
  const report = await runCodemod(target); // dry run — compute the plan first
  const rewrites = printCodemodPlan(report);
  if (rewrites === 0) {
    console.log("  No next/*+react imports to rewrite.\n");
    return;
  }
  const apply = force || confirmCodemod(rewrites);
  if (apply === null) return; // non-interactive dry run (already explained)
  if (apply) {
    await runCodemod(target, { write: true });
    console.log(`  ✔ Rewrote ${rewrites} import(s).\n`);
  } else {
    console.log(
      "  Skipped — source left as-is (the compat alias still resolves next/*+react).\n",
    );
  }
}

/** Print every planned rewrite + warning per file; returns the rewrite count. */
function printCodemodPlan(
  report: Awaited<ReturnType<typeof runCodemod>>,
): number {
  let rewrites = 0;
  let warnings = 0;
  for (const f of report.files) {
    if (f.rewrites.length === 0 && f.warnings.length === 0) continue;
    console.log(`  ${f.path}`);
    for (const r of f.rewrites) {
      rewrites++;
      console.log(`    ${r.from} → ${r.to}${r.note ? `  (${r.note})` : ""}`);
    }
    for (const w of f.warnings) {
      warnings++;
      console.log(`    ⚠️  ${w.specifier}: ${w.message}`);
    }
  }
  console.log(
    `\n  ${rewrites} import rewrite(s), ${warnings} warning(s) across ${report.files.length} file(s) (of ${report.scanned} scanned).`,
  );
  return rewrites;
}

/**
 * Ask whether to apply the plan. On a TTY this is an interactive y/N; in a
 * non-interactive shell it stays a dry run, says so, and returns null.
 */
function confirmCodemod(rewrites: number): boolean | null {
  if (Deno.stdin.isTerminal()) {
    return confirm(`  Rewrite these ${rewrites} import(s) to native denext?`);
  }
  console.log(
    "  Dry run — re-run with --write (or `denext migrate --yes`) to apply.\n",
  );
  return null;
}

type MigrateResult = Awaited<ReturnType<typeof migrateProject>>;

/** The dependency summary every migration prints. */
function reportDeps(r: MigrateResult): void {
  for (const f of r.wrote) console.log(`  Wrote ${f}`);
  console.log(
    `  - aliased to denext (${r.aliased.length}): ${r.aliased.join(", ") || "—"}`,
  );
  console.log(
    `  - npm passthrough (${r.passthrough.length}): ${r.passthrough.join(", ") || "—"}`,
  );
  console.log(
    `  - dropped (${r.dropped.length}): ${r.dropped.join(", ") || "—"}`,
  );
  if (r.flagged.length) {
    console.log(`  ⚠️  unsupported native deps: ${r.flagged.join(", ")}`);
  }
}

/** The vite.config build plugins migrate carried over (or left for review). */
function reportViteBuildPlugins(s: NonNullable<MigrateResult["spa"]>): void {
  if (s.assetsDir) {
    console.log(`    assets dir: /${s.assetsDir}/ (spa.assetsDir, Vite's build.assetsDir)`);
  }
  if (s.tanstackRouter) {
    console.log("    tanstack router: autoCodeSplitting carried over (spa.tanstackRouter)");
  }
  for (const e of s.viteEmitters ?? []) {
    console.log(`    vite emitter: ${e.name}() runs as a build step (viteEmitterPlugin)`);
  }
  for (const f of s.viteEmitterReview ?? []) console.log(`    ⚠ ${f.item}: ${f.reason}`);
}

/** What a SPA/CRA/generic migration wrote (mode "spa", optional desktop entry). */
function reportSpa(r: MigrateResult, desktop: boolean): void {
  const s = r.spa!;
  console.log(
    `  ▸ ${r.kind.toUpperCase()} detected — wrote denext.config.ts (mode: "spa").`,
  );
  console.log(
    `    entry ${s.entry} · title ${JSON.stringify(s.title)} · nodeModulesDir ${s.nodeModulesDir}`,
  );
  console.log(
    `    spa.env keys (${s.envKeys.length}): ${s.envKeys.join(", ") || "—"}`,
  );
  console.log(
    `    tailwind: ${s.tailwindInput ? `detected (${s.tailwindInput})` : "not detected"}` +
      (s.rootId ? ` · mount #${s.rootId}` : ""),
  );
  reportAppIcon(s.appIcon);
  reportViteBuildPlugins(s);
  if (!desktop) return;
  const proxyNote = s.proxy
    ? `proxy ${s.proxy.prefixes.join(",")} → ${s.proxy.target}`
    : "no backend proxy (pass --backend <url> [--proxy /api,/ws])";
  console.log(
    `    desktop: ${s.desktopWritten ? "wrote desktop.ts" : "desktop.ts exists"} · ${proxyNote}`,
  );
  if (s.proxyUnresolved) {
    console.log(
      `    ⚠ ${s.proxyUnresolved} builds its proxy in code, so its prefixes could not be read;` +
        " re-run with --proxy listing every backend prefix (e.g. --proxy /api,/ws)",
    );
  }
  console.log(
    s.desktopIcon
      ? "    icon: auto-detected (--icon wired) — override via `spa.desktop.icon`" +
        " in denext.config.ts, then rebuild"
      : "    icon: none (deno desktop default) — set `spa.desktop.icon` in" +
        " denext.config.ts, then re-run migrate to wire --icon",
  );
}

/** The app icon migrate found for `denext mobile assets` / `mobile build`, and where it went. */
function reportAppIcon(icon: AppIconReport | undefined): void {
  if (!icon) return;
  const where = icon.recorded
    ? " — recorded as `mobile.icon` in denext.config.ts"
    : icon.icon && icon.kind !== "config"
    ? " — denext.config.ts was kept, so set `mobile.icon` there to pin it"
    : "";
  const [first, ...rest] = icon.lines;
  console.log(`    ${first}${where}`);
  for (const line of rest) console.log(`      ${line}`);
}

/** What the Remix route-tree transform did. */
function reportRemix(m: NonNullable<MigrateResult["remix"]>): void {
  console.log(
    "  ▸ Remix detected — route tree transformed to run on the denext/remix runtime.",
  );
  console.log(
    `    routes converted: ${m.routesConverted}` +
      (m.rootConverted ? " · app/root.tsx → app/layout.tsx" : "") +
      ` · loaders: ${m.loaders}, actions: ${m.actions} (preserved & wired)`,
  );
  console.log(
    "    each route → a server wrapper + a client component + a server data module " +
      "(loader/action run on denext).",
  );
  if (m.entriesDeleted.length) {
    console.log(`    removed: ${m.entriesDeleted.join(", ")}`);
  }
  printReviewNotes(m.warnings, 12);
  console.log(
    "    `useLoaderData`/`useActionData`/`<Form>`/navigation map to denext primitives — " +
      "the app should run; review any notes above.",
  );
}

/** The lifecycle-script jail exceptions migrate wrote (or left to the user). */
function reportJailScripts(j: NonNullable<MigrateResult["jailScripts"]>): void {
  const [first, ...rest] = j.lines;
  const mark = j.action === "written" || j.action === "manual" ? "⚠️ " : "▸";
  console.log(`  ${mark} ${first}`);
  for (const line of rest) console.log(`      ${line}`);
}

/** The pnpm / Bun patches migrate carried into deno.json (or left for review). */
function reportPatches(p: NonNullable<MigrateResult["patches"]>): void {
  const [first, ...rest] = p.lines;
  const mark = p.action === "written" && p.review.length === 0 ? "▸" : "⚠️ ";
  console.log(`  ${mark} ${first}`);
  for (const line of rest) console.log(`      ${line}`);
}

/** The packages the app maps at another major than the local denext checkout (kept as the app's). */
function reportImportClashes(clashes: NonNullable<MigrateResult["importClashes"]>): void {
  console.log(
    "  ⚠️  The app maps packages the local denext checkout also imports, at another major; " +
      "the app's entry was kept (denext's would shadow the app's version):",
  );
  for (const c of clashes) console.log(`      ${describeClash(c)}`);
  console.log("      denext's modules load the app's version of these; check they still work.");
}

/** Up to `max` review notes (and a count of the rest); nothing when there are none. */
function printReviewNotes(warnings: string[], max: number): void {
  if (warnings.length === 0) return;
  console.log(`    ⚠️  review notes (${warnings.length}):`);
  for (const w of warnings.slice(0, max)) console.log(`      · ${w}`);
  if (warnings.length > max) {
    console.log(`      · …and ${warnings.length - max} more`);
  }
}

/** The pages/ router plugin wiring. */
function reportPagesRouter(r: MigrateResult): void {
  console.log(
    "  ▸ pages/ router detected — wired the @denext/pages-router plugin (added to deno.json).",
  );
  if (r.pagesConfigWritten) {
    console.log("    wrote denext.config.ts with `plugins: [pagesRouter()]`.");
  } else if (r.pagesConfigExists) {
    console.log(
      "    ⚠️  denext.config.ts already exists — add `pagesRouter()` from " +
        '"@denext/pages-router" to its `plugins` array.',
    );
  }
}

/** The app uses `effect` → migrate mapped @denext/effect; the plugin is written only when no denext.config.ts existed. */
function reportEffect(r: MigrateResult): void {
  console.log(
    "  ▸ effect detected — mapped @denext/effect (bridge for runEffect/effectHandler/DenextRequest).",
  );
  console.log(
    r.pagesConfigExists
      ? '    ⚠️  denext.config.ts already exists — add `effect()` from "@denext/effect" to its ' +
        "`plugins` array (pass your app Layer: `effect({ layer: AppLayer })`)."
      : "    wired the effect() plugin (empty layer) into denext.config.ts — add your app " +
        "Layer via `effect({ layer: AppLayer })`.",
  );
}

/** The Prisma rewiring (ESM/Deno client + the datasource's driver adapter). */
function reportPrisma(p: NonNullable<MigrateResult["prisma"]>): void {
  console.log(
    `  ▸ Prisma detected (${p.provider}) — wired to the ESM/Deno client` +
      (p.adapter ? ` + ${p.adapter} driver adapter` : "") + " (no native Rust engine).",
  );
  console.log(
    `    schema generator → prisma-client (deno) · ${p.refsRewritten.length} @prisma/client ` +
      `import(s) repointed · adapter injected in ${p.clientModules.length} module(s)` +
      (p.packageJsonEdited ? " · dropped @prisma/client+prisma from package.json" : ""),
  );
  if (p.toolingRewritten.length > 0) {
    console.log(
      `    seed + test tooling on the Deno client too: ${p.toolingRewritten.length} file(s)` +
        (p.seedTask ? ` · seed with \`denext task ${p.seedTask}\`` : ""),
    );
  }
  printReviewNotes(p.warnings, 8);
  console.log(
    `    ‼️  run \`denext task ${p.setupTask}\` ONCE (` +
      (p.adapter === "@prisma/adapter-better-sqlite3"
        ? "bundles the compat, installs"
        : "installs") +
      ", `prisma generate` + `migrate deploy` / `db push`) before `denext task build`/`dev`.",
  );
}

/** The `next-auth` wiring: the major, the v4 APIs and adapters found, and what to check. */
function reportNextAuth(n: NonNullable<MigrateResult["nextAuth"]>): void {
  const label = n.version === "v4" ? "NextAuth.js v4" : "Auth.js v5";
  console.log(
    `  ▸ ${label} detected — next-auth and its subpaths run on denext's shim (no edits).`,
  );
  if (n.v4Apis.length > 0) console.log(`    v4 APIs: ${n.v4Apis.join(", ")}`);
  if (n.adapters.length > 0) {
    console.log(`    adapters (from your dependencies): ${n.adapters.join(", ")}`);
  }
  printReviewNotes(n.notes, 4);
}

/** The next-auth and next-intl wiring, for the apps that use them. */
function reportIntlAndAuth(r: MigrateResult): void {
  if (r.nextAuth) reportNextAuth(r.nextAuth);
  if (r.nextIntl) reportNextIntl(r.nextIntl);
}

/** The next-intl request config: which root layouts migrate made import it. */
function reportNextIntl(n: NonNullable<MigrateResult["nextIntl"]>): void {
  if (n.requestConfig && n.wired.length > 0) {
    console.log(
      `  ▸ next-intl: ${n.wired.join(", ")} now import ${n.requestConfig} ` +
        "(what createNextIntlPlugin wires on Next.js).",
    );
  }
  printReviewNotes(n.notes, 4);
}

/** The Expo app config's static reading: where from, what it could not read. */
function reportExpoConfig(e: NonNullable<MigrateResult["expo"]>): void {
  console.log(
    `    app config: ${e.config.source ?? "none found"} (read statically — project code is ` +
      "never run)",
  );
  if (e.config.unresolved.length) {
    console.log(
      `    ⚠️  not statically readable (computed in code): ${e.config.unresolved.join(", ")}`,
    );
  }
  for (const note of e.config.notes) console.log(`    · ${note}`);
  if (e.generatedEntry) {
    console.log(
      `    wrote ${e.generatedEntry.path}: ` +
        (e.generatedEntry.kind === "expo-router"
          ? "expo-router's web entry, without Metro's runtime"
          : "Expo's default entry (expo/AppEntry) mounts ./App"),
    );
  }
  if (e.metro.extraModules.length) {
    console.log(
      `    ⚠️  ${e.metro.file} maps modules Metro alone provides (extraNodeModules): ` +
        `${e.metro.extraModules.join(", ")} — map each in deno.json "imports".`,
    );
  }
  if (e.metro.resolveRequest) {
    console.log(
      `    ⚠️  ${e.metro.file} sets a custom resolveRequest, which the denext build does not ` +
        'run: carry its redirects over as deno.json "imports".',
    );
  }
  if (e.expoRouter) {
    console.log(
      "    expo-router: React Native mode generates its route context from app/ (Metro's " +
        "require.context is not needed); routes, deep links and <Link> work as on Expo web.",
    );
  }
}

/** The `expo-*` shim status and the native-only packages. */
function reportExpoDeps(d: NonNullable<MigrateResult["expo"]>["deps"]): void {
  const shimmed = d.expo.filter((p) => p.status !== "none");
  const plain = d.expo.filter((p) => p.status === "none");
  console.log(
    `  ▸ expo-* packages (${d.expo.length}): ${shimmed.length} resolve to denext/expo shims` +
      (plain.length ? `; ${plain.length} resolve to the real package` : ""),
  );
  for (const p of shimmed) console.log(`      ${p.name.padEnd(24)} ${shimLine(p)}`);
  for (const p of plain) {
    console.log(
      `      ${p.name.padEnd(24)} ` +
        (p.advice
          ? `⚠️  no shim: ${p.advice}`
          : "no shim (the real package, which must have a web build)"),
    );
  }
  reportCommunityDeps(d.community);
  if (d.nativeOnly.length) {
    console.log(`  ⚠️  native-only packages, no web build (${d.nativeOnly.length}):`);
    for (const p of d.nativeOnly) console.log(`      ${p.name} — ${p.kind}`);
    console.log(
      "      Their native parts do not exist in a WebView: some load and do nothing (their JS " +
        "tolerates the missing module), others throw when used. Give each importing module a " +
        '.web.ts, or map the package to a web stub in deno.json "imports".',
    );
  }
  reportNativeSdks(d.nativeSdks);
  if (d.notInstalled.length) {
    console.log(`    not installed, so not classified: ${d.notInstalled.join(", ")}`);
  }
}

/** The native-only SDKs the native SDK recipes cover, each with what replaces it. */
function reportNativeSdks(sdks: NonNullable<MigrateResult["expo"]>["deps"]["nativeSdks"]): void {
  if (!sdks.length) return;
  console.log(`  ⚠️  native-only SDKs, no alias (${sdks.length}):`);
  for (const p of sdks) console.log(`      ${p.name} — ${p.advice}`);
}

/** How many omitted exports a status line names before it counts the rest. */
const NAMED_OMISSIONS = 6;

/** An `expo-*` shim's status line: the status, what it omits (by name), and its shimmed subpaths. */
function shimLine(p: NonNullable<MigrateResult["expo"]>["deps"]["expo"][number]): string {
  const named = p.omittedExports.slice(0, NAMED_OMISSIONS).join(", ");
  const more = p.omitted > NAMED_OMISSIONS ? `, +${p.omitted - NAMED_OMISSIONS} more` : "";
  const omitted = p.omitted ? ` (${p.omitted} export(s) not provided: ${named}${more})` : "";
  const subpaths = p.subpaths ? ` — shims for ${p.subpaths.join(", ")}; the rest is real` : "";
  return `${p.status}${omitted}${subpaths}`;
}

/** The community packages React Native mode replaces with denext implementations. */
function reportCommunityDeps(
  community: NonNullable<MigrateResult["expo"]>["deps"]["community"],
): void {
  if (community.length === 0) return;
  console.log(
    `  ▸ community packages React Native mode replaces (${community.length}; ` +
      '`reactNative: { aliases: { "<package>": false } }` keeps the real one):',
  );
  for (const p of community) {
    const omitted = p.omitted ? `, ${p.omitted} export(s) not provided` : "";
    console.log(`      ${p.name.padEnd(24)} → ${p.implementation} (${p.status}${omitted})`);
  }
}

/** An Expo app's next steps (with --enable-capacitor, the install and `cap add` are its steps). */
function expoNextSteps(e: NonNullable<MigrateResult["expo"]>, capacitor: boolean): string[] {
  if (e.capacitor.skipped) {
    return [
      ...(e.missingPackages.length ? [`install ${e.missingPackages.join(" ")}`] : []),
      "keep building native iOS/Android with Expo Prebuild / EAS; run web with `denext task dev`",
    ];
  }
  return [
    ...(e.missingPackages.length ? [`install ${e.missingPackages.join(" ")}`] : []),
    ...(capacitor ? [] : [
      "install @capacitor/core @capacitor/cli @capacitor/ios @capacitor/android (^8)",
      "deno task export && npx --no cap add ios && npx --no cap add android",
    ]),
    ...(e.mobile.command ? [e.mobile.command] : []),
  ];
}

/** Who owns `ios/` / `android/`: Expo's tooling, the Capacitor shell, or (a problem) both. */
function reportNativeLayout(e: NonNullable<MigrateResult["expo"]>): void {
  const { capacitor, signals, shared } = e.nativeLayout;
  console.log(`    native folders: ${describeNativeLayout(e.prebuildFolders, capacitor)}`);
  if (capacitor.ios !== "ios" && signals.length) {
    console.log(
      `      (${signals.join(", ")}: ios/ and android/ stay Expo's for expo prebuild, ` +
        "expo run, the dev client and EAS)",
    );
  }
  if (shared.length) {
    console.log(
      `    ⚠️  ${shared.map((f) => `${f}/`).join(" and ")}: Expo's native project, which the ` +
        "kept Capacitor config also names — set ios.path / android.path to capacitor/ios and " +
        "capacitor/android before `npx cap add`.",
    );
  }
}

/** Print numbered Expo next steps. */
function printExpoNextSteps(e: NonNullable<MigrateResult["expo"]>, capacitor: boolean): void {
  const steps = expoNextSteps(e, capacitor);
  console.log("    next steps:");
  steps.forEach((step, i) => console.log(`      ${i + 1}. ${step}`));
}

/** The Capacitor shell and the next steps. */
function reportExpoShell(e: NonNullable<MigrateResult["expo"]>, capacitor: boolean): void {
  const c = e.capacitor;
  if (c.skipped) {
    console.log(
      "  ▸ Native coexistence (--keep-native): ios/ and android/ stay Expo's (Expo Prebuild / " +
        "EAS); skipped capacitor.config.ts.",
    );
    printExpoNextSteps(e, capacitor);
    return;
  }
  console.log(
    `  ▸ Capacitor shell: ${c.configWritten ? "wrote" : "kept"} capacitor.config.ts — appId ` +
      `${c.appId}${c.placeholderId ? " (placeholder: set it)" : ""} · appName ` +
      JSON.stringify(c.appName),
  );
  reportNativeLayout(e);
  printExpoNextSteps(e, capacitor);
  for (const c2 of e.mobile.capabilities) console.log(`         · ${c2.capability}: ${c2.because}`);
  const plist = Object.entries(e.mobile.manualPlist);
  if (plist.length) {
    console.log(
      "    the app's iOS usage strings — `mobile add app-config` writes them into " +
        `${e.nativeLayout.capacitor.ios}/App/App/Info.plist (each only when the key is ` +
        "absent; a computed one by hand):",
    );
    for (const [k, v] of plist) {
      console.log(`      ${k} = ${v === null ? "(computed in code)" : JSON.stringify(v)}`);
    }
  }
  if (e.mobile.manualPermissions.length) {
    console.log(
      "    Android permissions `mobile add app-config` declares in AndroidManifest.xml: " +
        e.mobile.manualPermissions.join(", "),
    );
  }
  e.mobile.manualLinks.forEach((item) => console.log(`    ${item}`));
  for (const { plugin, note } of e.mobile.unmappedPlugins) {
    console.log(`    config plugin ${plugin}: ${note}`);
  }
  if (e.tailwindInput) {
    console.log(
      `    Tailwind (${e.tailwindInput}): compile it with \`tailwind: { input, output }\`; ` +
        "uniwind runs built in (set reactNative.uniwind.extraThemes, run `uniwind " +
        "generate-artifacts`), NativeWind needs the guide's recipe.",
    );
  }
}

/** What an Expo migration wrote and found. */
function reportExpo(r: MigrateResult): void {
  const s = r.spa!;
  const e = r.expo!;
  console.log(
    '  ▸ Expo app detected — wrote denext.config.ts (mode: "spa", reactNative: true).',
  );
  console.log(
    `    entry ${s.entry} · title ${JSON.stringify(s.title)} · nodeModulesDir ${s.nodeModulesDir}`,
  );
  reportExpoConfig(e);
  reportAppIcon(s.appIcon);
  reportExpoDesktop(e.desktopPackages);
  reportExpoDeps(e.deps);
  reportExpoShell(e, r.capacitor !== undefined);
}

/** The React Native desktop package(s) the app's `react-native` imports resolve as. */
function reportExpoDesktop(packages: readonly string[]): void {
  if (packages.length === 1) {
    console.log(
      `  ▸ ${packages[0]}: reactNative.desktopPackage resolves the app's \`react-native\` ` +
        "imports as it (as Metro does), so its View props and additions resolve.",
    );
  } else if (packages.length > 1) {
    console.log(
      `  ▸ ${packages.join(" and ")}: pick one as reactNative.desktopPackage in ` +
        "denext.config.ts (commented there) for the app's `react-native` imports.",
    );
  }
}

/** A TanStack Start app's section: the plugin wiring and the Start options carried over. */
function reportTanstackStart(r: MigrateResult): void {
  const t = r.tanstackStart;
  if (!t) return;
  console.log("  ▸ TanStack Start detected — wired the @denext/tanstack-start plugin.");
  if (r.pagesConfigWritten) {
    const carried = t.carried.map((o) => o.key);
    console.log(
      "    wrote denext.config.ts with `plugins: [tanstackStart()]`" +
        (carried.length ? ` (from ${t.file}: ${carried.join(", ")}).` : "."),
    );
  } else {
    console.log(
      "    ⚠️  denext.config.ts already exists — add `tanstackStart()` from " +
        '"@denext/tanstack-start" to its `plugins` array (and `compatibilityMode: true`).',
    );
  }
  for (const d of t.dropped) console.log(`    ⚠️  ${t.file}: ${d.key} not carried — ${d.note}`);
  for (const note of t.notes) console.log(`    ⚠️  ${note}`);
}

/** What the Fresh migration generated, and what it left to the user. */
function reportFresh(m: NonNullable<MigrateResult["fresh"]>): void {
  console.log(
    `  ▸ Fresh ${m.version}.x detected — app/ and middleware.ts generated around routes/ ` +
      "(run by denext/fresh/server).",
  );
  console.log(
    `    pages: ${m.pages} · handler routes: ${m.handlers} · layouts: ${m.layouts} · ` +
      `middleware: ${m.middlewares} · islands marked "use client": ${m.islands}`,
  );
  if (m.tailwind) {
    console.log(`    tailwind: ${m.tailwind.input} → ${m.tailwind.output} (denext.config.ts)`);
  }
  if (m.wontMigrate.length) {
    console.log(`    ✗ won't migrate (${m.wontMigrate.length}):`);
    for (const f of m.wontMigrate) console.log(`      · ${f.item}: ${f.reason}`);
  }
  printReviewNotes(m.review.map((f) => `${f.item}: ${f.reason}`), 20);
}

/** What the Lustre migration generated, and what it left to the user. */
function reportLustre(m: NonNullable<MigrateResult["lustre"]>): void {
  console.log(
    `  ▸ Lustre app "${m.package}" — gleam() compiles it; app/page.tsx runs ${m.entry}'s main ` +
      `on ${m.selector}.`,
  );
  if (m.staticMoved) console.log(`    priv/static/ → public/: ${m.staticMoved} file(s)`);
  if (m.wontMigrate.length) {
    console.log(`    ✗ won't migrate (${m.wontMigrate.length}):`);
    for (const f of m.wontMigrate) console.log(`      · ${f.item}: ${f.reason}`);
  }
  printReviewNotes(m.review.map((f) => `${f.item}: ${f.reason}`), 20);
}

/** What the Preact migration found: the tooling, the routers, and the findings. */
function reportPreact(m: NonNullable<MigrateResult["preact"]>): void {
  const routers = m.routers.length ? ` · routers: ${m.routers.join(", ")}` : "";
  console.log(`  ▸ Preact (${m.tooling}) — SPA mode with Preact mapped to denext${routers}.`);
  if (m.wontMigrate.length) {
    console.log(`    ✗ won't migrate (${m.wontMigrate.length}):`);
    for (const f of m.wontMigrate) console.log(`      · ${f.item}: ${f.reason}`);
  }
  printReviewNotes(m.review.map((f) => `${f.item}: ${f.reason}`), 20);
}

/** The framework-specific section of the report, if any. */
function reportFramework(r: MigrateResult, desktop: boolean): void {
  if (r.preact) reportPreact(r.preact);
  if (r.kind === "fresh" && r.fresh) {
    reportFresh(r.fresh);
  } else if (r.kind === "lustre" && r.lustre) {
    reportLustre(r.lustre);
  } else if (r.kind === "expo" && r.expo) {
    reportExpo(r);
  } else if (
    (r.kind === "spa" || r.kind === "cra" || r.kind === "generic" || r.kind === "preact") && r.spa
  ) {
    reportSpa(r, desktop);
  } else if (r.kind === "remix" && r.remix) {
    reportRemix(r.remix);
  } else if (r.kind === "remix" && r.loadContext) {
    console.log(
      "  ▸ React Router — the custom server's getLoadContext → load-context.ts " +
        "(registered by instrumentation.ts).",
    );
    printReviewNotes(r.loadContext.warnings, 12);
  } else if (r.pagesRouter) {
    reportPagesRouter(r);
  }
}

/**
 * How the app's source is left: a Fresh app's modules resolve through the alias map as they are;
 * any other app's imports are rewritten to native denext with `--codemod`.
 */
async function reportSourceNote(
  r: MigrateResult,
  target: string,
  codemod: boolean,
  yes: boolean,
): Promise<void> {
  if (r.kind === "lustre") {
    console.log("\n  Gleam source unchanged: the gleam() plugin compiles it as it is.");
  } else if (r.kind === "fresh" || r.kind === "preact") {
    console.log(
      `\n  ${r.kind === "fresh" ? "Fresh modules" : "Source"} unchanged: \`preact\` and ` +
        "`@preact/signals` imports resolve to denext through deno.json.",
    );
  } else if (codemod) {
    console.log("\n  Rewriting source imports to native denext:\n");
    await applyCodemod(target, yes);
  } else {
    console.log(
      "\n  Source unchanged (imports resolve via the alias map). " +
        "Run `denext migrate --codemod` to rewrite to native denext.",
    );
  }
}

/** The migration options the parsed flags select. */
function migrateOptions(ctx: CommandContext): MigrateOptions {
  const proxyCsv = ctx.flags.proxy as string | undefined;
  return {
    desktop: ctx.flags.desktop === true,
    codemod: ctx.flags.codemod === true,
    backend: ctx.flags.backend as string | undefined,
    from: ctx.flags.from as string | undefined,
    proxyPrefixes: proxyCsv ? proxyCsv.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    denextLocalPath: ctx.flags["denext-local-path"] as string | undefined,
    capacitor: ctx.flags["enable-capacitor"] === true,
    appId: ctx.flags["app-id"] as string | undefined,
    platforms: listFlag(ctx.flags.platform),
    capacitorDir: ctx.flags["capacitor-dir"] as string | undefined,
    keepNative: ctx.flags["keep-native"] === true,
    prismaAdapter: prismaAdapterFlag(ctx.flags["prisma-adapter"]),
  };
}

/** `--prisma-adapter`: `auto` (absent), `deno-sql` or `npm`. */
function prismaAdapterFlag(value: unknown): MigrateOptions["prismaAdapter"] {
  if (value === undefined || value === "auto" || value === "deno-sql" || value === "npm") {
    return value;
  }
  throw new Error(`--prisma-adapter must be auto, deno-sql or npm (got ${JSON.stringify(value)})`);
}

/** A comma-separated list flag (`--platform ios,android`), undefined when absent. */
function listFlag(value: string | number | boolean | undefined): string[] | undefined {
  if (typeof value !== "string") return undefined;
  const items = value.split(",").map((v) => v.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

/** The Capacitor target: the config, the review items (printed before the steps run). */
function reportCapacitor(c: CapacitorMigrateInfo): void {
  const config = c.configWritten
    ? "wrote capacitor.config.ts"
    : `kept ${c.existingConfig ?? "capacitor.config.ts"}`;
  console.log(
    `  ▸ Capacitor: ${config} — appId ${c.appId} (${c.appIdSource}) · appName ` +
      `${JSON.stringify(c.appName)} · webDir ${c.webDir}`,
  );
  console.log(
    "    tasks: mobile:sync · mobile:ios · mobile:android · mobile:build:ios · " +
      "mobile:build:android",
  );
  if (c.review.length) {
    console.log(`    ⚠️  review (${c.review.length}):`);
    for (const f of c.review) console.log(`      · ${f.item}: ${f.reason}`);
  }
}

/** What running the Capacitor steps did, and what is left to run by hand. */
function reportCapacitorSteps(outcome: CapacitorStepsOutcome): void {
  for (const line of outcome.ran) console.log(`    ran: ${line}`);
  if (outcome.failed) {
    const { code, line, reason } = outcome.failed;
    console.log(`    ✗ failed (${reason ?? `exit ${code}`}): ${line}`);
  }
  if (outcome.pending.length) {
    console.log("    still to run:");
    for (const p of outcome.pending) console.log(`      ${p.line}    # ${p.reason}`);
  }
}

/**
 * Whether migrate may run the Capacitor steps, each of which runs the project's own code (its
 * package manager's hooks, its build, its Capacitor config): `--yes`, or a confirmed prompt on
 * an interactive human run. A `--json` run never prompts, so it needs `--yes`.
 */
function allowCapacitorProjectCode(
  info: CapacitorMigrateInfo,
  yes: boolean,
  json: boolean,
): boolean {
  if (yes) return true;
  const runnable = info.steps.filter((s) => !s.skip);
  if (runnable.length === 0 || json || !Deno.stdin.isTerminal()) return false;
  console.log("\n  These steps run the project's own code:");
  for (const s of runnable) console.log(`    ${s.line}    # ${s.projectCode}`);
  return confirm("  Run them now? Only do this for a project you trust.");
}

/** Run the Capacitor steps (human mode prints as it goes; JSON mode returns the outcome). */
async function capacitorSteps(
  r: MigrateResult,
  run: CommandRunner,
  json: boolean,
  yes: boolean,
): Promise<CapacitorStepsOutcome | undefined> {
  if (!r.capacitor) {
    if (r.capacitorSkipped && !json) {
      console.log(`  ⚠️  --enable-capacitor not applied: ${r.capacitorSkipped}`);
    }
    return undefined;
  }
  if (!json) reportCapacitor(r.capacitor);
  const allowProjectCode = allowCapacitorProjectCode(r.capacitor, yes, json);
  const outcome = await runCapacitorSteps(r.capacitor.steps, run, { allowProjectCode });
  if (!json) reportCapacitorSteps(outcome);
  return outcome;
}

/** Print a list of findings under a heading (nothing when empty). */
function printFindings(heading: string, list: MigrateFinding[]): void {
  if (list.length === 0) return;
  console.log(`\n  ${heading} (${list.length}):`);
  for (const f of list) console.log(`    · ${f.item}: ${f.reason}`);
}

/** The commands a check says migrate would run (nothing when there are none). */
function printCommands(commands: string[]): void {
  if (commands.length === 0) return;
  console.log(`\n  would run (${commands.length}):`);
  for (const line of commands) console.log(`    ${line}`);
}

/** The human-readable `migrate --check` report. */
function printCheck(report: MigrateCheckReport): void {
  console.log(`\n  denext migrate --check  ▸  ${report.target}\n`);
  if (report.verdict === "blocked") {
    console.log(`  ✗ blocked: ${report.error}\n`);
    return;
  }
  console.log(`  source: ${report.source}`);
  console.log(`\n  would change (${report.changes.length}):`);
  for (const c of report.changes) {
    console.log(`    ${c.action.padEnd(6)} ${c.path}${c.from ? `  (from ${c.from})` : ""}`);
  }
  printCommands(report.commands ?? []);
  const d = report.dependencies!;
  console.log(
    `\n  dependencies: ${d.aliased.length} aliased to denext · ${d.passthrough.length} npm ` +
      `passthrough · ${d.dropped.length} dropped · ${d.flagged.length} unsupported`,
  );
  if (report.appIcon) {
    console.log("\n  app icon (for `denext mobile assets` / `mobile build`):");
    for (const line of report.appIcon.lines) console.log(`    ${line}`);
  }
  printFindings("won't migrate", report.wontMigrate);
  printFindings("review", report.review);
  const verdict = report.verdict === "ready"
    ? "ready: nothing is left to do by hand"
    : "ready with findings: the migration runs; review the items above";
  console.log(`\n  verdict: ${verdict}`);
  console.log(`  Nothing was written. To migrate: ${report.command}\n`);
}

/** Why a Remix app's `--check --codemod` plan names files at their pre-migration paths. */
const REMIX_CODEMOD_NOTE = "the codemod plan lists files at their current paths; migrate " +
  "first moves the Remix route modules, and the real run rewrites them at their new paths";

/**
 * `migrate --check`: run the migration as a dry run and report it. Exits 1 when the migration
 * would fail. With `--codemod`, the source-import rewrite plan is reported too (dry run).
 */
async function runCheck(
  target: string,
  options: MigrateOptions,
  json: boolean,
  codemod: boolean,
  eligible?: EligibleOptions,
): Promise<void> {
  const report = await checkMigration(target, options, eligible ?? true);
  const plan = codemod && report.verdict !== "blocked" ? await runCodemod(target) : undefined;
  // The codemod plan reads the tree as it is now; a Remix migration first moves and rewrites
  // the route modules, so its paths are the pre-migration ones (the real run rewrites the moved
  // files at their new paths).
  const codemodNote = plan && report.source === "remix" ? REMIX_CODEMOD_NOTE : undefined;
  if (json) console.log(JSON.stringify(checkJson(report, plan, codemodNote), null, 2));
  else {
    printCheck(report);
    if (plan) printCheckCodemod(plan, codemodNote);
  }
  if (report.verdict === "blocked") Deno.exit(1);
}

/** The `--check --json` document: the report, plus the codemod plan (and note) with --codemod. */
function checkJson(
  report: MigrateCheckReport,
  plan: Awaited<ReturnType<typeof runCodemod>> | undefined,
  note: string | undefined,
): unknown {
  if (!plan) return report;
  return { ...report, codemod: plan, ...(note ? { codemodNote: note } : {}) };
}

/** The `--check --codemod` plan in the human report, with the Remix note when there is one. */
function printCheckCodemod(
  plan: Awaited<ReturnType<typeof runCodemod>>,
  note: string | undefined,
): void {
  console.log("  With --codemod, these source imports would be rewritten:\n");
  printCodemodPlan(plan);
  if (note) console.log(`\n  Note: ${note}`);
  console.log("");
}

/**
 * Run a planned command with the terminal attached, resolving its exit code. `toStderr` sends
 * its stdout to stderr, so `migrate --json` keeps stdout for the JSON document. A command's
 * `env` is added to the inherited environment.
 */
export function terminalRunner(toStderr: boolean): CommandRunner {
  return async ({ cmd, args, cwd, env }) => {
    const child = new Deno.Command(cmd, {
      args: [...args],
      cwd,
      ...(env ? { env: { ...env } } : {}),
      stdin: "inherit",
      stdout: toStderr ? "piped" : "inherit",
      stderr: "inherit",
    }).spawn();
    if (toStderr) await child.stdout.pipeTo(Deno.stderr.writable, { preventClose: true });
    const { code } = await child.status;
    return { code };
  };
}

/**
 * The `migrate` command. `run` runs the commands `--enable-capacitor` plans (the package
 * install, the export and `npx cap add`) once the user opted in to running the project's own
 * code; tests pass a recorder. By default they run with the terminal attached.
 */
export function createMigrateCommand(
  run?: CommandRunner,
  eligible?: EligibleOptions,
): CommandSpec {
  return {
    ...commandMeta("migrate"),
    run: async (ctx: CommandContext) => {
      const target = resolve(ctx.global.cwd ?? ctx.positionals[0] ?? ".");
      const json = ctx.global.json;
      const options = migrateOptions(ctx);
      if (ctx.flags.check === true) {
        await runCheck(target, options, json === true, ctx.flags.codemod === true, eligible);
        return;
      }
      if (!json) console.log(`\n  denext migrate  ▸  ${target}\n`);
      const desktop = options.desktop === true;
      // Check `minimumDependencyAge` pin eligibility BEFORE mutating any files on disk.
      const preflight = await preflightEligiblePins(target, options, eligible);
      const r = await migrateProject(target, options);
      await applyEligiblePins(target, r, preflight, json === true);
      if (json) {
        // Machine-readable: the result object only (no banner, no prompts). `--codemod`
        // applies with `--yes`, else reports its plan as a dry run. The Capacitor steps'
        // output goes to the terminal; their outcome is in the JSON.
        const capacitorRun = await capacitorSteps(
          r,
          run ?? terminalRunner(true),
          true,
          ctx.flags.yes === true,
        );
        const codemod = ctx.flags.codemod === true
          ? await runCodemod(target, { write: ctx.flags.yes === true })
          : undefined;
        console.log(JSON.stringify({ target, ...r, capacitorRun, codemod }, null, 2));
        return;
      }
      reportDeps(r);
      reportFramework(r, desktop);
      reportTanstackStart(r);
      if (r.effect) reportEffect(r);
      if (r.prisma) reportPrisma(r.prisma);
      reportIntlAndAuth(r);
      if (r.jailScripts) reportJailScripts(r.jailScripts);
      if (r.patches) reportPatches(r.patches);
      if (r.importClashes) reportImportClashes(r.importClashes);
      await capacitorSteps(r, run ?? terminalRunner(false), false, ctx.flags.yes === true);

      if (r.denoJsonExists) {
        console.log(
          "\n  ⚠️  deno.json already exists (hand-authored) — left untouched. Merge the " +
            "generated import map + tasks into it by hand, or remove it and re-run migrate.",
        );
      }

      // Migrate creates config files only. Source rewriting is opt-in via `--codemod`
      // (imports otherwise resolve through the generated alias map).
      await reportSourceNote(r, target, ctx.flags.codemod === true, ctx.flags.yes === true);
      console.log(
        "  Next: `denext install` (or ensure node_modules), then `denext task dev`.\n",
      );
    },
  };
}

/**
 * Check `@denext/*` pin eligibility against Deno's dependency-age hold via an in-memory dry run
 * BEFORE any files are written or moved on disk.
 */
async function preflightEligiblePins(
  target: string,
  options: MigrateOptions,
  eligible?: EligibleOptions,
): Promise<EligibleOutcome | null> {
  if (options.denextLocalPath) return null;
  const dry = await dryRunMigration(target, () => migrateProject(target, options));
  if (dry.result.denoJsonExists) return null;
  const planned = dry.changes.find((c) =>
    (c.path === "deno.json" || c.path === "deno.jsonc") && c.content !== undefined
  );
  if (!planned?.content) return null;
  const out = await pinEligible(planned.content, target, eligible);
  if (!out.ok) {
    console.error(`denext migrate: ${out.error}`);
    Deno.exit(1);
  }
  return out;
}

/**
 * Apply the preflighted `@denext/*` pin adjustments to the newly written `deno.json` /
 * `deno.jsonc` and print any hold notes.
 */
async function applyEligiblePins(
  target: string,
  r: MigrateResult,
  preflight: EligibleOutcome | null,
  json: boolean,
): Promise<void> {
  if (!preflight) return;
  const path = r.wrote.find((p) =>
    dirname(p) === target && (basename(p) === "deno.json" || basename(p) === "deno.jsonc")
  );
  if (path && !r.denoJsonExists && preflight.steps.length > 0) {
    const before = await Deno.readTextFile(path);
    const next = applyUpgrade(before, preflight.steps);
    if (next !== before) await Deno.writeTextFile(path, next);
  }
  const print = json ? console.error : console.log;
  for (const note of preflight.notes) print(`  ${note}\n`);
}

export const migrateCommand: CommandSpec = createMigrateCommand();

export const codemodCommand: CommandSpec = {
  ...commandMeta("codemod"),
  run: async (ctx) => {
    // The source-rewrite half of `migrate`, standalone (advanced). `--write` applies
    // without a prompt (CI); otherwise it confirms interactively.
    const target = resolve(ctx.global.cwd ?? ctx.positionals[0] ?? ".");
    console.log(`\n  denext codemod  ▸  ${target}\n`);
    await applyCodemod(target, ctx.flags.write === true);
  },
};
