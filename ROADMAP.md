# denext — Roadmap

> Status: internal engineering tracker. **This file lists only work that still needs doing.**
> What shipped is in [CHANGELOG.md](./CHANGELOG.md); what denext can't or won't do is in
> [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md); the standing guardrails and the security
> policy are in [POLICIES.md](./POLICIES.md). A shipped item is deleted, not annotated.
>
> The current release is denext **5.1.0** (on runtime `3.0.0-denext.52`); 5.x patch and minor
> releases are cut from `development`, and what each one added is in the changelog.
>
> Two parts: **Post-5.1: hardware, device, and credentials checks** lists manual verification work
> that still awaits physical devices, hardware, or production credentials (each already noted in
> [KNOWN-LIMITATIONS.md](./KNOWN-LIMITATIONS.md)); **5.x** lists planned engineering work grouped
> by area.

# Post-5.1: hardware, device, and credentials checks

- **A Windows Hello passkey ceremony in the release checks:** the Windows test machine is a
  Windows Server VM with no TPM, so the live create + sign-in with Windows Hello was skipped.
  Add a vTPM Windows 11 VM (or a Windows 11 PC) and run the CONTRIBUTING manual check.
- **Clerk on Windows and Linux against a production instance:** the redirect carries a per-flow
  `?denext_nonce=…`, which a development instance accepts against the allowed `myapp://app/`.
  Confirm with one real sign-in that a production instance's native redirect allowlist matches it
  too (an exact match would fail the sign-in closed).
- **Android on a real device.** Every Android half (`denext/mobile`, the `denext mobile add`
  generators, React Native mode's shell-backed APIs, `mobile dev`, the storage plugin,
  `NativeViewSlot`'s `scrollPassthrough`) is compiled and unit-tested only, and the OTA plugin's
  Android templates are compiled and run in CI against JDK stand-ins for Android and Capacitor
  (`tests/ota-reverify.test.ts`), not built with Gradle there. The emulator comparison has Capacitor
  missing vsync on 67–70% of fling frames against React Native's 25–28%; run on a device (a device
  farm is an option). No Android parity claim before that.
- **iPhone validation still to run:** the bottom safe-area inset and the example's button-row
  layout, biometrics with Face ID enrolled, native social login, a sandbox purchase, Sentry,
  background tasks and location, native modules, context menus, `<SystemIcon>`, font scale, bold
  text and grayscale (iOS and Android), the stacks' focus move under VoiceOver / TalkBack, the
  maps / video / symbols wiring of the Expo and community packages, and a migrated React Native
  app larger than `examples/expo-app` (a large real-world one).
- **The Expo SDK plugins on a device (iPhone and Android):** `DenextCalendar` (attendees, an
  event by id, one occurrence's changes and time zone, the event viewer and editor),
  `DenextContacts` (containers, change events, Android's full updates), `DenextPrint` (HTML to
  PDF, the printer picker, printing to a picked printer) and `DenextBrightness` (Android's system
  brightness and the `WRITE_SETTINGS` screen, iOS's change events) are compiled and type-checked
  only, Android's split of a repeating event from one occurrence on (`futureEvents` with
  `instanceStartDate`) included.
- **On a device:** encrypted key-value stores (`denext mobile add storage --encrypted`: SQLCipher
  linked into the iOS and Android builds, a store moved out of the plain database, its key in the
  Keychain / Keystore) and `PRAGMA key` through `@capacitor-community/sqlite`, background file
  transfers (`denext mobile add file-transfer`: a download that
  finishes with the app suspended or terminated, a pause and a resume, Android's WorkManager runs),
  background audio with the lock-screen / notification controls
  (`denext mobile add background-audio`: playback with the app backgrounded and the phone locked,
  the controls reaching the page, the Android foreground service), and `pickMedia`'s
  multi-select and video picks, on an iPhone and an Android phone; React Native Skia with
  Reanimated and inside the Capacitor shell's WebViews.
- **Signing the CLI and `denort`:** the workflow steps exist and warn without secrets; they wait on
  an Authenticode certificate.

# 5.x

## Deno Desktop

- **`requireBiometric` on Deno Desktop:** the desktop keychain items have no biometric access
  control, so the gate is in the page there; it needs a runtime capability (macOS
  `SecAccessControl`, Windows Hello) in the Brainwires/deno fork (and a person at Touch ID / Hello;
  the gap is in `KNOWN-LIMITATIONS.md`).
- **Native bindings** (`denext desktop add native`): new feature, proposal first.
- **The AppImage non-exchange swap fallback window** (a documented low-priority risk).

## Mobile and React Native

- **Profiling the WebView list on a device** (layers, `content-visibility`) if the Android fling gap
  holds once measured on hardware.
- **List numbers:** the scroll-bench's emulator and iPhone runs, published in `/docs/lists` (the
  docs currently have SSR and desktop numbers only).
- **Capabilities:** a notification service extension and badges.
- **A device check of the OTA isa-swap runtime.**

## Backend (`@denext/backend`)

- **`@prisma/adapter-mssql` against a live SQL Server** (or a CI service container): test gap on an
  adapter that is wired and unit-tested.

## Build toolchain: waiting on `deno bundle`

esbuild's plugin API (vendored, running the toolchain's esbuild binary — no longer `npm:esbuild`)
stays at build time because `deno bundle` exposes no plugin surface. The
next-compat and SPA-compat builds and the unbundled dev loop's dependency pre-bundle must
rewrite imports inside `node_modules` (the "two Reacts" fix) and run about 20 transforms
(`?url` assets, CSS shims, MDX, `use cache`, Node-builtin stubs, `import.meta.env`, pnpm
`catalog:`, Prisma externals, `jsr:` loading). The native App Router path already builds with
`deno bundle`, and where `deno bundle --define` exists (denext's Deno toolchain from runtime
`3.0.0-rc.1`, the only Deno denext 5.x bundles on) it defines the class-component gate and the
`features` map. No Deno has the hook below yet.

- **When `deno bundle` gets a resolver / loader plugin API** (no committed upstream issue yet):
  port `appResolverPlugin` / `denextRuntimePlugin` first, then the transforms one hook at a time;
  the compat e2es (`tests/e2e/next-compat-*`, `spa-compat`, `unbundled-*`) are the gate.

## Server and CLI features

- **Runtime `tsgo` check/LSP 7.1 stable pin:** `src/ts/program-api.ts` already runs on TypeScript
  7.1.2, and `7.1.2` stable is published on npm; moving `Brainwires/deno`'s bundled `tsgo` (`7.0.2`)
  and `tsgo-lsp` (`7.1.0-beta`) in `cli/tsc/typescript_pins.json` to 7.1 stable and re-pinning the
  runtime remains for 5.x.
- **`expo-app`'s `decode-uri-component` highs** (example only; waits on Expo SDK 58).

## Runtime fork

- **Kernel enforcement of permissions (`--kernel-sandbox=auto` default flip):** `--kernel-sandbox=warn |
  enforce | broker` ships in the runtime; flipping the `auto` default to enforce automatically awaits
  settling the remaining `stage-r3`/`stage-r4` CLI/compiled preconditions in 5.x.
- **V8 cadence:** the next major (16.0) and patch bumps, once the Extended Stable line exists.
- **CEF bump cadence:** recurring Chromium/CEF bumps after 5.1.
- **Bit-level reproducible runtime builds** (floating setup-deno / brew / apt, rust-cache on tags).
- **Node compatibility, continuing:** after `3.0.0-denext.52`'s Node v26.15.1 parity work, the
  remaining long tail covers the ES-module compile cache (CommonJS's landed in `3.0.0-denext.10`),
  remaining `module.register()` edge cases (`--eval` parentURL, `data:` `import.meta.resolve`, CJS
  hook source maps), TLS PSK (unsupported in rustls), `fs.promises.watch` `maxQueue` enforcement,
  and future Node releases.
- **Upstream carries:** the npm side-effects cache and native image operations (seeded `node:crypto`
  under `--seed` and the `deno compile` `--` warning landed in runtime `3.0.0-denext.10`).
- **Jest cross-realm rows, the Windows `cmd.exe` branch, and remaining Linux/macOS-only enabled
  `node_compat` tests awaiting Windows verification** (plus replacing inherited upstream failure-text
  reason strings in `tests/node_compat/config.jsonc`).
