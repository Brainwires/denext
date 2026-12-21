// The maintainers' side of the signed revoked-runtimes list (src/build/runtime-revocations.ts):
//
//   deno task revocations keygen [--slot active|backup|pqc-active|pqc-backup]
//       [--algorithm ecdsa-p256|ml-dsa-65|slh-dsa-sha2-128s|...] [--force]
//       a new key pair: the private key goes straight into the login keychain (a generic password,
//       service `denext-runtime-revocations`, account = the slot) and is never printed or written
//       to disk; the public key is printed, to paste into its slot in
//       src/build/runtime-revocation-keys.ts (ECDSA P-256 for active/backup; ML-DSA-65 / SLH-DSA
//       for pqc-active/pqc-backup)
//   deno task revocations init [--no-publish]           the first list (nothing revoked)
//   deno task revocations add --component cli|desktop --version <v> --reason <text>
//       [--targets <triple,…>] [--advisory <https url>] [--fixed-in <text>] [--no-publish]
//   deno task revocations sign <entries.json> [--no-publish] [--skip-published-check]
//       [--allow-unrevoke]
//       sign a whole list from an entries file (security/runtime-revocations.json is the one in
//       the repository): the entries are put in canonical form first, what they do to the
//       checked-out pins is printed, and a published entry the file leaves out is refused (it
//       would be un-revoked) unless --allow-unrevoke; a published list that can't be read or
//       verified is refused too, as nothing then shows what the file leaves out, unless
//       --skip-published-check. Each flag allows only its own case (one never implies the
//       other); a bare --force is refused, naming both
//   deno task revocations canonical <entries.json> [--check]
//       rewrite an entries file in canonical form (fields in a fixed order, targets sorted,
//       entries by component then newest version first); --check only refuses one that isn't
//   deno task revocations resign [--if-due] [--no-publish]     fresh expiry + sequence, same entries
//   deno task revocations revoke-channel-key <spki sha256 hex> | --key <base64 spki> [--no-publish]
//       withdraw a runtime channel signing key (src/build/runtime-channel.ts): the published list
//       plus the key's id in `revokedChannelKeys`; every denext then ignores an index only that key
//       signs. Record it in security/runtime-revocations.json as well, so `sign` keeps it
//   deno task revocations verify [<file>]               a file, or the published copies
//   deno task revocations expiry                        warn when the published list expires
//       within 10 days, has expired or can't be read (`deno task release` step 0b runs the same)
//   deno task revocations publish <file>                upload a signed list
//   deno task revocations floor [--file <keys module>]  raise the compiled-in minimum sequence
//       (RUNTIME_REVOCATION_MIN_SEQUENCE in src/build/runtime-revocation-keys.ts) to the published
//       list's: `deno task release` runs it before the release commit, so every release refuses
//       any list older than the one current when it was cut
//
// Every signing command takes the key from the keychain (`security find-generic-password -w`),
// signs a payload with a fresh `issuedAt`, a 21-day `expiresAt` and a `sequence` above the
// published one, verifies the result against the public keys COMPILED INTO this checkout (a key
// that isn't one of them is refused before anything is published), writes it to
// `.denext/runtime-revocations.json` (`--out` changes it) and publishes it unless `--no-publish`:
//
//   1. rsync to `$DENEXT_REVOCATIONS_RSYNC_ROOT/runtime/revocations.json` (the denext.dev web
//      root, `host:/path` — set in the environment or in the machine-local, uncommitted
//      `~/.config/denext/maintainer.env`), served as https://denext.dev/runtime/revocations.json;
//   2. a commit of `runtime-revocations.json` on the orphan branch `denext-revocations` of
//      Brainwires/deno (the GitHub CLI's git data API; never a force push), the mirror.
//
// `resign --if-due` does nothing while 10 days or more remain: `deno task release` runs it.

import { join } from "@std/path";
import {
  checkRevocationList,
  freshRevocationList,
  REVOCATION_RESIGN_DAYS,
  REVOCATION_URLS,
  type RevocationEnvelope,
  revocationKeys,
  RevocationListError,
  revocationResignDue,
  type RuntimeComponent,
  type RuntimeRevocation,
  type RuntimeRevocationList,
  signRevocationList,
  verifyRevocationDocument,
} from "../src/build/runtime-revocations.ts";
import { fromBase64, toBase64 } from "../src/build/ota-signing.ts";
import { spkiSha256 } from "../src/build/signed-envelope.ts";
import {
  DEFAULT_SIGNING_ALGORITHM,
  generateSigningKeyPair,
  importSigningKeyDer,
  parseSigningAlgorithm,
  type SigningAlgorithm,
} from "../src/build/signing-algorithms.ts";
import { compareDenoVersions } from "../src/build/deno-version.ts";
import toolchainPinJson from "../src/build/deno-toolchain-pin.json" with { type: "json" };
import runtimePinJson from "../src/build/desktop-runtime-pin.json" with { type: "json" };

/** The keychain item's service. */
export const KEYCHAIN_SERVICE = "denext-runtime-revocations";
/** The mirror: the fork and its orphan branch. */
const MIRROR_REPO = "Brainwires/deno";
const MIRROR_BRANCH = "denext-revocations";
const MIRROR_FILE = "runtime-revocations.json";
/** Where the web root to rsync into is named. */
export const RSYNC_ROOT_ENV = "DENEXT_REVOCATIONS_RSYNC_ROOT";
/** The default output file (git-ignored). */
const DEFAULT_OUT = ".denext/runtime-revocations.json";
/** The module the compiled-in floor lives in (`floor`). */
export const KEYS_MODULE = "src/build/runtime-revocation-keys.ts";
const FLOOR_RE = /(export const RUNTIME_REVOCATION_MIN_SEQUENCE: number = )(\d+);/;

/** A finished command: its exit code and standard output. */
export interface RunResult {
  readonly code: number;
  readonly stdout: string;
}

/** The process seams (tests pass fakes; nothing here reaches a real keychain or host then). */
export interface RevocationsDeps {
  /** Run `cmd` with `args`, `stdin` written to it; stdout captured, stderr inherited. */
  readonly run: (cmd: string, args: string[], stdin?: string) => Promise<RunResult>;
  /** The published list's text, or `null` (default: the primary URL, then the mirror). */
  readonly published: () => Promise<string | null>;
  /** The public keys a signed list must verify with (default: the compiled-in ones). */
  readonly keys: readonly string[];
  readonly now: () => Date;
  readonly env: (name: string) => string | undefined;
  readonly log: (line: string) => void;
  /** The pins `sign` reports on (default: the checkout's, {@linkcode checkedOutPins}). */
  readonly pins?: readonly PinnedRuntime[];
}

/** A refusal: printed as one line, exit 1. */
export class RevocationsCommandError extends Error {
  override name = "RevocationsCommandError";
}

const fail = (message: string): never => {
  throw new RevocationsCommandError(message);
};

/**
 * Run a command for real (stderr inherited, so `security` / `gh` can say what failed).
 *
 * @param cmd The program.
 * @param args Its arguments.
 * @param stdin Text written to its stdin (as a stream, never on a command line).
 * @returns Its exit code and standard output.
 */
export async function realRun(cmd: string, args: string[], stdin?: string): Promise<RunResult> {
  const piped = stdin !== undefined;
  const child = new Deno.Command(cmd, {
    args,
    stdin: piped ? "piped" : "null",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  // Fed as a stream, so a secret on stdin never touches a command line.
  if (piped) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }
  const { code, stdout } = await child.output();
  return { code, stdout: new TextDecoder().decode(stdout) };
}

/** The published list's text: the first URL that answers 200. */
async function realPublished(): Promise<string | null> {
  for (const url of REVOCATION_URLS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return await res.text();
      await res.body?.cancel();
    } catch {
      // the next source
    }
  }
  return null;
}

/** Default machine-local maintainer env file (never committed to git). */
function defaultMaintainerEnvPath(getEnv: (name: string) => string | undefined): string | null {
  const xdg = getEnv("XDG_CONFIG_HOME");
  if (xdg) return join(xdg, "denext", "maintainer.env");
  const home = getEnv("HOME") ?? getEnv("USERPROFILE");
  return home ? join(home, ".config", "denext", "maintainer.env") : null;
}

/** Parse simple `KEY=VALUE` lines from a local env file (comments and blanks ignored). */
function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = Deno.readTextFileSync(path);
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (key && val) out[key] = val;
  }
  return out;
}

/**
 * Look up a maintainer setting: the process environment wins, falling back to the machine-local
 * `~/.config/denext/maintainer.env` (never committed to git) so private hosts and paths stay off
 * the repository.
 *
 * @param filePath Override the env file path (tests); `null` disables file lookup.
 * @param getEnv Override process env lookup (tests).
 */
export function maintainerEnv(
  filePath?: string | null,
  getEnv: (name: string) => string | undefined = (name) => Deno.env.get(name),
): (name: string) => string | undefined {
  let cached: Record<string, string> | null = null;
  return (name) => {
    const fromProcess = getEnv(name);
    if (fromProcess) return fromProcess;
    if (cached === null) {
      const path = filePath === undefined ? defaultMaintainerEnvPath(getEnv) : filePath;
      cached = path ? readEnvFile(path) : {};
    }
    return cached[name];
  };
}

/** The real process. */
export function realDeps(): RevocationsDeps {
  return {
    run: realRun,
    published: realPublished,
    keys: revocationKeys(),
    now: () => new Date(),
    env: maintainerEnv(),
    log: (line) => console.log(line),
  };
}

// ---------------------------------------------------------------------------------------------
// Keys.

/** A keychain slot: `active`/`backup` (classical) or `pqc-active`/`pqc-backup` (post-quantum). */
function slotOf(raw: unknown): string {
  const slot = typeof raw === "string" ? raw : "active";
  if (
    slot !== "active" && slot !== "backup" && slot !== "pqc-active" && slot !== "pqc-backup"
  ) {
    fail(`--slot must be active, backup, pqc-active or pqc-backup (got ${slot})`);
  }
  return slot;
}

/**
 * Make a key pair: the private key (base64 PKCS#8) into the keychain through `security -i`'s
 * stdin — never on a command line, never printed — and the public key returned.
 *
 * @param deps Seams.
 * @param slot `active`, `backup`, `pqc-active` or `pqc-backup`.
 * @param force Replace an existing item.
 * @param service The keychain item's service (default the revocation list's).
 * @param algorithm Signing algorithm (default `ecdsa-p256`; e.g. `ml-dsa-65`, `slh-dsa-sha2-128s`).
 * @returns The public key (base64 SPKI).
 */
export async function keygen(
  deps: Pick<RevocationsDeps, "run">,
  slot: string,
  force: boolean,
  service: string = KEYCHAIN_SERVICE,
  algorithm: SigningAlgorithm = DEFAULT_SIGNING_ALGORITHM,
): Promise<string> {
  const exists = await deps.run("security", [
    "find-generic-password",
    "-s",
    service,
    "-a",
    slot,
  ]);
  if (exists.code === 0 && !force) {
    fail(`the keychain already holds ${service} / ${slot}; --force replaces it`);
  }
  const pair = await generateSigningKeyPair(algorithm);
  const pkcs8 = toBase64(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
  const spki = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  const add = await deps.run(
    "security",
    ["-i"],
    `add-generic-password -U -s ${service} -a ${slot} -w ${pkcs8}\n`,
  );
  if (add.code !== 0) fail("storing the key in the keychain failed (security -i)");
  return spki;
}

/**
 * Like {@linkcode signingKey}, but returns `null` when the keychain holds no item for `slot`
 * (used to auto-co-sign with `pqc-active` / `pqc-backup` once generated).
 */
export async function optionalSigningKey(
  deps: Pick<RevocationsDeps, "run">,
  slot: string,
  service: string = KEYCHAIN_SERVICE,
): Promise<CryptoKey | null> {
  const got = await deps.run("security", [
    "find-generic-password",
    "-s",
    service,
    "-a",
    slot,
    "-w",
  ]);
  if (got.code !== 0) return null;
  try {
    return await importSigningKeyDer(fromBase64(got.stdout.trim()), false);
  } catch {
    return fail(
      `the keychain item ${service} / ${slot} is not a P-256, ML-DSA, or SLH-DSA private key`,
    );
  }
}

/**
 * A signing key from the keychain (`security find-generic-password -w`; never printed).
 * Auto-detects ECDSA P-256, ML-DSA-*, or SLH-DSA-* from its PKCS#8 OID.
 *
 * @param deps Seams.
 * @param slot `active` (default), `backup`, `pqc-active` or `pqc-backup`.
 * @param service The keychain item's service (default the revocation list's).
 * @param keygenTask The task that makes one, for the message.
 * @returns The private key.
 */
export async function signingKey(
  deps: Pick<RevocationsDeps, "run">,
  slot = "active",
  service: string = KEYCHAIN_SERVICE,
  keygenTask = "deno task revocations keygen",
): Promise<CryptoKey> {
  const key = await optionalSigningKey(deps, slot, service);
  if (!key) return fail(`no ${service} / ${slot} key in the keychain (\`${keygenTask}\`)`);
  return key;
}

// ---------------------------------------------------------------------------------------------
// Reading and signing.

/**
 * The list `text` holds, verified against `keys` — an expired one too (re-signing it is how it
 * comes back), but never one with a bad signature.
 *
 * @param text The document.
 * @param keys The public keys.
 * @param now The clock.
 * @returns The list.
 */
export async function readSignedList(
  text: string,
  keys: readonly string[],
  now: Date,
): Promise<RuntimeRevocationList> {
  try {
    const list = await verifyRevocationDocument(text, keys, { now: now.getTime() });
    return list ?? fail("the published list has a schema this denext does not know");
  } catch (err) {
    if (err instanceof RevocationListError && err.code === "expired") return err.list!;
    throw err;
  }
}

/** The published list, verified; `null` when none is published (or it can't be read). */
async function publishedList(deps: RevocationsDeps): Promise<RuntimeRevocationList | null> {
  const text = await deps.published();
  return text === null ? null : await readSignedList(text, deps.keys, deps.now());
}

/**
 * The release gate's warning about the published list's expiry (`deno task release` step 0b, and
 * `deno task revocations expiry`): `null` while more than `days` days remain (or no key is
 * compiled in, so there is nothing to keep fresh); otherwise one line saying when it lapses — or
 * that it has, or that it could not be read — and what re-signs it. Never throws: the list is
 * advisory and the gate only warns.
 *
 * @param deps The process seams.
 * @param days The margin (default {@linkcode REVOCATION_RESIGN_DAYS}, when step 7 re-signs it).
 * @returns The warning, or `null`.
 */
export async function publishedExpiryWarning(
  deps: RevocationsDeps,
  days: number = REVOCATION_RESIGN_DAYS,
): Promise<string | null> {
  if (deps.keys.length === 0) return null;
  let list: RuntimeRevocationList | null;
  try {
    list = await publishedList(deps);
  } catch (err) {
    return `the published revoked-runtimes list could not be verified (${
      err instanceof Error ? err.message : err
    }); check it with \`deno task revocations verify\``;
  }
  if (!list) {
    return "no published revoked-runtimes list could be read (offline?), so its expiry is unchecked";
  }
  const now = deps.now().getTime();
  const left = Date.parse(list.expiresAt) - now;
  const resign = "`deno task revocations resign` on the machine that holds the key";
  if (!(left > 0)) {
    return `the published revoked-runtimes list #${list.sequence} EXPIRED at ${list.expiresAt}: ` +
      `denext ignores it until it is re-signed — run ${resign} now`;
  }
  if (!revocationResignDue(list, now, days)) return null;
  const inDays = Math.ceil(left / 86_400_000);
  return `the published revoked-runtimes list #${list.sequence} expires ${list.expiresAt} ` +
    `(in ${inDays} day${inDays === 1 ? "" : "s"}): this release's step 7 re-signs it when run ` +
    `on the machine that holds the key; otherwise run ${resign} before then`;
}

/**
 * Sign `revoked` above `previous`, then verify it against the compiled-in keys. The withdrawn
 * channel keys are `previous`'s unless `revokedChannelKeys` names them.
 */
export async function signFresh(
  deps: RevocationsDeps,
  revoked: readonly RuntimeRevocation[],
  previous: RuntimeRevocationList | null,
  revokedChannelKeys: readonly string[] = previous?.revokedChannelKeys ?? [],
): Promise<{ text: string; list: RuntimeRevocationList }> {
  if (deps.keys.length === 0) {
    fail("no revocation public key is compiled in (src/build/runtime-revocation-keys.ts)");
  }
  const list = freshRevocationList(revoked, deps.now(), previous ?? undefined, revokedChannelKeys);
  const keys = [await signingKey(deps)];
  const pqc = await optionalSigningKey(deps, "pqc-active");
  if (pqc) keys.push(pqc);
  const envelope: RevocationEnvelope = await signRevocationList(list, keys);
  const text = JSON.stringify(envelope) + "\n";
  try {
    await verifyRevocationDocument(text, deps.keys, { now: deps.now().getTime() });
  } catch (err) {
    fail(
      `the signed list does not verify against the compiled-in public keys (${
        (err as Error).message
      }): the keychain key is not one of them`,
    );
  }
  return { text, list };
}

/** One revocation from `add`'s flags. */
export function entryFromFlags(flags: Record<string, string | boolean>): RuntimeRevocation {
  const component = flags.component;
  if (component !== "cli" && component !== "desktop") fail("--component must be cli or desktop");
  const str = (name: string) => typeof flags[name] === "string" ? flags[name] as string : undefined;
  const version = str("version") ?? fail("--version <runtime version> is required");
  const reason = str("reason") ?? fail("--reason <text> is required");
  const targets = str("targets")?.split(",").map((t) => t.trim()).filter(Boolean);
  return {
    component: component as RuntimeComponent,
    version,
    reason,
    ...(targets?.length ? { targets } : {}),
    ...(str("advisory") ? { advisory: str("advisory") } : {}),
    ...(str("fixed-in") ? { fixedIn: str("fixed-in") } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Entries files: canonical form, and what a list does to the pins.

/** An entry, its fields in the canonical order (absent optional fields left out). */
function canonicalEntry(e: RuntimeRevocation): RuntimeRevocation {
  const targets = e.targets ? [...new Set(e.targets)].sort() : undefined;
  return {
    component: e.component,
    version: e.version,
    ...(targets ? { targets } : {}),
    reason: e.reason,
    ...(e.advisory !== undefined ? { advisory: e.advisory } : {}),
    ...(e.fixedIn !== undefined ? { fixedIn: e.fixedIn } : {}),
  };
}

/** Canonical entry order: `cli` before `desktop`, then the newest version first. */
function entryOrder(a: RuntimeRevocation, b: RuntimeRevocation): number {
  if (a.component !== b.component) return a.component < b.component ? -1 : 1;
  return compareDenoVersions(b.version, a.version);
}

/**
 * The entries an entries file holds (a list, or `{ revoked: [...] }`), checked as the verifier
 * reads them and put in canonical form: fields in a fixed order, unknown fields dropped, targets
 * sorted, entries by component then newest version first. Refused: a malformed entry, a component
 * this denext does not know (the verifier would drop it) and two entries for one release.
 *
 * @param raw The parsed file.
 * @param source The file's name, for messages.
 * @returns The canonical entries.
 */
export function canonicalEntries(raw: unknown, source = "the entries"): RuntimeRevocation[] {
  const entries = Array.isArray(raw) ? raw : (raw as { revoked?: unknown } | null)?.revoked;
  if (!Array.isArray(entries)) fail(`${source}: expected a list of entries or { revoked: [...] }`);
  let checked: RuntimeRevocation[];
  try {
    const epoch = new Date(0).toISOString();
    checked = [
      ...checkRevocationList({
        schema: 1,
        issuedAt: epoch,
        expiresAt: epoch,
        sequence: 0,
        revoked: entries,
      }).revoked,
    ];
  } catch (err) {
    return fail(`${source}: ${(err as Error).message}`);
  }
  if (checked.length !== (entries as unknown[]).length) {
    fail(`${source}: every entry's component must be cli or desktop`);
  }
  const seen = new Set<string>();
  for (const e of checked) {
    const id = `${e.component} ${e.version}`;
    if (seen.has(id)) fail(`${source}: ${id} is listed twice`);
    seen.add(id);
  }
  return checked.map(canonicalEntry).sort(entryOrder);
}

/**
 * An entries file's canonical text: `{ "revoked": [...] }` (plus `revokedChannelKeys`, sorted,
 * when there are any), two-space indented, one trailing newline — the same bytes for the same
 * entries, whatever order they were written in.
 *
 * @param entries The entries.
 * @param revokedChannelKeys The withdrawn runtime channel keys (SPKI SHA-256 hex).
 * @returns The text.
 */
export function canonicalEntriesText(
  entries: readonly RuntimeRevocation[],
  revokedChannelKeys: readonly string[] = [],
): string {
  const keys = canonicalChannelKeys(revokedChannelKeys);
  return JSON.stringify(
    {
      revoked: canonicalEntries([...entries]),
      ...(keys.length ? { revokedChannelKeys: keys } : {}),
    },
    null,
    2,
  ) + "\n";
}

/**
 * Withdrawn channel keys in canonical form: lower-case SHA-256 hex, de-duplicated, sorted.
 *
 * @param raw The keys (an entries file's `revokedChannelKeys`, or absent).
 * @param source The file's name, for messages.
 * @returns The keys.
 */
export function canonicalChannelKeys(raw: unknown, source = "the entries"): string[] {
  if (raw === undefined) return [];
  if (
    !Array.isArray(raw) || !raw.every((k) => typeof k === "string" && /^[0-9a-fA-F]{64}$/.test(k))
  ) {
    fail(`${source}: revokedChannelKeys must be a list of SHA-256 hex digests`);
  }
  return [...new Set((raw as string[]).map((k) => k.toLowerCase()))].sort();
}

/** An entries file's `revokedChannelKeys` (a bare list of entries has none). */
function fileChannelKeys(raw: unknown, source: string): string[] {
  return Array.isArray(raw) ? [] : canonicalChannelKeys(
    (raw as { revokedChannelKeys?: unknown } | null)?.revokedChannelKeys,
    source,
  );
}

/** A pinned runtime and the rollback its pin names. */
export interface PinnedRuntime {
  readonly component: RuntimeComponent;
  readonly version: string;
  readonly rollback: string | null;
}

/** The checkout's pins (`deno-toolchain-pin.json`, `desktop-runtime-pin.json`). */
export function checkedOutPins(): PinnedRuntime[] {
  const of = (component: RuntimeComponent, pin: unknown): PinnedRuntime => {
    const p = pin as { version: string; rollback?: { version?: string } };
    return { component, version: p.version, rollback: p.rollback?.version ?? null };
  };
  return [of("cli", toolchainPinJson), of("desktop", runtimePinJson)];
}

/**
 * What `entries` do to `pins`, one line each, and whether any pin loses its footing: a revoked
 * pin rolls back to its rollback, or — when that is revoked or absent — keeps running with a
 * warning (and `build --compile` / `desktop package` refuse it). Target-limited entries count as
 * revoking the release.
 *
 * @param entries The entries.
 * @param pins The pins.
 * @returns The lines, and whether every pin still runs a release the list leaves alone.
 */
export function pinImpact(
  entries: readonly RuntimeRevocation[],
  pins: readonly PinnedRuntime[],
): { lines: string[]; ok: boolean } {
  const revoked = (c: RuntimeComponent, v: string | null) =>
    v !== null && entries.some((e) => e.component === c && e.version === v);
  const lines: string[] = [];
  let ok = true;
  for (const p of pins) {
    const rb = p.rollback ?? "none";
    if (!revoked(p.component, p.version)) {
      const note = revoked(p.component, p.rollback) ? ` (its rollback ${rb} is revoked)` : "";
      lines.push(`  ${p.component} pin ${p.version}: not revoked${note}`);
      continue;
    }
    ok = false;
    lines.push(
      revoked(p.component, p.rollback) || p.rollback === null
        ? `  WARNING: ${p.component} pin ${p.version} is revoked and so is its rollback (${rb}): ` +
          "no safe fallback, it keeps running with a warning"
        : `  WARNING: ${p.component} pin ${p.version} is revoked: denext runs its rollback ${rb}`,
    );
  }
  return { lines, ok };
}

// ---------------------------------------------------------------------------------------------
// Publishing.

/**
 * `gh api` on the fork (`Brainwires/deno`, where the revocation list's and the runtime channel's
 * mirrors live) with an optional JSON body.
 *
 * @param deps Seams.
 * @param method The HTTP method.
 * @param path The path under `repos/Brainwires/deno/`.
 * @param body The JSON body, fed on stdin.
 * @returns Its JSON answer, or `null` when `gh` fails.
 */
export async function ghApi(
  deps: Pick<RevocationsDeps, "run">,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown> | null> {
  const args = ["api", "-X", method, `repos/${MIRROR_REPO}/${path}`];
  const res = await deps.run(
    "gh",
    body === undefined ? args : [...args, "--input", "-"],
    body === undefined ? undefined : JSON.stringify(body),
  );
  if (res.code !== 0) return null;
  return JSON.parse(res.stdout || "{}");
}

/** Commit `text` as the orphan branch's file (a new commit on top of it; created when missing). */
async function publishMirror(deps: RevocationsDeps, text: string, sequence: number): Promise<void> {
  const ref = await ghApi(deps, "GET", `git/ref/heads/${MIRROR_BRANCH}`);
  const parent = (ref?.object as { sha?: string } | undefined)?.sha;
  const blob = await ghApi(deps, "POST", "git/blobs", {
    content: toBase64(new TextEncoder().encode(text)),
    encoding: "base64",
  });
  const tree = blob && await ghApi(deps, "POST", "git/trees", {
    tree: [{ path: MIRROR_FILE, mode: "100644", type: "blob", sha: blob.sha }],
  });
  const commit = tree && await ghApi(deps, "POST", "git/commits", {
    message: `revocations: sequence ${sequence}`,
    tree: tree.sha,
    parents: parent ? [parent] : [],
  });
  if (!commit) fail(`could not commit the list to ${MIRROR_REPO}@${MIRROR_BRANCH} (gh api)`);
  const moved = parent
    ? await ghApi(deps, "PATCH", `git/refs/heads/${MIRROR_BRANCH}`, { sha: commit!.sha })
    : await ghApi(deps, "POST", "git/refs", {
      ref: `refs/heads/${MIRROR_BRANCH}`,
      sha: commit!.sha,
    });
  if (!moved) fail(`could not move ${MIRROR_REPO}@${MIRROR_BRANCH} to the new commit (gh api)`);
}

/** rsync `text` to `<root>/runtime/revocations.json` (world-readable). */
async function publishWeb(deps: RevocationsDeps, text: string): Promise<void> {
  const root = deps.env(RSYNC_ROOT_ENV) ??
    fail(
      `set ${RSYNC_ROOT_ENV}=<host>:<web root> (in the environment or ~/.config/denext/maintainer.env)`,
    );
  const tmp = await Deno.makeTempDir({ prefix: "denext-revocations-" });
  try {
    await Deno.mkdir(join(tmp, "runtime"));
    await Deno.writeTextFile(join(tmp, "runtime", "revocations.json"), text);
    // The modes travel with -p: macOS's openrsync has no --chmod.
    await Deno.chmod(join(tmp, "runtime"), 0o755);
    await Deno.chmod(join(tmp, "runtime", "revocations.json"), 0o644);
    const res = await deps.run("rsync", [
      "-rtp",
      `${join(tmp, "runtime")}/`,
      `${root.replace(/\/+$/, "")}/runtime/`,
    ]);
    if (res.code !== 0) fail(`rsync to ${root} failed`);
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

/**
 * Publish a signed list: denext.dev first, then the mirror. The list is verified against the
 * compiled-in keys first, so nothing unverifiable is ever served.
 *
 * @param deps Seams.
 * @param text The signed document.
 */
export async function publish(deps: RevocationsDeps, text: string): Promise<void> {
  const list = await verifyRevocationDocument(text, deps.keys, { now: deps.now().getTime() });
  if (!list) fail("refusing to publish a list of an unknown schema");
  await publishWeb(deps, text);
  await publishMirror(deps, text, list!.sequence);
  deps.log(`published list #${list!.sequence} (expires ${list!.expiresAt})`);
}

// ---------------------------------------------------------------------------------------------
// The commands.

/** Parsed `--flag value` / `--flag` arguments and the positionals. */
export function parseArgs(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    const name = a.slice(2);
    const next = args[i + 1];
    const valued = next !== undefined && !next.startsWith("--");
    flags[name] = valued ? next : true;
    if (valued) i++;
  }
  return { positionals, flags };
}

/** Write the signed list, then publish it unless `--no-publish`. */
async function writeAndPublish(
  deps: RevocationsDeps,
  signed: { text: string; list: RuntimeRevocationList },
  flags: Record<string, string | boolean>,
): Promise<void> {
  const out = typeof flags.out === "string" ? flags.out : DEFAULT_OUT;
  await Deno.mkdir(join(out, ".."), { recursive: true });
  await Deno.writeTextFile(out, signed.text);
  deps.log(
    `wrote ${out}: list #${signed.list.sequence}, ${signed.list.revoked.length} revoked, ` +
      `expires ${signed.list.expiresAt}`,
  );
  if (flags["no-publish"] !== true) await publish(deps, signed.text);
}

/** `init`: the first list, nothing revoked; refused once one is published. */
async function init(deps: RevocationsDeps, flags: Record<string, string | boolean>) {
  const current = await publishedList(deps);
  if (current && flags.force !== true) {
    fail(`a list is already published (#${current.sequence}); use add / resign`);
  }
  await writeAndPublish(deps, await signFresh(deps, [], current), flags);
}

/** `add`: the published list plus one entry (replacing an entry for the same release). */
async function add(deps: RevocationsDeps, flags: Record<string, string | boolean>) {
  const entry = entryFromFlags(flags);
  const current = await publishedList(deps) ??
    fail("no published list to add to (offline, or `deno task revocations init` first)");
  const revoked = [
    ...current.revoked.filter((e) =>
      e.component !== entry.component || e.version !== entry.version
    ),
    entry,
  ];
  await writeAndPublish(deps, await signFresh(deps, revoked, current), flags);
}

/**
 * The id `revoke-channel-key` withdraws: a SHA-256 hex positional, or `--key <base64 spki>`.
 *
 * @param arg The positional.
 * @param flags The flags.
 * @returns The lower-case hex id.
 */
export async function channelKeyId(
  arg: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<string> {
  if (typeof flags.key === "string") {
    return await spkiSha256(flags.key) ?? fail("--key must be a base64 SPKI public key");
  }
  if (arg && /^[0-9a-fA-F]{64}$/.test(arg)) return arg.toLowerCase();
  return fail("revoke-channel-key needs <spki sha256 hex> or --key <base64 spki>");
}

/** `revoke-channel-key`: the published list plus one withdrawn channel key. */
async function revokeChannelKey(
  deps: RevocationsDeps,
  arg: string | undefined,
  flags: Record<string, string | boolean>,
) {
  const id = await channelKeyId(arg, flags);
  const current = await publishedList(deps) ??
    fail("no published list to add to (offline, or `deno task revocations init` first)");
  const keys = canonicalChannelKeys([...(current.revokedChannelKeys ?? []), id]);
  await writeAndPublish(deps, await signFresh(deps, current.revoked, current, keys), flags);
  deps.log(`withdrew channel key ${id}; record it in security/runtime-revocations.json too`);
}

/** `resign`: the published entries, fresh expiry and sequence; `--if-due` only near expiry. */
async function resign(deps: RevocationsDeps, flags: Record<string, string | boolean>) {
  if (deps.keys.length === 0) {
    return deps.log("no revocation public key is compiled in: nothing to re-sign");
  }
  const current = await publishedList(deps) ??
    fail("could not read the published list (offline, or none published yet: `init`)");
  if (flags["if-due"] === true && !revocationResignDue(current, deps.now().getTime())) {
    return deps.log(`list #${current.sequence} expires ${current.expiresAt}: not due yet`);
  }
  await writeAndPublish(deps, await signFresh(deps, current.revoked, current), flags);
}

/**
 * A published entry `entries` leave out, refused unless `allowUnrevoke` (signing it would
 * un-revoke it).
 */
function refuseDropped(
  current: RuntimeRevocationList | null,
  entries: readonly RuntimeRevocation[],
  allowUnrevoke: boolean,
): void {
  const kept = new Set(entries.map((e) => `${e.component} ${e.version}`));
  const dropped = (current?.revoked ?? []).filter((e) => !kept.has(`${e.component} ${e.version}`));
  if (dropped.length === 0 || allowUnrevoke) return;
  fail(
    `the published list #${current!.sequence} revokes ${
      dropped.map((e) => `${e.component} ${e.version}`).join(", ")
    }, which the entries file leaves out (signing it would un-revoke them); ` +
      "--allow-unrevoke signs anyway",
  );
}

/** A withdrawn channel key the published list holds and `keys` leave out, refused unless `allow`. */
function refuseDroppedChannelKeys(
  current: RuntimeRevocationList | null,
  keys: readonly string[],
  allow: boolean,
): void {
  const dropped = (current?.revokedChannelKeys ?? []).filter((k) => !keys.includes(k));
  if (dropped.length === 0 || allow) return;
  fail(
    `the published list #${current!.sequence} withdraws the channel key(s) ${
      dropped.join(", ")
    }, ` +
      "which the entries file leaves out (signing it would trust them again); " +
      "--allow-unrevoke signs anyway",
  );
}

/** `sign`'s old `--force` covered two different risks; it now refuses, naming the split flags. */
const SIGN_FORCE_SPLIT = "`sign --force` is gone: --skip-published-check signs when the " +
  "published list can't be read or verified, and --allow-unrevoke signs an entries file that " +
  "leaves out a published revocation (each allows only its own case)";

/**
 * `sign <entries.json>`: a whole list from an entries file, in canonical form, signed above the
 * published one; prints what it does to the checked-out pins first.
 */
async function sign(deps: RevocationsDeps, file: string, flags: Record<string, string | boolean>) {
  const raw = JSON.parse(await Deno.readTextFile(file));
  const entries = canonicalEntries(raw, file);
  const channelKeys = fileChannelKeys(raw, file);
  const impact = pinImpact(entries, deps.pins ?? checkedOutPins());
  deps.log(`${file}: ${entries.length} revoked; the checked-out pins:`);
  for (const line of impact.lines) deps.log(line);
  if (flags.force !== undefined) fail(SIGN_FORCE_SPLIT);
  const current = await publishedForSign(deps, flags["skip-published-check"] === true);
  refuseDropped(current, entries, flags["allow-unrevoke"] === true);
  refuseDroppedChannelKeys(current, channelKeys, flags["allow-unrevoke"] === true);
  await writeAndPublish(deps, await signFresh(deps, entries, current, channelKeys), flags);
}

/**
 * The published list `sign` compares the entries file with. One that can't be read or verified
 * is refused unless `skipCheck` (`--skip-published-check`): without it nothing shows that the
 * file keeps every published revocation, and signing would silently un-revoke the ones it leaves
 * out.
 */
async function publishedForSign(
  deps: RevocationsDeps,
  skipCheck: boolean,
): Promise<RuntimeRevocationList | null> {
  let why: string;
  try {
    const current = await publishedList(deps);
    if (current) return current;
    why = "no published list could be read";
  } catch (err) {
    why = `the published list could not be verified (${err instanceof Error ? err.message : err})`;
  }
  if (!skipCheck) {
    fail(
      `${why}, so nothing shows the entries file keeps every published revocation; ` +
        "--skip-published-check signs without that check (the first list: " +
        "`deno task revocations init`)",
    );
  }
  deps.log(`${why}: signing without the published-entries check (--skip-published-check)`);
  return null;
}

/** `canonical <entries.json> [--check]`: rewrite the file in canonical form, or refuse one not in it. */
async function canonical(
  deps: RevocationsDeps,
  file: string,
  flags: Record<string, string | boolean>,
) {
  const text = await Deno.readTextFile(file);
  const raw = JSON.parse(text);
  const want = canonicalEntriesText(canonicalEntries(raw, file), fileChannelKeys(raw, file));
  if (text === want) return deps.log(`${file} is in canonical form`);
  if (flags.check === true) {
    fail(`${file} is not in canonical form: run \`deno task revocations canonical ${file}\``);
  }
  await Deno.writeTextFile(file, want);
  deps.log(`rewrote ${file} in canonical form`);
}

/** `verify [<file>]`: a file, or the published copy, against the compiled-in keys. */
async function verify(deps: RevocationsDeps, file: string | undefined) {
  const text = file ? await Deno.readTextFile(file) : await deps.published();
  if (text === null) fail("no published list could be read");
  const list = await verifyRevocationDocument(text!, deps.keys, { now: deps.now().getTime() });
  if (!list) fail("the list has a schema this denext does not know");
  deps.log(`list #${list!.sequence}: issued ${list!.issuedAt}, expires ${list!.expiresAt}`);
  for (const e of list!.revoked) {
    deps.log(
      `  ${e.component} ${e.version} (${e.targets?.join(", ") ?? "every target"}): ${e.reason}`,
    );
  }
  for (const k of list!.revokedChannelKeys ?? []) deps.log(`  channel key ${k}: withdrawn`);
}

/**
 * The compiled-in minimum sequence `source` (the keys module) declares.
 *
 * @param source The module's text.
 * @returns The sequence.
 */
export function minSequenceIn(source: string): number {
  const m = FLOOR_RE.exec(source) ??
    fail(`${KEYS_MODULE} declares no RUNTIME_REVOCATION_MIN_SEQUENCE`);
  return Number(m[2]);
}

/**
 * `source` (the keys module) with its compiled-in minimum sequence set to `sequence`.
 *
 * @param source The module's text.
 * @param sequence The new floor.
 * @returns The new text.
 */
export function withMinSequence(source: string, sequence: number): string {
  minSequenceIn(source);
  return source.replace(FLOOR_RE, `$1${sequence};`);
}

/** `floor`: raise the compiled-in minimum sequence to the published list's (never lower it). */
async function floor(deps: RevocationsDeps, flags: Record<string, string | boolean>) {
  if (deps.keys.length === 0) {
    return deps.log("no revocation public key is compiled in: the floor stays");
  }
  const current = await publishedList(deps) ??
    fail("could not read the published list (offline, or none published yet: `init`)");
  const file = typeof flags.file === "string" ? flags.file : KEYS_MODULE;
  await raiseFloor(deps.log, current.sequence, file, minSequenceIn, withMinSequence);
}

/**
 * Raise the compiled-in minimum sequence a keys module declares to `sequence` (never lower it).
 *
 * @param log Prints a line.
 * @param sequence The published document's sequence.
 * @param file The keys module.
 * @param read Reads the floor from the module's text.
 * @param write Returns the module's text with a new floor.
 */
export async function raiseFloor(
  log: (line: string) => void,
  sequence: number,
  file: string,
  read: (source: string) => number,
  write: (source: string, sequence: number) => string,
): Promise<void> {
  const source = await Deno.readTextFile(file);
  const was = read(source);
  if (sequence <= was) return log(`the compiled-in floor stays at #${was}`);
  await Deno.writeTextFile(file, write(source, sequence));
  log(`raised the compiled-in floor #${was} → #${sequence} (${file})`);
}

const USAGE = "usage: deno task revocations <keygen | init | add | sign | canonical | resign | " +
  "revoke-channel-key | verify | expiry | publish | floor> (see the header of " +
  "scripts/runtime-revocations.ts)";

/**
 * The CLI.
 *
 * @param args The command line.
 * @param deps Seams (default the real process).
 */
export async function main(args: string[], deps: RevocationsDeps = realDeps()): Promise<void> {
  const { positionals: [command, arg], flags } = parseArgs(args);
  switch (command) {
    case "keygen": {
      const slot = slotOf(flags.slot);
      const alg = typeof flags.algorithm === "string"
        ? parseSigningAlgorithm(flags.algorithm)
        : slot.startsWith("pqc-")
        ? "ml-dsa-65"
        : DEFAULT_SIGNING_ALGORITHM;
      const pub = await keygen(deps, slot, flags.force === true, KEYCHAIN_SERVICE, alg);
      deps.log(
        `stored the ${slot} (${alg}) private key in the keychain (${KEYCHAIN_SERVICE} / ${slot}).`,
      );
      deps.log(
        `public key — paste it into the ${slot} slot of src/build/runtime-revocation-keys.ts:`,
      );
      return deps.log(pub);
    }
    case "init":
      return await init(deps, flags);
    case "add":
      return await add(deps, flags);
    case "resign":
      return await resign(deps, flags);
    case "revoke-channel-key":
      return await revokeChannelKey(deps, arg, flags);
    case "sign":
      return await sign(deps, arg ?? fail(USAGE), flags);
    case "canonical":
      return await canonical(deps, arg ?? fail(USAGE), flags);
    case "verify":
      return await verify(deps, arg);
    case "expiry": {
      const warning = await publishedExpiryWarning(deps);
      return deps.log(warning ? `warning — ${warning}` : "the published list is not near expiry");
    }
    case "publish":
      return await publish(deps, await Deno.readTextFile(arg ?? fail(USAGE)));
    case "floor":
      return await floor(deps, flags);
    default:
      fail(USAGE);
  }
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (err) {
    console.error(`revocations: ${err instanceof Error ? err.message : err}`);
    Deno.exit(1);
  }
}
