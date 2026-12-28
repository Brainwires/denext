/**
 * Signed binary block-diff delta patches for the Deno Desktop updater (`DNXD` v1).
 *
 * Produces and applies compact binary patches between two versions of an app archive or bundle
 * using a rolling-hash block matcher (`COPY` from base + `INSERT` literal runs), verified with
 * SHA-256 over both the base and reconstructed target bytes plus Ed25519 / ECDSA P-256 / PQC
 * detached signatures.
 *
 * Binary layout (`DNXD` v1):
 * - Bytes  0..4 : ASCII magic `"DNXD"`
 * - Bytes  4..6 : uint16 BE format version (`1`)
 * - Bytes  6..8 : uint16 BE flags (`0`, reserved)
 * - Bytes  8..12: uint32 BE block size
 * - Bytes 12..20: uint64 BE target byte length
 * - Bytes 20..52: 32-byte SHA-256 of base (`oldBytes`)
 * - Bytes 52..84: 32-byte SHA-256 of target (`newBytes`)
 * - Bytes 84..  : operation stream terminated by `OP_END (0x00)`:
 *     - `0x01` (`OP_COPY`): varint `srcOffset`, varint `len`
 *     - `0x02` (`OP_INSERT`): varint `len`, `len` raw literal bytes
 *     - `0x00` (`OP_END`): end of stream (must be final byte)
 *
 * @module
 */

import { sha256Hex } from "@denext/mobile/ota-manifest";
import {
  importVerifyingKeyDer,
  signWithKey,
  verifyWithKey,
} from "@denext/runtime/signing-algorithms";

/** Four-byte ASCII magic header for Denext binary delta patches. */
export const DELTA_MAGIC = "DNXD";

/** Current binary delta format version. */
export const DELTA_FORMAT_VERSION = 1;

/** Fixed binary header length in bytes. */
const HEADER_SIZE = 84;

/** Default rolling-hash block size (1 KiB balances index size and edit granularity). */
const DEFAULT_BLOCK_SIZE = 1024;

/** Minimum allowed block size in bytes. */
const MIN_BLOCK_SIZE = 16;

/** Maximum allowed block size in bytes (1 MiB). */
const MAX_BLOCK_SIZE = 1024 * 1024;

/** Default maximum reconstructed target size (512 MiB) to guard against zip-bomb allocations. */
const DEFAULT_MAX_TARGET_BYTES = 512 * 1024 * 1024;

/** Default maximum operation count per patch to bound CPU work on adversarial inputs. */
const DEFAULT_MAX_OPERATIONS = 10_000_000;

/** Cap candidates per rolling-hash bucket so low-entropy inputs stay O(N). */
const MAX_BUCKET_CANDIDATES = 16;

const OP_END = 0x00;
const OP_COPY = 0x01;
const OP_INSERT = 0x02;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Standard 12-byte SPKI prefix for a raw 32-byte Ed25519 public key (OID 1.3.101.112). */
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30,
  0x2a,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x03,
  0x21,
  0x00,
]);

/** Machine-readable reason why a delta patch operation failed. */
export type DeltaPatchErrorCode =
  | "invalid_format"
  | "unsupported_version"
  | "size_exceeded"
  | "bounds_exceeded"
  | "base_mismatch"
  | "target_mismatch"
  | "signature"
  | "integrity";

/** An error thrown when creating, validating, verifying, or applying a delta patch. */
export class DeltaPatchError extends Error {
  /** Always `"DeltaPatchError"`. */
  override readonly name = "DeltaPatchError";

  /**
   * Create a delta patch error.
   *
   * @param code Machine-readable error code.
   * @param message Human-readable explanation.
   */
  constructor(readonly code: DeltaPatchErrorCode, message: string) {
    super(message);
  }
}

/** Options for {@linkcode createBlockDelta}. */
export interface CreateBlockDeltaOptions {
  /** Rolling-hash block size in bytes (16..1048576, default 1024). */
  readonly blockSize?: number;
}

/** Options for {@linkcode applyBlockDelta}. */
export interface ApplyBlockDeltaOptions {
  /** Maximum reconstructed target size in bytes (default 512 MiB). */
  readonly maxTargetBytes?: number;
  /** Maximum number of COPY/INSERT operations permitted (default 10 000 000). */
  readonly maxOperations?: number;
  /** Optional expected lowercase hex SHA-256 of `oldBytes` (cross-checked with patch header). */
  readonly expectedBaseSha256?: string;
  /** Optional expected lowercase hex SHA-256 of reconstructed target (cross-checked with header). */
  readonly expectedTargetSha256?: string;
}

/** A signed delta patch entry advertised in a release manifest. */
export interface DeltaPatchEntry {
  /** Version this patch upgrades FROM (matches the currently installed version). */
  readonly fromVersion: string;
  /** Download URL of the `.dnxd` delta patch (absolute URL or relative to the feed URL). */
  readonly url: string;
  /** Lowercase hex SHA-256 of the delta patch bytes. */
  readonly sha256: string;
  /** Standard base64 signature (Ed25519, ECDSA P-256, or PQC) over {@linkcode deltaSignaturePayload}. */
  readonly signature: string;
  /** Exact byte length of the delta patch file. */
  readonly size: number;
  /** Lowercase hex SHA-256 of the base (installed) archive/image bytes. */
  readonly baseSha256: string;
  /** Lowercase hex SHA-256 of the reconstructed target archive/image bytes. */
  readonly targetSha256: string;
  /** Optional target platform identifier (`"macos"`, `"windows"`, `"linux"`, or `<os>-<arch>`). */
  readonly platform?: string;
}

/** Minimal manifest shape accepted by {@linkcode selectDeltaPatch}. */
export interface DeltaManifestLike {
  /** Top-level delta patch entries. */
  readonly deltas?: ReadonlyArray<DeltaPatchEntry>;
  /** Optional per-platform artifact blocks, each with optional `deltas`. */
  readonly platforms?: Readonly<
    Record<string, { readonly deltas?: ReadonlyArray<DeltaPatchEntry> }>
  >;
}

// ---------------------------------------------------------------------------------------------
// Low-level binary and digest helpers.

async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesEqualAt(
  a: Uint8Array,
  aOff: number,
  b: Uint8Array,
  bOff: number,
  len: number,
): boolean {
  for (let i = 0; i < len; i++) {
    if (a[aOff + i] !== b[bOff + i]) return false;
  }
  return true;
}

function encodeVarint(value: number, out: number[]): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DeltaPatchError("invalid_format", `invalid varint value: ${value}`);
  }
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
}

function decodeVarint(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let multiplier = 1;
  let pos = offset;
  for (let i = 0; i < 8; i++) {
    if (pos >= bytes.length) {
      throw new DeltaPatchError("invalid_format", "truncated varint in delta patch");
    }
    const byte = bytes[pos++];
    value += (byte & 0x7f) * multiplier;
    if (!Number.isSafeInteger(value)) {
      throw new DeltaPatchError("invalid_format", "varint exceeds Number.MAX_SAFE_INTEGER");
    }
    if ((byte & 0x80) === 0) {
      // Reject non-canonical trailing zero continuation bytes (e.g. 0x80 0x00).
      if (i > 0 && byte === 0) {
        throw new DeltaPatchError("invalid_format", "non-canonical varint encoding");
      }
      return { value, next: pos };
    }
    multiplier *= 128;
  }
  throw new DeltaPatchError("invalid_format", "overlong varint in delta patch");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const clean = text.trim();
  if (!clean || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new DeltaPatchError("signature", "signature or key is not valid base64");
  }
  return Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
}

// ---------------------------------------------------------------------------------------------
// Rolling hash (mod 2^16 Adler-style, exact & division-free).

interface RollingState {
  a: number;
  b: number;
}

function initRolling(bytes: Uint8Array, offset: number, windowSize: number): RollingState {
  let a = 0;
  let b = 0;
  const end = offset + windowSize;
  for (let i = offset; i < end; i++) {
    a = (a + bytes[i]) & 0xffff;
    b = (b + a) & 0xffff;
  }
  return { a, b };
}

function packRolling(state: RollingState): number {
  return ((state.b << 16) | state.a) >>> 0;
}

// ---------------------------------------------------------------------------------------------
// Block-diff creation & application.

type DeltaOp =
  | { readonly kind: "copy"; srcOffset: number; len: number }
  | { readonly kind: "insert"; offset: number; len: number };

interface ParsedDeltaHeader {
  version: number;
  flags: number;
  blockSize: number;
  targetSize: number;
  baseSha256: string;
  targetSha256: string;
}

function pushCopyOp(ops: DeltaOp[], srcOffset: number, len: number): void {
  if (len <= 0) return;
  const prev = ops[ops.length - 1];
  if (prev && prev.kind === "copy" && prev.srcOffset + prev.len === srcOffset) {
    prev.len += len;
    return;
  }
  ops.push({ kind: "copy", srcOffset, len });
}

function pushInsertOp(ops: DeltaOp[], offset: number, len: number): void {
  if (len <= 0) return;
  const prev = ops[ops.length - 1];
  if (prev && prev.kind === "insert" && prev.offset + prev.len === offset) {
    prev.len += len;
    return;
  }
  ops.push({ kind: "insert", offset, len });
}

function buildBlockIndex(oldBytes: Uint8Array, blockSize: number): Map<number, number[]> {
  const index = new Map<number, number[]>();
  for (let off = 0; off + blockSize <= oldBytes.length; off += blockSize) {
    const h = packRolling(initRolling(oldBytes, off, blockSize));
    const bucket = index.get(h);
    if (!bucket) {
      index.set(h, [off]);
    } else if (bucket.length < MAX_BUCKET_CANDIDATES) {
      bucket.push(off);
    }
  }
  return index;
}

function findMatchingBlock(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  pos: number,
  blockSize: number,
  candidates: readonly number[] | undefined,
): number {
  if (!candidates) return -1;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (bytesEqualAt(oldBytes, cand, newBytes, pos, blockSize)) return cand;
  }
  return -1;
}

function extendBlockMatch(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  pos: number,
  matchedSrc: number,
  literalStart: number,
  blockSize: number,
): { matchPos: number; matchSrc: number; matchLen: number } {
  let matchPos = pos;
  let matchSrc = matchedSrc;
  while (
    matchPos > literalStart &&
    matchSrc > 0 &&
    oldBytes[matchSrc - 1] === newBytes[matchPos - 1]
  ) {
    matchPos--;
    matchSrc--;
  }
  let matchLen = (pos - matchPos) + blockSize;
  while (
    matchSrc + matchLen < oldBytes.length &&
    matchPos + matchLen < newBytes.length &&
    oldBytes[matchSrc + matchLen] === newBytes[matchPos + matchLen]
  ) {
    matchLen++;
  }
  return { matchPos, matchSrc, matchLen };
}

function scanRollingOps(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  blockSize: number,
  ops: DeltaOp[],
): void {
  const index = buildBlockIndex(oldBytes, blockSize);
  const wMod = blockSize & 0xffff;
  let pos = 0;
  let literalStart = 0;
  let state = initRolling(newBytes, 0, blockSize);
  let stateValid = true;

  while (pos + blockSize <= newBytes.length) {
    if (!stateValid) {
      state = initRolling(newBytes, pos, blockSize);
      stateValid = true;
    }
    const matchedSrc = findMatchingBlock(
      oldBytes,
      newBytes,
      pos,
      blockSize,
      index.get(packRolling(state)),
    );
    if (matchedSrc !== -1) {
      const { matchPos, matchSrc, matchLen } = extendBlockMatch(
        oldBytes,
        newBytes,
        pos,
        matchedSrc,
        literalStart,
        blockSize,
      );
      if (matchPos > literalStart) pushInsertOp(ops, literalStart, matchPos - literalStart);
      pushCopyOp(ops, matchSrc, matchLen);
      pos = matchPos + matchLen;
      literalStart = pos;
      stateValid = false;
      continue;
    }
    if (pos + blockSize < newBytes.length) {
      const outByte = newBytes[pos];
      const inByte = newBytes[pos + blockSize];
      state.a = (state.a - outByte + inByte) & 0xffff;
      state.b = (state.b - ((wMod * outByte) & 0xffff) + state.a) & 0xffff;
    }
    pos++;
  }

  if (literalStart < newBytes.length) {
    pushInsertOp(ops, literalStart, newBytes.length - literalStart);
  }
}

function computeDeltaBodyBytes(ops: readonly DeltaOp[]): number {
  const opMeta: number[] = [];
  let totalBodyBytes = 1; // OP_END
  for (const op of ops) {
    opMeta.length = 0;
    if (op.kind === "copy") {
      encodeVarint(op.srcOffset, opMeta);
      encodeVarint(op.len, opMeta);
      totalBodyBytes += 1 + opMeta.length;
    } else {
      encodeVarint(op.len, opMeta);
      totalBodyBytes += 1 + opMeta.length + op.len;
    }
  }
  return totalBodyBytes;
}

function encodeDeltaPatch(
  newBytes: Uint8Array,
  ops: readonly DeltaOp[],
  blockSize: number,
  srcHash: Uint8Array,
  dstHash: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(HEADER_SIZE + computeDeltaBodyBytes(ops));
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = 0x44; // 'D'
  out[1] = 0x4e; // 'N'
  out[2] = 0x58; // 'X'
  out[3] = 0x44; // 'D'
  view.setUint16(4, DELTA_FORMAT_VERSION, false);
  view.setUint16(6, 0, false); // flags
  view.setUint32(8, blockSize, false);
  view.setBigUint64(12, BigInt(newBytes.length), false);
  out.set(srcHash, 20);
  out.set(dstHash, 52);

  const opMeta: number[] = [];
  let cursor = HEADER_SIZE;
  for (const op of ops) {
    opMeta.length = 0;
    if (op.kind === "copy") {
      out[cursor++] = OP_COPY;
      encodeVarint(op.srcOffset, opMeta);
      encodeVarint(op.len, opMeta);
      out.set(opMeta, cursor);
      cursor += opMeta.length;
    } else {
      out[cursor++] = OP_INSERT;
      encodeVarint(op.len, opMeta);
      out.set(opMeta, cursor);
      cursor += opMeta.length;
      out.set(newBytes.subarray(op.offset, op.offset + op.len), cursor);
      cursor += op.len;
    }
  }
  out[cursor] = OP_END;
  return out;
}

/**
 * Create a self-contained `DNXD` v1 binary delta patch transforming `oldBytes` into `newBytes`.
 *
 * Uses a rolling-hash block index over `oldBytes` with forward/backward match extension and op
 * coalescing so small edits in multi-megabyte binaries or archives produce compact patches.
 *
 * @param oldBytes Base (installed) bytes.
 * @param newBytes Target (new) bytes.
 * @param opts Optional tuning parameters (`blockSize`).
 * @returns The encoded `DNXD` binary delta patch.
 */
export async function createBlockDelta(
  oldBytes: Uint8Array,
  newBytes: Uint8Array,
  opts: CreateBlockDeltaOptions = {},
): Promise<Uint8Array> {
  const blockSize = opts.blockSize ?? DEFAULT_BLOCK_SIZE;
  if (
    !Number.isSafeInteger(blockSize) || blockSize < MIN_BLOCK_SIZE || blockSize > MAX_BLOCK_SIZE
  ) {
    throw new DeltaPatchError(
      "invalid_format",
      `blockSize must be an integer between ${MIN_BLOCK_SIZE} and ${MAX_BLOCK_SIZE}`,
    );
  }

  const [srcHash, dstHash] = await Promise.all([sha256Bytes(oldBytes), sha256Bytes(newBytes)]);
  const ops: DeltaOp[] = [];

  if (newBytes.length === 0) {
    // Empty target: header + OP_END only.
  } else if (
    oldBytes.length === newBytes.length &&
    bytesEqualAt(oldBytes, 0, newBytes, 0, oldBytes.length)
  ) {
    // Identical buffers (even when shorter than blockSize): single COPY op.
    pushCopyOp(ops, 0, oldBytes.length);
  } else if (oldBytes.length < blockSize || newBytes.length < blockSize) {
    pushInsertOp(ops, 0, newBytes.length);
  } else {
    scanRollingOps(oldBytes, newBytes, blockSize, ops);
  }

  return encodeDeltaPatch(newBytes, ops, blockSize, srcHash, dstHash);
}

function parseDeltaHeader(deltaBytes: Uint8Array): ParsedDeltaHeader {
  if (deltaBytes.length < HEADER_SIZE + 1) {
    throw new DeltaPatchError("invalid_format", "delta patch is shorter than the DNXD header");
  }
  if (
    deltaBytes[0] !== 0x44 ||
    deltaBytes[1] !== 0x4e ||
    deltaBytes[2] !== 0x58 ||
    deltaBytes[3] !== 0x44
  ) {
    throw new DeltaPatchError("invalid_format", "delta patch magic header is not DNXD");
  }
  const view = new DataView(deltaBytes.buffer, deltaBytes.byteOffset, deltaBytes.byteLength);
  const targetSizeBig = view.getBigUint64(12, false);
  if (targetSizeBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DeltaPatchError("size_exceeded", "delta target size exceeds safe integer range");
  }
  return {
    version: view.getUint16(4, false),
    flags: view.getUint16(6, false),
    blockSize: view.getUint32(8, false),
    targetSize: Number(targetSizeBig),
    baseSha256: bytesToHex(deltaBytes.subarray(20, 52)),
    targetSha256: bytesToHex(deltaBytes.subarray(52, 84)),
  };
}

function validateDeltaHeaderForApply(
  header: ParsedDeltaHeader,
  opts: ApplyBlockDeltaOptions,
  maxTargetBytes: number,
): void {
  if (header.version !== DELTA_FORMAT_VERSION) {
    throw new DeltaPatchError(
      "unsupported_version",
      `unsupported delta patch format version ${header.version} (expected ${DELTA_FORMAT_VERSION})`,
    );
  }
  if (header.flags !== 0) {
    throw new DeltaPatchError("invalid_format", `unsupported delta patch flags: ${header.flags}`);
  }
  if (header.blockSize < MIN_BLOCK_SIZE || header.blockSize > MAX_BLOCK_SIZE) {
    throw new DeltaPatchError(
      "invalid_format",
      `invalid delta patch blockSize: ${header.blockSize}`,
    );
  }
  if (header.targetSize > maxTargetBytes) {
    throw new DeltaPatchError(
      "size_exceeded",
      `delta target size ${header.targetSize} exceeds limit ${maxTargetBytes}`,
    );
  }
  if (opts.expectedBaseSha256 !== undefined) {
    const norm = opts.expectedBaseSha256.toLowerCase();
    if (header.baseSha256 !== norm) {
      throw new DeltaPatchError(
        "base_mismatch",
        `delta header base SHA-256 ${header.baseSha256} does not match expected ${norm}`,
      );
    }
  }
  if (opts.expectedTargetSha256 !== undefined) {
    const norm = opts.expectedTargetSha256.toLowerCase();
    if (header.targetSha256 !== norm) {
      throw new DeltaPatchError(
        "target_mismatch",
        `delta header target SHA-256 ${header.targetSha256} does not match expected ${norm}`,
      );
    }
  }
}

function applyCopyOperation(
  oldBytes: Uint8Array,
  deltaBytes: Uint8Array,
  output: Uint8Array,
  cursor: number,
  outPos: number,
): { cursor: number; outPos: number } {
  const offRes = decodeVarint(deltaBytes, cursor);
  const lenRes = decodeVarint(deltaBytes, offRes.next);
  const srcOffset = offRes.value;
  const len = lenRes.value;
  if (len === 0) {
    throw new DeltaPatchError("invalid_format", "COPY operation has zero length");
  }
  if (srcOffset > oldBytes.length || len > oldBytes.length - srcOffset) {
    throw new DeltaPatchError(
      "bounds_exceeded",
      `COPY(${srcOffset}, ${len}) exceeds base size ${oldBytes.length}`,
    );
  }
  if (len > output.length - outPos) {
    throw new DeltaPatchError(
      "bounds_exceeded",
      `COPY length ${len} at output offset ${outPos} exceeds target size ${output.length}`,
    );
  }
  output.set(oldBytes.subarray(srcOffset, srcOffset + len), outPos);
  return { cursor: lenRes.next, outPos: outPos + len };
}

function applyInsertOperation(
  deltaBytes: Uint8Array,
  output: Uint8Array,
  cursor: number,
  outPos: number,
): { cursor: number; outPos: number } {
  const lenRes = decodeVarint(deltaBytes, cursor);
  const dataStart = lenRes.next;
  const len = lenRes.value;
  if (len === 0) {
    throw new DeltaPatchError("invalid_format", "INSERT operation has zero length");
  }
  if (len > deltaBytes.length - dataStart) {
    throw new DeltaPatchError(
      "bounds_exceeded",
      `INSERT(${len}) exceeds remaining delta bytes`,
    );
  }
  if (len > output.length - outPos) {
    throw new DeltaPatchError(
      "bounds_exceeded",
      `INSERT length ${len} at output offset ${outPos} exceeds target size ${output.length}`,
    );
  }
  output.set(deltaBytes.subarray(dataStart, dataStart + len), outPos);
  return { cursor: dataStart + len, outPos: outPos + len };
}

function executeDeltaStream(
  oldBytes: Uint8Array,
  deltaBytes: Uint8Array,
  output: Uint8Array,
  maxOperations: number,
): number {
  let cursor = HEADER_SIZE;
  let outPos = 0;
  let opCount = 0;
  let sawEnd = false;

  while (cursor < deltaBytes.length) {
    const opcode = deltaBytes[cursor++];
    if (opcode === OP_END) {
      if (cursor !== deltaBytes.length) {
        throw new DeltaPatchError("invalid_format", "trailing bytes after DNXD end marker");
      }
      sawEnd = true;
      break;
    }

    opCount++;
    if (opCount > maxOperations) {
      throw new DeltaPatchError(
        "size_exceeded",
        `delta operation count exceeds limit ${maxOperations}`,
      );
    }

    if (opcode === OP_COPY) {
      ({ cursor, outPos } = applyCopyOperation(oldBytes, deltaBytes, output, cursor, outPos));
    } else if (opcode === OP_INSERT) {
      ({ cursor, outPos } = applyInsertOperation(deltaBytes, output, cursor, outPos));
    } else {
      throw new DeltaPatchError("invalid_format", `unknown DNXD opcode 0x${opcode.toString(16)}`);
    }
  }

  if (!sawEnd) {
    throw new DeltaPatchError("invalid_format", "delta patch ended without DNXD end marker");
  }
  return outPos;
}

/**
 * Apply a `DNXD` v1 binary delta patch to `oldBytes`, reconstructing the target bytes.
 *
 * Enforces strict bounds checks, memory/operation caps, and SHA-256 verification of both
 * `oldBytes` (base) and the reconstructed output (target) before returning.
 *
 * @param oldBytes Base (installed) bytes.
 * @param deltaBytes Encoded `DNXD` binary delta patch.
 * @param opts Optional safety caps and expected base/target SHA-256 digests.
 * @returns The verified reconstructed target bytes.
 * @throws {@linkcode DeltaPatchError} On any format, bounds, cap, or hash mismatch.
 */
export async function applyBlockDelta(
  oldBytes: Uint8Array,
  deltaBytes: Uint8Array,
  opts: ApplyBlockDeltaOptions = {},
): Promise<Uint8Array> {
  const maxTargetBytes = opts.maxTargetBytes ?? DEFAULT_MAX_TARGET_BYTES;
  const maxOperations = opts.maxOperations ?? DEFAULT_MAX_OPERATIONS;
  const header = parseDeltaHeader(deltaBytes);
  validateDeltaHeaderForApply(header, opts, maxTargetBytes);

  const actualBaseSha = await sha256Hex(oldBytes);
  if (actualBaseSha !== header.baseSha256) {
    throw new DeltaPatchError(
      "base_mismatch",
      `installed base SHA-256 ${actualBaseSha} does not match delta source ${header.baseSha256}`,
    );
  }

  const output = new Uint8Array(header.targetSize);
  const outPos = executeDeltaStream(oldBytes, deltaBytes, output, maxOperations);
  if (outPos !== header.targetSize) {
    throw new DeltaPatchError(
      "invalid_format",
      `delta produced ${outPos} bytes, expected ${header.targetSize}`,
    );
  }

  const actualTargetSha = await sha256Hex(output);
  if (actualTargetSha !== header.targetSha256) {
    throw new DeltaPatchError(
      "target_mismatch",
      `reconstructed target SHA-256 ${actualTargetSha} does not match expected ${header.targetSha256}`,
    );
  }

  return output;
}

// ---------------------------------------------------------------------------------------------
// Manifest helpers & cryptographic signing / verification (Ed25519 + ECDSA P-256 + PQC).

function isNonEmptySingleLine(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\r\n\0]/.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

/** Type guard validating the shape of a {@linkcode DeltaPatchEntry}. */
export function isDeltaPatchEntry(value: unknown): value is DeltaPatchEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  const hashesOk = isSha256Hex(e.sha256) && isSha256Hex(e.baseSha256) &&
    isSha256Hex(e.targetSha256);
  const sizeOk = typeof e.size === "number" && Number.isSafeInteger(e.size) && e.size > 0;
  const platformOk = e.platform === undefined ||
    (typeof e.platform === "string" && e.platform.length > 0);
  return isNonEmptySingleLine(e.fromVersion) && isNonEmptySingleLine(e.url) &&
    typeof e.signature === "string" && e.signature.length > 0 && hashesOk && sizeOk && platformOk;
}

function collectDeltaCandidates(manifest: DeltaManifestLike, platform?: string): unknown[] {
  const pool: unknown[] = [];
  if (platform && manifest.platforms && Object.hasOwn(manifest.platforms, platform)) {
    const platDeltas = manifest.platforms[platform]?.deltas;
    if (Array.isArray(platDeltas)) pool.push(...platDeltas);
  }
  if (Array.isArray(manifest.deltas)) {
    pool.push(...manifest.deltas);
  }
  return pool;
}

function isEligibleDeltaCandidate(
  candidate: unknown,
  currentVersion: string,
  baseSha: string,
  platform?: string,
): candidate is DeltaPatchEntry {
  if (!isDeltaPatchEntry(candidate)) return false;
  if (candidate.fromVersion !== currentVersion || candidate.baseSha256 !== baseSha) return false;
  return platform === undefined || candidate.platform === undefined ||
    candidate.platform === platform;
}

/**
 * Select the smallest eligible delta patch from `manifest` matching `currentVersion` and
 * `currentBaseSha256` (and optional `platform`), or `null` if none matches.
 *
 * Checks per-platform `manifest.platforms[platform].deltas` first when `platform` is given,
 * followed by top-level `manifest.deltas`.
 */
export function selectDeltaPatch(
  manifest: DeltaManifestLike | null | undefined,
  currentVersion: string,
  currentBaseSha256: string,
  platform?: string,
): DeltaPatchEntry | null {
  const baseSha = currentBaseSha256.toLowerCase();
  if (!manifest || !currentVersion || !SHA256_HEX_RE.test(baseSha)) return null;

  let best: DeltaPatchEntry | null = null;
  for (const candidate of collectDeltaCandidates(manifest, platform)) {
    if (!isEligibleDeltaCandidate(candidate, currentVersion, baseSha, platform)) continue;
    if (best === null || candidate.size < best.size) best = candidate;
  }
  return best;
}

/**
 * Canonical UTF-8 payload signed by {@linkcode DeltaPatchEntry.signature}.
 *
 * Binds `fromVersion`, optional `targetVersion`, `url`, `sha256`, `size`, `baseSha256`,
 * `targetSha256`, and optional `platform` so a delta patch cannot be substituted across versions,
 * URLs, bases, or targets.
 */
export function deltaSignaturePayload(
  entry: Pick<
    DeltaPatchEntry,
    "fromVersion" | "url" | "sha256" | "size" | "baseSha256" | "targetSha256" | "platform"
  >,
  targetVersion = "",
): Uint8Array {
  const lines = [
    "denext-delta-v1",
    entry.fromVersion,
    targetVersion,
    entry.url,
    entry.sha256,
    String(entry.size),
    entry.baseSha256,
    entry.targetSha256,
    ...(entry.platform ? [entry.platform] : []),
  ];
  return new TextEncoder().encode(lines.join("\n"));
}

function pemBody(text: string, label: string): Uint8Array | null {
  const m = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`).exec(text);
  return m ? fromBase64(m[1].replace(/\s+/g, "")) : null;
}

/** Whether SPKI DER encodes an Ed25519 key (OID 1.3.101.112 = `06 03 2b 65 70`). */
function isEd25519SpkiDer(der: Uint8Array): boolean {
  if (der.length !== 44) return false;
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i++) {
    if (der[i] !== ED25519_SPKI_PREFIX[i]) return false;
  }
  return true;
}

/**
 * Import a verifying public key (Ed25519, ECDSA P-256, ML-DSA-*, or SLH-DSA-*) from base64 SPKI,
 * `PUBLIC KEY` PEM, or raw 32-byte base64 Ed25519 public key.
 */
export async function importDeltaVerifyKey(publicKey: string): Promise<CryptoKey> {
  const der = pemBody(publicKey, "PUBLIC KEY") ?? fromBase64(publicKey);
  if (der.length === 32) {
    const spki = new Uint8Array(44);
    spki.set(ED25519_SPKI_PREFIX, 0);
    spki.set(der, ED25519_SPKI_PREFIX.length);
    return await crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
  }
  if (isEd25519SpkiDer(der)) {
    return await crypto.subtle.importKey(
      "spki",
      der as BufferSource,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
  }
  return (await importVerifyingKeyDer(der, false)).key;
}

/** Sign `payload` using either an Ed25519 key or any Denext signing key (ECDSA P-256 / PQC). */
export async function signDeltaPayloadBytes(
  privateKey: CryptoKey,
  payload: Uint8Array,
): Promise<string> {
  if (privateKey.algorithm.name.toUpperCase() === "ED25519") {
    const sig = new Uint8Array(
      await crypto.subtle.sign("Ed25519", privateKey, payload as BufferSource),
    );
    return toBase64(sig);
  }
  return toBase64(await signWithKey(privateKey, payload));
}

/** Verify a base64 `signature` over `payload` with an imported verifying key. */
export async function verifyDeltaPayloadBytes(
  publicKey: CryptoKey,
  signature: string,
  payload: Uint8Array,
): Promise<boolean> {
  try {
    const sigBytes = fromBase64(signature);
    if (publicKey.algorithm.name.toUpperCase() === "ED25519") {
      return await crypto.subtle.verify(
        "Ed25519",
        publicKey,
        sigBytes as BufferSource,
        payload as BufferSource,
      );
    }
    return await verifyWithKey(publicKey, sigBytes, payload);
  } catch {
    return false;
  }
}

/**
 * Sign a {@linkcode DeltaPatchEntry} (excluding `signature`) with an Ed25519, ECDSA P-256, or PQC
 * private `CryptoKey`.
 */
export async function signDeltaPatch(
  entry: Omit<DeltaPatchEntry, "signature">,
  privateKey: CryptoKey,
  targetVersion = "",
): Promise<DeltaPatchEntry> {
  const payload = deltaSignaturePayload(entry, targetVersion);
  const signature = await signDeltaPayloadBytes(privateKey, payload);
  return { ...entry, signature };
}

/**
 * Verify {@linkcode DeltaPatchEntry.signature} against `publicKey` (Ed25519, ECDSA P-256, or PQC
 * as base64 SPKI, `PUBLIC KEY` PEM, or raw 32-byte base64 Ed25519 key).
 */
export async function verifyDeltaPatchSignature(
  entry: DeltaPatchEntry,
  publicKey: string,
  targetVersion = "",
): Promise<boolean> {
  if (!isDeltaPatchEntry(entry)) return false;
  try {
    const key = await importDeltaVerifyKey(publicKey);
    return await verifyDeltaPayloadBytes(
      key,
      entry.signature,
      deltaSignaturePayload(entry, targetVersion),
    );
  } catch {
    return false;
  }
}

/**
 * Verify a detached archive signature over the raw `archiveBytes` (accepting signatures over
 * either the raw archive bytes directly or over the UTF-8 lowercase hex SHA-256 of the archive).
 */
export async function verifyArchiveSignature(
  archiveBytes: Uint8Array,
  signature: string,
  publicKey: string,
): Promise<boolean> {
  try {
    const key = await importDeltaVerifyKey(publicKey);
    if (await verifyDeltaPayloadBytes(key, signature, archiveBytes)) return true;
    const digestPayload = new TextEncoder().encode(await sha256Hex(archiveBytes));
    return await verifyDeltaPayloadBytes(key, signature, digestPayload);
  } catch {
    return false;
  }
}

/** Return the raw 32-byte base64 or SPKI base64 public key from an Ed25519 key pair (test/CLI aid). */
export async function generateEd25519KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: string;
}> {
  const pair = (await crypto.subtle.generateKey(
    "Ed25519",
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: toBase64(spki) };
}

/** Inspect header metadata of a `DNXD` binary delta without applying it. */
export function inspectBlockDeltaHeader(deltaBytes: Uint8Array): {
  version: number;
  blockSize: number;
  targetSize: number;
  baseSha256: string;
  targetSha256: string;
} {
  const { version, blockSize, targetSize, baseSha256, targetSha256 } = parseDeltaHeader(deltaBytes);
  return { version, blockSize, targetSize, baseSha256, targetSha256 };
}
