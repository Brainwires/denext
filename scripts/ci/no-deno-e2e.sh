#!/bin/sh
# A machine with NO Deno, made to work by the `denext` executable alone (.github/workflows/e2e.yml,
# job `no-deno`). Runs inside a clean container: the CI job mounts a directory holding a locally
# built release (`denext-<target>.tar.gz` + `SHA256SUMS`) and scripts/install.sh at /art.
#
#   docker run --rm -v "$PWD/dist/no-deno:/art:ro" debian:bookworm-slim \
#     sh -c 'apt-get update -qq && apt-get install -y -qq curl ca-certificates procps && sh /art/no-deno-e2e.sh'
#
# It installs with the installer (DENEXT_ARTIFACTS, the link opted out so not even a `deno` link
# exists), then scaffolds an app and runs it through `denext` only: `denext task dev` serves,
# `denext build` + `denext start` serve, `denext test`, `denext fmt`, `denext lint` and
# `denext task build` work. With the toolchain turned off and no Deno it must refuse with the fix.
# Then the installer's default links `deno` to the runtime, and `--runtime-only --runtime=<v>`
# moves only the runtime (the user default), never the binary. Every wait is bounded.
set -eu

ART="${ART:-/art}"
export HOME="${E2E_HOME:-/tmp/no-deno-home}"
mkdir -p "$HOME"
cd "$HOME"

fail() {
  echo "no-deno e2e: FAIL — $*" >&2
  exit 1
}

# Wait (bounded) for $1 to answer, saving the body to $2.
wait_for() {
  for _ in $(seq 1 150); do
    if curl -fsS "$1" -o "$2" 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}

if command -v deno >/dev/null 2>&1; then fail "deno is on PATH ($(command -v deno))"; fi
echo "ok: no deno on this machine"

DENEXT_ARTIFACTS="$ART" DENEXT_NO_DENO_LINK=1 sh "$ART/install.sh"
export PATH="$HOME/.denext/bin:$PATH"
if command -v deno >/dev/null 2>&1; then fail "the installer linked deno despite the opt-out"; fi
denext --version
denext runtime version

denext create my-app --yes
cd my-app
if [ "${DENEXT_MIN_DEP_AGE:-}" = "0" ]; then
  # Within 24h of a new major/package release (e.g. @denext/auth 5.0.0), `deno task dev`
  # spawns `deno run` which reads deno.json's minimumDependencyAge rather than DENEXT_MIN_DEP_AGE.
  # Exclude only jsr:@denext/* in this ephemeral smoke app so npm's hold stays intact.
  denext deno eval '
    const cfg = JSON.parse(await Deno.readTextFile("deno.json"));
    cfg.minimumDependencyAge = { age: 1440, exclude: ["jsr:@denext/*"] };
    await Deno.writeTextFile("deno.json", JSON.stringify(cfg, null, 2) + "\n");
  '
fi
mkdir -p tests
cat > tests/smoke.test.ts <<'TS'
// denext's Deno (src/build/deno-version.ts isSupportedDenextRuntime): its identity marker,
// Deno.build.denext. Upstream Deno has none.
Deno.test("the app's tests run on denext's toolchain", () => {
  const v = Deno.version.deno;
  const marker = (Deno.build as { denext?: unknown }).denext;
  if (typeof marker !== "string") throw new Error(`not denext's runtime: deno ${v}`);
  // Only the toolchain has the built-in Postgres client.
  if (typeof (Deno as unknown as { SQL?: unknown }).SQL !== "function") throw new Error(`no Deno.SQL on ${v}`);
});
TS

echo "--- denext task dev"
denext task dev > /tmp/no-deno-dev.log 2>&1 &
dev=$!
if ! wait_for http://localhost:3000/ /tmp/no-deno-dev.html; then
  tail -40 /tmp/no-deno-dev.log
  fail "denext task dev never served"
fi
pkill -TERM -P "$dev" 2>/dev/null || true
kill "$dev" 2>/dev/null || true
grep -q "<title>" /tmp/no-deno-dev.html || fail "the dev page has no <title>"
echo "ok: denext task dev served"

echo "--- denext build && denext start"
denext build
denext start --port 3100 > /tmp/no-deno-start.log 2>&1 &
start=$!
if ! wait_for http://localhost:3100/ /tmp/no-deno-start.html; then
  tail -40 /tmp/no-deno-start.log
  fail "denext start never served"
fi
pkill -TERM -P "$start" 2>/dev/null || true
kill "$start" 2>/dev/null || true
echo "ok: denext start served"

echo "--- denext test / fmt / lint / task build"
denext test
denext fmt
denext fmt --check
denext lint
denext task build

echo "--- DENEXT_DENO=stock (refused since 5.0): one error naming the fix"
if DENEXT_DENO=stock denext fmt --check > /tmp/no-deno-refusal.log 2>&1; then
  fail "denext fmt ran with DENEXT_DENO=stock"
fi
grep -q "denext runtime install" /tmp/no-deno-refusal.log ||
  { cat /tmp/no-deno-refusal.log; fail "the refusal does not name the fix"; }
echo "ok: refused with the fix"

echo "--- the installer's default links deno to the toolchain"
DENEXT_ARTIFACTS="$ART" sh "$ART/install.sh"
# denext's Deno (src/build/deno-version.ts): the `denext <version> (Brainwires)` line of
# `deno --version` (3.0.0-rc.3 on), else a pre-marker build's version (2.9.7-denext.N, the pinned
# 3.0.0-rc.1 / rc.2). Upstream Deno's 3.0.0-rc.N prints no such line.
deno --version > /tmp/no-deno-version.txt
if ! grep -Eq '^denext [^ ]+ \(Brainwires\)$' /tmp/no-deno-version.txt; then
  head -1 /tmp/no-deno-version.txt |
    grep -Eq -- '^deno ([0-9]+\.[0-9]+\.[0-9]+-denext\.[0-9]+|3\.0\.0-rc\.[12]) ' ||
    { cat /tmp/no-deno-version.txt; fail "deno is not the toolchain"; }
fi
deno task build

echo "--- --runtime-only --runtime=<version>: only the runtime moves"
# A field of \`denext runtime version --json\` (a dotted path) outside any project, read with the
# linked deno.
runtime_field() {
  (cd "$HOME" && denext runtime version --json) |
    deno eval --quiet "const j = JSON.parse(await new Response(Deno.stdin.readable).text());
console.log(String('$1'.split('.').reduce((o, k) => o?.[k], j)));"
}
bundled="$(runtime_field bundled.version)"
# The bundled release needs no channel, so this holds before any runtime is published too.
binary_before="$(sha256sum "$HOME/.denext/bin/denext" | cut -d' ' -f1)"
DENEXT_ARTIFACTS="$ART" sh "$ART/install.sh" --runtime-only --runtime="$bundled" > /tmp/no-deno-rt.log 2>&1 ||
  { cat /tmp/no-deno-rt.log; fail "--runtime-only --runtime=$bundled failed"; }
grep -q "updating only its runtime" /tmp/no-deno-rt.log ||
  { cat /tmp/no-deno-rt.log; fail "--runtime-only reinstalled the binary"; }
[ "$(sha256sum "$HOME/.denext/bin/denext" | cut -d' ' -f1)" = "$binary_before" ] ||
  fail "--runtime-only replaced the binary"
[ "$(runtime_field default.version)" = "$bundled" ] || fail "the user default is not $bundled"
[ "$(runtime_field runtime.source)" = "default" ] || fail "the selected runtime is not the default"
echo "ok: --runtime-only set the default runtime to $bundled and left the binary alone"
echo "no-deno e2e: ALL OK"
