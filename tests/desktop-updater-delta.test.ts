// Tests for signed binary block-diff delta patches (`src/desktop/updater-delta.ts`)
// and delta patch integration + seamless full-archive fallback in `src/desktop/updater.ts`.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  applyBlockDelta,
  createBlockDelta,
  DELTA_FORMAT_VERSION,
  type DeltaPatchEntry,
  DeltaPatchError,
  generateEd25519KeyPair,
  importDeltaVerifyKey,
  inspectBlockDeltaHeader,
  isDeltaPatchEntry,
  selectDeltaPatch,
  signDeltaPatch,
  signDeltaPayloadBytes,
  verifyArchiveSignature,
  verifyDeltaPatchSignature,
  verifyDeltaPayloadBytes,
} from "../src/desktop/updater-delta.ts";
import {
  applyDesktopUpdate,
  checkForDesktopUpdate,
  DesktopUpdateError,
  type DesktopUpdaterConfig,
  downloadAppArchiveWithDelta,
  type FullAppReleaseManifest,
  openDesktopUi,
  prepareDesktopUpdate,
} from "../src/desktop/updater.ts";
import { otaManifestVersion, sha256Hex } from "../src/mobile/ota-manifest.ts";
import { writeOtaManifest } from "../src/build/ota-manifest.ts";
import {
  generateOtaKeyPair,
  importOtaSigningKey,
  signOtaManifest,
} from "../src/build/ota-signing.ts";

/** Deterministic PRNG (xorshift32) for repeatable multi-MB binary fixtures. */
function pseudoRandomBytes(length: number, seed = 0x12345678): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** Route global `fetch` to `handler` and return a restore function. */
function mockFetch(
  handler: (url: string, req: Request) => Response | Promise<Response>,
): () => void {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const req = new Request(url, init);
    return await handler(url, req);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = orig;
  };
}

// ---------------------------------------------------------------------------------------------
// 1. Block-diff round-trip & compression ratio tests.

Deno.test("updater-delta: multi-MB binary with small scattered edits & shifted offsets compresses >20x and round-trips exactly", async () => {
  const size = 2 * 1024 * 1024; // 2 MiB
  const oldBytes = pseudoRandomBytes(size, 0xabcdef01);

  // Build newBytes: insert 37 bytes near the start (shifting all subsequent offsets!),
  // modify 24 bytes in the middle, and append 19 bytes at the end.
  const insertPrefix = new TextEncoder().encode("INSERTED-HEADER-SHIFT-37-BYTES-12345!");
  const appendSuffix = new TextEncoder().encode("APPENDED-TAIL-19B!!");
  const newBytes = new Uint8Array(insertPrefix.length + size + appendSuffix.length);
  newBytes.set(insertPrefix, 0);
  newBytes.set(oldBytes, insertPrefix.length);
  for (let i = 0; i < 24; i++) {
    newBytes[insertPrefix.length + 900_000 + i] ^= 0xff;
  }
  newBytes.set(appendSuffix, insertPrefix.length + size);

  const delta = await createBlockDelta(oldBytes, newBytes);
  const header = inspectBlockDeltaHeader(delta);
  assertEquals(header.version, DELTA_FORMAT_VERSION);
  assertEquals(header.targetSize, newBytes.length);

  // Rolling hash matching should find the shifted unchanged regions and compress massively (>50x!).
  assert(
    delta.length < size / 20,
    `expected delta (${delta.length} B) to be >20x smaller than 2 MiB archive (${size} B)`,
  );

  const reconstructed = await applyBlockDelta(oldBytes, delta);
  assertEquals(reconstructed, newBytes);
});

Deno.test("updater-delta: pure copy (identical buffers), pure insert, and empty target round-trip cleanly", async () => {
  // Pure copy (large)
  const buf = pseudoRandomBytes(64 * 1024, 42);
  const copyDelta = await createBlockDelta(buf, buf);
  assert(copyDelta.length < 128, `pure copy delta should be ~90 bytes, got ${copyDelta.length}`);
  assertEquals(await applyBlockDelta(buf, copyDelta), buf);

  // Pure copy (tiny, smaller than blockSize)
  const tiny = new TextEncoder().encode("hello desktop");
  const tinyCopy = await createBlockDelta(tiny, tiny);
  assertEquals(await applyBlockDelta(tiny, tinyCopy), tiny);

  // Pure insert (empty old -> non-empty new)
  const empty = new Uint8Array(0);
  const fresh = pseudoRandomBytes(4096, 99);
  const insertDelta = await createBlockDelta(empty, fresh);
  assertEquals(await applyBlockDelta(empty, insertDelta), fresh);

  // Empty target (non-empty old -> empty new)
  const clearDelta = await createBlockDelta(fresh, empty);
  assertEquals(await applyBlockDelta(fresh, clearDelta), empty);
});

// ---------------------------------------------------------------------------------------------
// 2. Corrupt patch, bounds, zip-bomb, and hash mismatch rejection tests.

Deno.test("updater-delta: rejects bad magic, bad version, trailing bytes, zip-bomb cap, OOB copy, wrong base, and corrupt target", async () => {
  const oldBytes = pseudoRandomBytes(16 * 1024, 7);
  const newBytes = oldBytes.slice();
  newBytes[100] ^= 0x55;
  const validDelta = await createBlockDelta(oldBytes, newBytes);

  // Bad magic
  const badMagic = validDelta.slice();
  badMagic[0] = 0x00;
  const eMagic = await assertRejects(() => applyBlockDelta(oldBytes, badMagic), DeltaPatchError);
  assertEquals(eMagic.code, "invalid_format");

  // Unsupported version
  const badVer = validDelta.slice();
  badVer[5] = 99;
  const eVer = await assertRejects(() => applyBlockDelta(oldBytes, badVer), DeltaPatchError);
  assertEquals(eVer.code, "unsupported_version");

  // Trailing garbage after OP_END
  const trailing = new Uint8Array(validDelta.length + 2);
  trailing.set(validDelta, 0);
  trailing[validDelta.length] = 0xaa;
  const eTrail = await assertRejects(() => applyBlockDelta(oldBytes, trailing), DeltaPatchError);
  assertEquals(eTrail.code, "invalid_format");

  // Zip-bomb target size cap (checked BEFORE allocation)
  const zipBomb = validDelta.slice();
  new DataView(zipBomb.buffer).setBigUint64(12, 10_000_000_000n, false);
  const eBomb = await assertRejects(
    () => applyBlockDelta(oldBytes, zipBomb, { maxTargetBytes: 1024 * 1024 }),
    DeltaPatchError,
  );
  assertEquals(eBomb.code, "size_exceeded");

  // Wrong base bytes
  const wrongBase = oldBytes.slice();
  wrongBase[0] ^= 0x01;
  const eBase = await assertRejects(() => applyBlockDelta(wrongBase, validDelta), DeltaPatchError);
  assertEquals(eBase.code, "base_mismatch");

  // Corrupted target digest in header
  const badTargetHash = validDelta.slice();
  badTargetHash[52] ^= 0xff;
  const eTarget = await assertRejects(
    () => applyBlockDelta(oldBytes, badTargetHash),
    DeltaPatchError,
  );
  assertEquals(eTarget.code, "target_mismatch");

  // Out-of-bounds COPY operation
  const oob = validDelta.slice(0, 84);
  const crafted = new Uint8Array(84 + 1 + 2 + 2 + 1);
  crafted.set(oob, 0);
  // Fix targetSize to 10 bytes so allocation succeeds, then issue COPY(offset=99999, len=10)
  new DataView(crafted.buffer).setBigUint64(12, 10n, false);
  crafted[84] = 0x01; // OP_COPY
  crafted[85] = 0x80 | 0x7f; // large varint offset (16383 + ... > 16384)
  crafted[86] = 0x02; // 127 + 2*128 = 383; wait make it > 16384: use 3-byte varint
  const craftedOob = new Uint8Array(84 + 1 + 3 + 1 + 1);
  craftedOob.set(oob, 0);
  new DataView(craftedOob.buffer).setBigUint64(12, 10n, false);
  craftedOob[84] = 0x01; // OP_COPY
  craftedOob[85] = 0x80; // 0
  craftedOob[86] = 0x80; // 0
  craftedOob[87] = 0x02; // 2 * 16384 = 32768 > oldBytes.length (16384)
  craftedOob[88] = 10; // len = 10
  craftedOob[89] = 0x00; // OP_END
  const eOob = await assertRejects(() => applyBlockDelta(oldBytes, craftedOob), DeltaPatchError);
  assertEquals(eOob.code, "bounds_exceeded");
});

// ---------------------------------------------------------------------------------------------
// 3. Manifest selection & Ed25519 / ECDSA P-256 signature verification.

Deno.test("updater-delta: Ed25519 & ECDSA P-256 signing, verification, tamper rejection, and selectDeltaPatch", async () => {
  const ed = await generateEd25519KeyPair();
  const ec = await generateOtaKeyPair();
  const ecSigning = await importOtaSigningKey(ec.privateKeyPem);

  const oldBytes = pseudoRandomBytes(32 * 1024, 101);
  const newBytes = oldBytes.slice();
  newBytes[500] ^= 0xaa;
  const deltaBytes = await createBlockDelta(oldBytes, newBytes);

  const baseEntry: Omit<DeltaPatchEntry, "signature"> = {
    fromVersion: "1.0.0",
    url: "https://updates.test/v1.0.0-to-v1.1.0.dnxd",
    sha256: await sha256Hex(deltaBytes),
    size: deltaBytes.length,
    baseSha256: await sha256Hex(oldBytes),
    targetSha256: await sha256Hex(newBytes),
    platform: "macos",
  };

  // Ed25519 sign + verify
  const edSigned = await signDeltaPatch(baseEntry, ed.privateKey, "1.1.0");
  assertEquals(await verifyDeltaPatchSignature(edSigned, ed.publicKey, "1.1.0"), true);
  assertEquals(await verifyDeltaPatchSignature(edSigned, ed.publicKey, "1.2.0"), false); // wrong target version
  assertEquals(
    await verifyDeltaPatchSignature({ ...edSigned, fromVersion: "0.9.0" }, ed.publicKey, "1.1.0"),
    false,
  );
  assertEquals(await verifyDeltaPatchSignature(edSigned, ec.publicKey, "1.1.0"), false);

  // ECDSA P-256 sign + verify
  const ecSigned = await signDeltaPatch(baseEntry, ecSigning, "1.1.0");
  assertEquals(await verifyDeltaPatchSignature(ecSigned, ec.publicKey, "1.1.0"), true);

  // selectDeltaPatch chooses smallest matching patch (respecting platform)
  const bigger: DeltaPatchEntry = { ...edSigned, size: edSigned.size + 500 };
  const selected = selectDeltaPatch(
    {
      platforms: {
        macos: { deltas: [bigger, edSigned] },
        linux: { deltas: [{ ...edSigned, platform: "linux", size: 10 }] },
      },
    },
    "1.0.0",
    baseEntry.baseSha256,
    "macos",
  );
  assertEquals(selected?.size, edSigned.size);
  assertEquals(selectDeltaPatch({ deltas: [edSigned] }, "0.9.0", baseEntry.baseSha256), null);
  assertEquals(selectDeltaPatch({ deltas: [edSigned] }, "1.0.0", "0".repeat(64)), null);
});

// ---------------------------------------------------------------------------------------------
// 4. End-to-end downloadAppArchiveWithDelta: signed delta fast path + automatic fallback.

Deno.test("updater: downloadAppArchiveWithDelta uses verified Ed25519 delta without fetching full archive, and stages atomically", async () => {
  const ed = await generateEd25519KeyPair();
  const oldArchive = pseudoRandomBytes(512 * 1024, 0x1111);
  const newArchive = oldArchive.slice();
  newArchive[100_000] ^= 0xff;
  newArchive[250_000] ^= 0xaa;

  const deltaBytes = await createBlockDelta(oldArchive, newArchive);
  const newSha = await sha256Hex(newArchive);
  const archiveSig = await signDeltaPayloadBytes(ed.privateKey, newArchive);
  const signedDelta = await signDeltaPatch(
    {
      fromVersion: "1.0.0",
      url: "https://updates.test/app-1.0.0-1.1.0.dnxd",
      sha256: await sha256Hex(deltaBytes),
      size: deltaBytes.length,
      baseSha256: await sha256Hex(oldArchive),
      targetSha256: newSha,
      platform: "macos",
    },
    ed.privateKey,
    "1.1.0",
  );

  const manifest: FullAppReleaseManifest = {
    version: "1.1.0",
    platforms: {
      macos: {
        url: "https://updates.test/app-1.1.0.tar.gz",
        sha256: newSha,
        size: newArchive.length,
        signature: archiveSig,
        deltas: [signedDelta],
      },
    },
  };

  const fetchedUrls: string[] = [];
  const restore = mockFetch((url) => {
    fetchedUrls.push(url);
    if (url.endsWith(".dnxd")) return new Response(deltaBytes as BodyInit, { status: 200 });
    return new Response("full archive should not be fetched", { status: 500 });
  });

  const tmp = await Deno.makeTempDir({ prefix: "denext_delta_stage_" });
  const stagingPath = join(tmp, "staged-1.1.0.tar.gz");
  try {
    const res = await downloadAppArchiveWithDelta({
      manifest,
      publicKey: ed.publicKey,
      currentVersion: "1.0.0",
      currentBaseBytes: oldArchive,
      platform: "macos",
      stagingPath,
    });
    assertEquals(res.usedDelta, true);
    assertEquals(res.sha256, newSha);
    assertEquals(res.bytes, newArchive);
    assertEquals(res.stagedPath, stagingPath);
    assertEquals(fetchedUrls, ["https://updates.test/app-1.0.0-1.1.0.dnxd"]);
    assertEquals(await Deno.readFile(stagingPath), newArchive);
  } finally {
    restore();
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});

Deno.test("updater: downloadAppArchiveWithDelta falls back seamlessly to full archive on delta 404, bad signature, or hash mismatch", async () => {
  const ed = await generateEd25519KeyPair();
  const oldArchive = pseudoRandomBytes(64 * 1024, 0x2222);
  const newArchive = oldArchive.slice();
  newArchive[4096] ^= 0x77;

  const deltaBytes = await createBlockDelta(oldArchive, newArchive);
  const newSha = await sha256Hex(newArchive);
  const archiveSig = await signDeltaPayloadBytes(ed.privateKey, newArchive);
  const validDelta = await signDeltaPatch(
    {
      fromVersion: "1.0.0",
      url: "https://updates.test/patch.dnxd",
      sha256: await sha256Hex(deltaBytes),
      size: deltaBytes.length,
      baseSha256: await sha256Hex(oldArchive),
      targetSha256: newSha,
    },
    ed.privateKey,
    "1.1.0",
  );

  // Case A: Delta download returns 404 -> seamless fallback to full archive
  {
    const reasons: string[] = [];
    const restore = mockFetch((url) => {
      if (url.endsWith(".dnxd")) return new Response("missing", { status: 404 });
      return new Response(newArchive as BodyInit, { status: 200 });
    });
    try {
      const res = await downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "https://updates.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          signature: archiveSig,
          deltas: [validDelta],
        },
        publicKey: ed.publicKey,
        currentVersion: "1.0.0",
        currentBaseBytes: oldArchive,
        onDeltaFallback: (r) => reasons.push(r),
      });
      assertEquals(res.usedDelta, false);
      assertEquals(res.bytes, newArchive);
      assertEquals(reasons.length, 1);
    } finally {
      restore();
    }
  }

  // Case B: Tampered delta signature -> rejected BEFORE download, seamlessly falls back to full archive
  {
    const fetchedUrls: string[] = [];
    const tamperedDelta: DeltaPatchEntry = { ...validDelta, signature: "AAAA".repeat(16) };
    const restore = mockFetch((url) => {
      fetchedUrls.push(url);
      return new Response(newArchive as BodyInit, { status: 200 });
    });
    try {
      const res = await downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "https://updates.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          signature: archiveSig,
          deltas: [tamperedDelta],
        },
        publicKey: ed.publicKey,
        currentVersion: "1.0.0",
        currentBaseBytes: oldArchive,
      });
      assertEquals(res.usedDelta, false);
      assertEquals(res.bytes, newArchive);
      assertEquals(fetchedUrls, ["https://updates.test/full.tar.gz"]);
      assert(res.fallbackReason?.includes("signature"));
    } finally {
      restore();
    }
  }

  // Case C: Corrupted delta bytes in transit (SHA-256 mismatch) -> seamlessly falls back to full archive
  {
    const corrupted = deltaBytes.slice();
    corrupted[corrupted.length - 2] ^= 0xff;
    const restore = mockFetch((url) => {
      if (url.endsWith(".dnxd")) return new Response(corrupted as BodyInit, { status: 200 });
      return new Response(newArchive as BodyInit, { status: 200 });
    });
    try {
      const res = await downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "https://updates.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          signature: archiveSig,
          deltas: [validDelta],
        },
        publicKey: ed.publicKey,
        currentVersion: "1.0.0",
        currentBaseBytes: oldArchive,
      });
      assertEquals(res.usedDelta, false);
      assertEquals(res.bytes, newArchive);
      assert(res.fallbackReason?.includes("SHA-256"));
    } finally {
      restore();
    }
  }

  // Case D: Full archive itself tampered -> MUST still throw DesktopUpdateError("integrity")
  {
    const badFull = newArchive.slice();
    badFull[0] ^= 0xff;
    const restore = mockFetch(() => new Response(badFull as BodyInit, { status: 200 }));
    try {
      const err = await assertRejects(
        () =>
          downloadAppArchiveWithDelta({
            manifest: {
              version: "1.1.0",
              url: "https://updates.test/full.tar.gz",
              sha256: newSha,
              size: newArchive.length,
              signature: archiveSig,
            },
            publicKey: ed.publicKey,
          }),
        DesktopUpdateError,
      );
      assertEquals(err.code, "integrity");
    } finally {
      restore();
    }
  }
});

// ---------------------------------------------------------------------------------------------
// 5. UI overlay `prepareDesktopUpdate` delta support + fallback.

Deno.test("updater: prepareDesktopUpdate applies signed delta for modified overlay file without fetching full file", async () => {
  const pair = await generateOtaKeyPair();
  const signingKey = await importOtaSigningKey(pair.privateKeyPem);

  const feed1 = await Deno.makeTempDir({ prefix: "denext_ov_f1_" });
  const feed2 = await Deno.makeTempDir({ prefix: "denext_ov_f2_" });
  const dataDir = await Deno.makeTempDir({ prefix: "denext_ov_data_" });

  const v1Js = new TextEncoder().encode("export const payload = '" + "A".repeat(40_000) + "';\n");
  const v2Js = new TextEncoder().encode("export const payload = '" + "A".repeat(40_000) + "!';\n");
  const html = new TextEncoder().encode("<html><body>hi</body></html>");

  await Deno.writeFile(join(feed1, "index.html"), html);
  await Deno.mkdir(join(feed1, "_denext/client"), { recursive: true });
  await Deno.writeFile(join(feed1, "_denext/client/app.js"), v1Js);
  const m1 = await writeOtaManifest(feed1, { sequence: 10 }, signingKey);

  await Deno.writeFile(join(feed2, "index.html"), html);
  await Deno.mkdir(join(feed2, "_denext/client"), { recursive: true });
  await Deno.writeFile(join(feed2, "_denext/client/app.js"), v2Js);
  const m2Base = await writeOtaManifest(feed2, { sequence: 20 }, signingKey);

  // Build signed delta for _denext/client/app.js from m1 -> m2
  const deltaBytes = await createBlockDelta(v1Js, v2Js);
  const deltaEntry = await signDeltaPatch(
    {
      fromVersion: m1.version,
      url: "https://feed.test/ui/deltas/app.dnxd",
      sha256: await sha256Hex(deltaBytes),
      size: deltaBytes.length,
      baseSha256: await sha256Hex(v1Js),
      targetSha256: await sha256Hex(v2Js),
    },
    signingKey,
    m2Base.version,
  );
  // Attach deltas array to m2 (signature covers core OtaManifest fields, delta carries its own sig)
  const m2WithDelta = { ...(await signOtaManifest(m2Base, signingKey)), deltas: [deltaEntry] };

  const config: DesktopUpdaterConfig = {
    feedUrl: "https://feed.test/ui",
    publicKey: pair.publicKey,
    dataDir,
  };

  let activeFeed = 1;
  const v2FetchedUrls: string[] = [];
  const restore = mockFetch((url) => {
    if (activeFeed === 1) {
      if (url.endsWith("/_denext/ota.json")) return Response.json(m1);
      if (url.endsWith("/index.html")) return new Response(html as BodyInit);
      if (url.endsWith("/app.js")) return new Response(v1Js as BodyInit);
      return new Response("404", { status: 404 });
    }
    v2FetchedUrls.push(url);
    if (url.endsWith("/_denext/ota.json")) return Response.json(m2WithDelta);
    if (url.endsWith("/deltas/app.dnxd")) return new Response(deltaBytes as BodyInit);
    if (url.endsWith("/app.js")) {
      return new Response("should not fetch full app.js", { status: 500 });
    }
    return new Response("404", { status: 404 });
  });

  try {
    // Install v1 first
    const p1 = await prepareDesktopUpdate(config);
    await applyDesktopUpdate(p1.version, config);

    // Upgrade to v2: index.html is reused, app.js is reconstructed via delta!
    activeFeed = 2;
    const p2 = await prepareDesktopUpdate(config);
    assertEquals(p2.version, m2Base.version);
    assertEquals(v2FetchedUrls, [
      "https://feed.test/ui/_denext/ota.json",
      "https://feed.test/ui/deltas/app.dnxd",
    ]);

    await applyDesktopUpdate(p2.version, config);
    const installedJs = await Deno.readFile(
      join(dataDir, "versions", p2.version, "_denext/client/app.js"),
    );
    assertEquals(installedJs, v2Js);
  } finally {
    restore();
    await Deno.remove(feed1, { recursive: true }).catch(() => {});
    await Deno.remove(feed2, { recursive: true }).catch(() => {});
    await Deno.remove(dataDir, { recursive: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------------------------
// 6. Edge-case validation, malformed varints/opcodes, hash collisions, and key formats.

Deno.test("updater-delta: rejects invalid blockSize, header fields, varints, opcodes, bounds, and caps", async () => {
  const oldBytes = pseudoRandomBytes(2048, 0x5555);
  const newBytes = oldBytes.slice();
  newBytes[50] ^= 0xff;

  // Invalid blockSize in createBlockDelta
  const eBsLow = await assertRejects(
    () => createBlockDelta(oldBytes, newBytes, { blockSize: 8 }),
    DeltaPatchError,
  );
  assertEquals(eBsLow.code, "invalid_format");
  await assertRejects(
    () => createBlockDelta(oldBytes, newBytes, { blockSize: 2 * 1024 * 1024 }),
    DeltaPatchError,
  );

  // Rolling hash collision (same Adler-16 (a=2, b=30), different bytes) -> exercises findMatchingBlock miss
  const blkA = new Uint8Array(16);
  blkA[1] = 2;
  const blkB = new Uint8Array(16);
  blkB[0] = 1;
  blkB[2] = 1;
  const collDelta = await createBlockDelta(blkA, blkB, { blockSize: 16 });
  assertEquals(await applyBlockDelta(blkA, collDelta), blkB);

  const valid = await createBlockDelta(oldBytes, newBytes);
  const hdr = valid.slice(0, 84);

  const makePatched = (ops: number[], targetSize = 10) => {
    const out = new Uint8Array(84 + ops.length);
    out.set(hdr, 0);
    new DataView(out.buffer).setBigUint64(12, BigInt(targetSize), false);
    out.set(ops, 84);
    return out;
  };

  // Truncated header (< 85 bytes)
  await assertRejects(() => applyBlockDelta(oldBytes, new Uint8Array(40)), DeltaPatchError);

  // targetSize > Number.MAX_SAFE_INTEGER
  const hugeTarget = valid.slice();
  new DataView(hugeTarget.buffer).setBigUint64(12, 0xffff_ffff_ffff_ffffn, false);
  const eHuge = await assertRejects(() => applyBlockDelta(oldBytes, hugeTarget), DeltaPatchError);
  assertEquals(eHuge.code, "size_exceeded");

  // Non-zero flags & invalid header blockSize
  const badFlags = valid.slice();
  new DataView(badFlags.buffer).setUint16(6, 1, false);
  await assertRejects(() => applyBlockDelta(oldBytes, badFlags), DeltaPatchError);

  const badHdrBs = valid.slice();
  new DataView(badHdrBs.buffer).setUint32(8, 4, false);
  await assertRejects(() => applyBlockDelta(oldBytes, badHdrBs), DeltaPatchError);

  // expectedBaseSha256 & expectedTargetSha256 mismatches
  const eExpBase = await assertRejects(
    () => applyBlockDelta(oldBytes, valid, { expectedBaseSha256: "0".repeat(64) }),
    DeltaPatchError,
  );
  assertEquals(eExpBase.code, "base_mismatch");
  const eExpTgt = await assertRejects(
    () => applyBlockDelta(oldBytes, valid, { expectedTargetSha256: "f".repeat(64) }),
    DeltaPatchError,
  );
  assertEquals(eExpTgt.code, "target_mismatch");

  // Varint errors: truncated, non-canonical (0x80 0x00), > MAX_SAFE_INTEGER, overlong (8 continuation bytes)
  await assertRejects(() => applyBlockDelta(oldBytes, makePatched([0x01, 0x80])), DeltaPatchError);
  await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x01, 0x80, 0x00, 0x01, 0x00])),
    DeltaPatchError,
  );
  await assertRejects(
    () =>
      applyBlockDelta(
        oldBytes,
        makePatched([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x00]),
      ),
    DeltaPatchError,
  );
  await assertRejects(
    () =>
      applyBlockDelta(
        oldBytes,
        makePatched([0x01, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0x00]),
      ),
    DeltaPatchError,
  );

  // COPY zero-length & COPY output-bounds exceeded
  await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x01, 0x00, 0x00, 0x00])),
    DeltaPatchError,
  );
  const eCopyOut = await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x01, 0x00, 0x20, 0x00], 10)),
    DeltaPatchError,
  );
  assertEquals(eCopyOut.code, "bounds_exceeded");

  // INSERT zero-length, truncated literal bytes, output-bounds exceeded
  await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x02, 0x00, 0x00])),
    DeltaPatchError,
  );
  const eInsTrunc = await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x02, 0x05, 0xaa, 0x00], 10)),
    DeltaPatchError,
  );
  assertEquals(eInsTrunc.code, "bounds_exceeded");
  const eInsOut = await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x02, 0x04, 1, 2, 3, 4, 0x00], 2)),
    DeltaPatchError,
  );
  assertEquals(eInsOut.code, "bounds_exceeded");

  // maxOperations exceeded, unknown opcode, missing OP_END, short output size
  const eMaxOps = await assertRejects(
    () => applyBlockDelta(oldBytes, valid, { maxOperations: 1 }),
    DeltaPatchError,
  );
  assertEquals(eMaxOps.code, "size_exceeded");
  await assertRejects(() => applyBlockDelta(oldBytes, makePatched([0x99, 0x00])), DeltaPatchError);
  await assertRejects(
    () => applyBlockDelta(oldBytes, valid.subarray(0, valid.length - 1)),
    DeltaPatchError,
  );
  await assertRejects(
    () => applyBlockDelta(oldBytes, makePatched([0x02, 0x01, 0xaa, 0x00], 10)),
    DeltaPatchError,
  );
});

Deno.test("updater-delta: key formats (raw 32-byte Ed25519, PEM), guard/selector & archive signature edge cases", async () => {
  const ed = await generateEd25519KeyPair();
  const spkiBytes = Uint8Array.from(atob(ed.publicKey), (c) => c.charCodeAt(0));
  const raw32B64 = btoa(String.fromCharCode(...spkiBytes.subarray(12)));
  const pem = `-----BEGIN PUBLIC KEY-----\n${ed.publicKey}\n-----END PUBLIC KEY-----`;

  // Import raw 32-byte Ed25519 key & PEM key
  const rawKey = await importDeltaVerifyKey(raw32B64);
  const pemKey = await importDeltaVerifyKey(pem);
  const payload = new TextEncoder().encode("verify-me");
  const sig = await signDeltaPayloadBytes(ed.privateKey, payload);
  assertEquals(await verifyDeltaPayloadBytes(rawKey, sig, payload), true);
  assertEquals(await verifyDeltaPayloadBytes(pemKey, sig, payload), true);
  assertEquals(await verifyDeltaPayloadBytes(rawKey, "not!valid!base64", payload), false);

  // 44-byte non-Ed25519 SPKI DER hits isEd25519SpkiDer mismatch branch
  const bogus44 = new Uint8Array(44);
  bogus44[0] = 0x31;
  await assertRejects(() => importDeltaVerifyKey(btoa(String.fromCharCode(...bogus44))));

  // isDeltaPatchEntry / selectDeltaPatch invalid inputs
  assertEquals(isDeltaPatchEntry(null), false);
  assertEquals(selectDeltaPatch(null, "1.0.0", "a".repeat(64)), null);
  assertEquals(selectDeltaPatch({ deltas: [null as never] }, "1.0.0", "a".repeat(64)), null);
  assertEquals(await verifyDeltaPatchSignature({} as DeltaPatchEntry, ed.publicKey), false);

  // verifyDeltaPatchSignature with invalid key string returns false
  const dummyEntry: DeltaPatchEntry = {
    fromVersion: "1.0.0",
    url: "https://example.test/a.dnxd",
    sha256: "a".repeat(64),
    signature: sig,
    size: 100,
    baseSha256: "b".repeat(64),
    targetSha256: "c".repeat(64),
  };
  assertEquals(await verifyDeltaPatchSignature(dummyEntry, "!!!bad-key!!!"), false);

  // verifyArchiveSignature: digest-signed archive + bad public key
  const archive = new TextEncoder().encode("archive-contents");
  const digestBytes = new TextEncoder().encode(await sha256Hex(archive));
  const digestSig = await signDeltaPayloadBytes(ed.privateKey, digestBytes);
  assertEquals(await verifyArchiveSignature(archive, digestSig, ed.publicKey), true);
  assertEquals(await verifyArchiveSignature(archive, digestSig, "!!!bad-key!!!"), false);
});

Deno.test("updater: downloadAppArchiveWithDelta covers relative URLs, basePath reads, size/sig/target mismatches, and full-archive staging", async () => {
  const ed = await generateEd25519KeyPair();
  const oldArchive = pseudoRandomBytes(32 * 1024, 0x3333);
  const newArchive = oldArchive.slice();
  newArchive[1234] ^= 0xee;

  const deltaBytes = await createBlockDelta(oldArchive, newArchive);
  const oldSha = await sha256Hex(oldArchive);
  const newSha = await sha256Hex(newArchive);
  const archiveSig = await signDeltaPayloadBytes(ed.privateKey, newArchive);
  const deltaEntry = await signDeltaPatch(
    {
      fromVersion: "1.0.0",
      url: "/patches/1.0.0-1.1.0.dnxd",
      sha256: await sha256Hex(deltaBytes),
      size: deltaBytes.length,
      baseSha256: oldSha,
      targetSha256: newSha,
    },
    ed.privateKey,
    "1.1.0",
  );

  // 1. Missing/invalid target archive metadata throws DesktopUpdateError("invalid").
  const errMeta = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: { version: "1.1.0", url: "", sha256: "short", size: -1 },
        publicKey: ed.publicKey,
      }),
    DesktopUpdateError,
  );
  assertEquals(errMeta.code, "invalid");

  // 2. Relative URL without baseUrl throws DesktopUpdateError("invalid").
  const errRel = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "rel/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
          signature: archiveSig,
        },
        publicKey: ed.publicKey,
      }),
    DesktopUpdateError,
  );
  assertEquals(errRel.code, "invalid");

  // 2b. Unsigned target archive fails closed with DesktopUpdateError("unsigned").
  const errUnsigned = await assertRejects(
    () =>
      downloadAppArchiveWithDelta({
        manifest: {
          version: "1.1.0",
          url: "https://updates.test/full.tar.gz",
          sha256: newSha,
          size: newArchive.length,
        },
        publicKey: ed.publicKey,
      }),
    DesktopUpdateError,
  );
  assertEquals(errUnsigned.code, "unsigned");

  const tmp = await Deno.makeTempDir({ prefix: "denext_delta_cov_" });
  try {
    // 3. Relative URL + currentBasePath from disk + no stagingPath + signed target -> delta succeeds.
    const basePath = join(tmp, "base.tar.gz");
    await Deno.writeFile(basePath, oldArchive);
    {
      const fetched: string[] = [];
      const restore = mockFetch((url) => {
        fetched.push(url);
        return new Response(deltaBytes as BodyInit, { status: 200 });
      });
      try {
        const res = await downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "/releases/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
            deltas: [deltaEntry],
          },
          publicKey: ed.publicKey,
          currentVersion: "1.0.0",
          currentBasePath: basePath,
          baseUrl: "https://updates.test/base/",
        });
        assertEquals(res.usedDelta, true);
        assertEquals(res.stagedPath, undefined);
        assertEquals(fetched, ["https://updates.test/base/patches/1.0.0-1.1.0.dnxd"]);
      } finally {
        restore();
      }
    }

    // 4. Unreadable currentBasePath -> invokes onDeltaFallback, falls back to full archive & stages atomically.
    const fullStagePath = join(tmp, "full-staged.tar.gz");
    {
      const reasons: string[] = [];
      const restore = mockFetch(() => new Response(newArchive as BodyInit, { status: 200 }));
      try {
        const res = await downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "/releases/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
            deltas: [deltaEntry],
          },
          publicKey: ed.publicKey,
          currentVersion: "1.0.0",
          currentBasePath: join(tmp, "does-not-exist.tar.gz"),
          baseUrl: "https://updates.test",
          stagingPath: fullStagePath,
          onDeltaFallback: (r) => reasons.push(r),
        });
        assertEquals(res.usedDelta, false);
        assertEquals(res.stagedPath, fullStagePath);
        assert(reasons[0]?.includes("base image unreadable"));
        assertEquals(await Deno.readFile(fullStagePath), newArchive);
      } finally {
        restore();
      }
    }

    // 5. currentVersion with neither currentBaseBytes nor currentBasePath, and currentBaseBytes with no matching delta.
    {
      const restore = mockFetch(() => new Response(newArchive as BodyInit, { status: 200 }));
      try {
        const noBase = await downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "https://updates.test/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
          },
          publicKey: ed.publicKey,
          currentVersion: "1.0.0",
        });
        assertEquals(noBase.usedDelta, false);
        assertEquals(noBase.fallbackReason, undefined);

        const noDelta = await downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "https://updates.test/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
          },
          publicKey: ed.publicKey,
          currentVersion: "1.0.0",
          currentBaseBytes: oldArchive,
        });
        assertEquals(noDelta.usedDelta, false);
        assertEquals(noDelta.fallbackReason, undefined);
      } finally {
        restore();
      }
    }

    // 6. Delta targetSha256 mismatch -> fallback to full archive.
    {
      const wrongTargetDelta = await signDeltaPatch(
        {
          fromVersion: "1.0.0",
          url: "https://updates.test/patch.dnxd",
          sha256: await sha256Hex(deltaBytes),
          size: deltaBytes.length,
          baseSha256: oldSha,
          targetSha256: "f".repeat(64),
        },
        ed.privateKey,
        "1.1.0",
      );
      const restore = mockFetch(() => new Response(newArchive as BodyInit, { status: 200 }));
      try {
        const res = await downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "https://updates.test/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
            deltas: [wrongTargetDelta],
          },
          publicKey: ed.publicKey,
          currentVersion: "1.0.0",
          currentBaseBytes: oldArchive,
        });
        assertEquals(res.usedDelta, false);
        assert(res.fallbackReason?.includes("targetSha256"));
      } finally {
        restore();
      }
    }

    // 7. Delta truncated (shorter than declared size) & oversized (> declared size) -> fallback to full archive.
    for (
      const [payload, expectedMsg] of [
        [deltaBytes.subarray(0, deltaBytes.length - 4), "does not match declared"],
        [new Uint8Array(deltaBytes.length + 10), "exceeds declared size"],
      ] as const
    ) {
      const restore = mockFetch((url) => {
        if (url.endsWith(".dnxd")) return new Response(payload as BodyInit, { status: 200 });
        return new Response(newArchive as BodyInit, { status: 200 });
      });
      try {
        const res = await downloadAppArchiveWithDelta({
          manifest: {
            version: "1.1.0",
            url: "https://updates.test/full.tar.gz",
            sha256: newSha,
            size: newArchive.length,
            signature: archiveSig,
            deltas: [deltaEntry],
          },
          publicKey: ed.publicKey,
          currentVersion: "1.0.0",
          currentBaseBytes: oldArchive,
          baseUrl: "https://updates.test",
        });
        assertEquals(res.usedDelta, false);
        assert(res.fallbackReason?.includes(expectedMsg), res.fallbackReason);
      } finally {
        restore();
      }
    }

    // 8. Reconstructed archive size mismatch (manifest size > actual) -> delta falls back, full archive fails integrity.
    {
      const reasons: string[] = [];
      const restore = mockFetch((url) => {
        if (url.endsWith(".dnxd")) return new Response(deltaBytes as BodyInit, { status: 200 });
        return new Response(newArchive as BodyInit, { status: 200 });
      });
      try {
        const err = await assertRejects(
          () =>
            downloadAppArchiveWithDelta({
              manifest: {
                version: "1.1.0",
                url: "https://updates.test/full.tar.gz",
                sha256: newSha,
                size: newArchive.length + 16,
                signature: archiveSig,
                deltas: [deltaEntry],
              },
              publicKey: ed.publicKey,
              currentVersion: "1.0.0",
              currentBaseBytes: oldArchive,
              baseUrl: "https://updates.test",
              onDeltaFallback: (r) => reasons.push(r),
            }),
          DesktopUpdateError,
        );
        assertEquals(err.code, "integrity");
        assert(reasons[0]?.includes("reconstructed archive size"), reasons[0]);
      } finally {
        restore();
      }
    }

    // 9. Bad target archive signature -> delta verifyReconstructedArchive fails & falls back, full archive throws "signature".
    {
      const reasons: string[] = [];
      const restore = mockFetch((url) => {
        if (url.endsWith(".dnxd")) return new Response(deltaBytes as BodyInit, { status: 200 });
        return new Response(newArchive as BodyInit, { status: 200 });
      });
      try {
        const err = await assertRejects(
          () =>
            downloadAppArchiveWithDelta({
              manifest: {
                version: "1.1.0",
                url: "https://updates.test/full.tar.gz",
                sha256: newSha,
                size: newArchive.length,
                signature: "AAAA".repeat(16),
                deltas: [deltaEntry],
              },
              publicKey: ed.publicKey,
              currentVersion: "1.0.0",
              currentBaseBytes: oldArchive,
              baseUrl: "https://updates.test",
              onDeltaFallback: (r) => reasons.push(r),
            }),
          DesktopUpdateError,
        );
        assertEquals(err.code, "signature");
        assert(reasons[0]?.includes("reconstructed archive signature"), reasons[0]);
      } finally {
        restore();
      }
    }

    // 10. Full archive response with null body (hits readBounded empty body) and oversized full archive.
    {
      const restore = mockFetch(() => new Response(null, { status: 200 }));
      try {
        const err = await assertRejects(
          () =>
            downloadAppArchiveWithDelta({
              manifest: {
                version: "1.1.0",
                url: "https://updates.test/full.tar.gz",
                sha256: newSha,
                size: newArchive.length,
                signature: archiveSig,
              },
              publicKey: ed.publicKey,
            }),
          DesktopUpdateError,
        );
        assertEquals(err.code, "integrity");
      } finally {
        restore();
      }
    }
    {
      const tooBig = new Uint8Array(newArchive.length + 10);
      const restore = mockFetch(() => new Response(tooBig as BodyInit, { status: 200 }));
      try {
        const err = await assertRejects(
          () =>
            downloadAppArchiveWithDelta({
              manifest: {
                version: "1.1.0",
                url: "https://updates.test/full.tar.gz",
                sha256: newSha,
                size: newArchive.length,
                signature: archiveSig,
              },
              publicKey: ed.publicKey,
            }),
          DesktopUpdateError,
        );
        assertEquals(err.code, "integrity");
      } finally {
        restore();
      }
    }
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
});

Deno.test("updater: prepareDesktopUpdate overlay delta falls back on bad sig, truncated/corrupt/404 delta, and target size mismatch", async () => {
  const pair = await generateOtaKeyPair();
  const signingKey = await importOtaSigningKey(pair.privateKeyPem);

  const feed1 = await Deno.makeTempDir({ prefix: "denext_ov_fb1_" });
  const feed2 = await Deno.makeTempDir({ prefix: "denext_ov_fb2_" });
  const dataDir = await Deno.makeTempDir({ prefix: "denext_ov_fb_data_" });

  const html = new TextEncoder().encode("<html><body>hi</body></html>");
  const v1Js = new TextEncoder().encode("export const x = '" + "B".repeat(20_000) + "';\n");
  const v2Js = new TextEncoder().encode("export const x = '" + "B".repeat(20_000) + "?';\n");

  await Deno.writeFile(join(feed1, "index.html"), html);
  await Deno.mkdir(join(feed1, "_denext/client"), { recursive: true });
  await Deno.writeFile(join(feed1, "_denext/client/app.js"), v1Js);
  const m1 = await writeOtaManifest(feed1, { sequence: 10 }, signingKey);

  await Deno.writeFile(join(feed2, "index.html"), html);
  await Deno.mkdir(join(feed2, "_denext/client"), { recursive: true });
  await Deno.writeFile(join(feed2, "_denext/client/app.js"), v2Js);
  const m2Base = await writeOtaManifest(feed2, { sequence: 20 }, signingKey);
  const m2Signed = await signOtaManifest(m2Base, signingKey);

  const deltaBytes = await createBlockDelta(v1Js, v2Js);
  const validDelta = await signDeltaPatch(
    {
      fromVersion: m1.version,
      url: "https://feed.test/ui/deltas/app.dnxd",
      sha256: await sha256Hex(deltaBytes),
      size: deltaBytes.length,
      baseSha256: await sha256Hex(v1Js),
      targetSha256: await sha256Hex(v2Js),
    },
    signingKey,
    m2Signed.version,
  );

  const config: DesktopUpdaterConfig = {
    feedUrl: "https://feed.test/ui",
    publicKey: pair.publicKey,
    dataDir,
  };

  try {
    // Install v1
    {
      const restore = mockFetch((url) => {
        if (url.endsWith("/_denext/ota.json")) return Response.json(m1);
        if (url.endsWith("/index.html")) return new Response(html as BodyInit);
        if (url.endsWith("/app.js")) return new Response(v1Js as BodyInit);
        return new Response("404", { status: 404 });
      });
      try {
        const p1 = await prepareDesktopUpdate(config);
        await applyDesktopUpdate(p1.version, config);
      } finally {
        restore();
      }
    }

    const scenarios: Array<{
      name: string;
      delta: DeltaPatchEntry;
      deltaResponse: () => Response;
    }> = [
      {
        name: "bad delta signature",
        delta: { ...validDelta, signature: "AAAA".repeat(16) },
        deltaResponse: () => new Response(deltaBytes as BodyInit),
      },
      {
        name: "delta HTTP 500 (caught)",
        delta: validDelta,
        deltaResponse: () => new Response("err", { status: 500 }),
      },
      {
        name: "truncated delta",
        delta: validDelta,
        deltaResponse: () =>
          new Response(deltaBytes.subarray(0, deltaBytes.length - 3) as BodyInit),
      },
      {
        name: "corrupt delta (same size, bad sha256)",
        delta: validDelta,
        deltaResponse: () => {
          const bad = deltaBytes.slice();
          bad[bad.length - 2] ^= 0xff;
          return new Response(bad as BodyInit);
        },
      },
    ];

    for (const sc of scenarios) {
      let fetchedFullAppJs = false;
      const restore = mockFetch((url) => {
        if (url.endsWith("/_denext/ota.json")) {
          return Response.json({ ...m2Signed, deltas: [sc.delta] });
        }
        if (url.endsWith("/deltas/app.dnxd")) return sc.deltaResponse();
        if (url.endsWith("/app.js")) {
          fetchedFullAppJs = true;
          return new Response(v2Js as BodyInit);
        }
        return new Response("404", { status: 404 });
      });
      try {
        const prep = await prepareDesktopUpdate(config);
        assertEquals(prep.version, m2Signed.version, sc.name);
        assertEquals(fetchedFullAppJs, true, `${sc.name} should fall back to full file`);
      } finally {
        restore();
      }
    }

    // Reconstructed length != manifest declared file.size -> returns null, falls back to full file
    {
      const inflatedFiles = m2Base.files.map((f) =>
        f.path === "_denext/client/app.js" ? { ...f, size: f.size + 10 } : f
      );
      const inflatedVersion = await otaManifestVersion(inflatedFiles);
      const inflatedManifest = await signOtaManifest(
        { ...m2Base, version: inflatedVersion, files: inflatedFiles },
        signingKey,
      );
      const inflatedDelta = await signDeltaPatch(
        {
          fromVersion: m1.version,
          url: "https://feed.test/ui/deltas/app.dnxd",
          sha256: await sha256Hex(deltaBytes),
          size: deltaBytes.length,
          baseSha256: await sha256Hex(v1Js),
          targetSha256: await sha256Hex(v2Js),
        },
        signingKey,
        inflatedVersion,
      );
      let fetchedFullAppJs = false;
      const restore = mockFetch((url) => {
        if (url.endsWith("/_denext/ota.json")) {
          return Response.json({ ...inflatedManifest, deltas: [inflatedDelta] });
        }
        if (url.endsWith("/deltas/app.dnxd")) return new Response(deltaBytes as BodyInit);
        if (url.endsWith("/app.js")) {
          fetchedFullAppJs = true;
          return new Response(v2Js as BodyInit);
        }
        return new Response("404", { status: 404 });
      });
      try {
        const prep = await prepareDesktopUpdate(config);
        assertEquals(prep.version, inflatedVersion);
        assertEquals(fetchedFullAppJs, true);
      } finally {
        restore();
      }
    }

    // Extra updater trust/storage guards: invalid pqcPublicKey, non-object bundle.json, corrupt stored manifest
    await Deno.writeTextFile(join(dataDir, "bundle.json"), "null");
    {
      const restore = mockFetch(() => Response.json(m2Signed));
      try {
        const errPqc = await assertRejects(
          () => checkForDesktopUpdate({ ...config, pqcPublicKey: "not-a-valid-key" }),
          DesktopUpdateError,
        );
        assertEquals(errPqc.code, "signature");
      } finally {
        restore();
      }
    }
    // Corrupt the active v1 overlay's stored manifest to non-JSON -> openDesktopUi withdraws it
    await Deno.writeTextFile(
      join(dataDir, "versions", m1.version, "_denext/ota.json"),
      "{not-json",
    );
    const ui = await openDesktopUi(feed1, config);
    assertEquals(ui.overlay, null);
  } finally {
    await Deno.remove(feed1, { recursive: true }).catch(() => {});
    await Deno.remove(feed2, { recursive: true }).catch(() => {});
    await Deno.remove(dataDir, { recursive: true }).catch(() => {});
  }
});
