// Build-time asset precompression: write a gzipped `.gz` sibling next to each
// compressible client asset, so the production server can serve it with
// `Content-Encoding: gzip` at **zero per-request CPU** — immutable build output
// is compressed exactly once, here. Uses the platform-native CompressionStream,
// so no dependency is added (denext stays zero-dep).

import { extname, join } from "@std/path";

/**
 * Extensions worth compressing (already-compressed formats gain nothing). `.wasm` too: a wasm
 * module (CanvasKit is 8 MB) shrinks by more than half, and without a sibling the server gzips it
 * again on every request.
 */
const COMPRESSIBLE = new Set([".js", ".css", ".svg", ".json", ".map", ".txt", ".ico", ".wasm"]);
// Below this, gzip's framing overhead can exceed the savings; not worth a sibling.
const MIN_SIZE = 512;

/** gzip a byte buffer via the native CompressionStream. */
export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Bounded worker count for parallel asset compression in {@linkcode precompressDir}. */
const PRECOMPRESS_CONCURRENCY = 12;

/** Recursively collect compressible candidate files under `dir`. */
async function collectCompressibleFiles(dir: string, out: string[]): Promise<void> {
  const subdirs: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const full = join(dir, entry.name);
    if (entry.isDirectory) {
      subdirs.push(full);
    } else if (
      entry.isFile && !entry.name.endsWith(".gz") && COMPRESSIBLE.has(extname(entry.name))
    ) {
      out.push(full);
    }
  }
  if (subdirs.length > 0) {
    await Promise.all(subdirs.map((sub) => collectCompressibleFiles(sub, out)));
  }
}

/** Compress one candidate file if above the floor and smaller than identity; returns 1 or 0. */
async function precompressFile(full: string): Promise<number> {
  try {
    const bytes = await Deno.readFile(full);
    if (bytes.length < MIN_SIZE) return 0;
    const gz = await gzipBytes(bytes);
    if (gz.length >= bytes.length) return 0; // no win — leave it identity-only
    await Deno.writeFile(`${full}.gz`, gz);
    return 1;
  } catch {
    // A file that can't be read/written (e.g. it vanished mid-walk) is simply
    // left uncompressed — the server falls back to serving it as identity.
    return 0;
  }
}

/**
 * Recursively write a `<file>.gz` gzip sibling for every compressible file in
 * `dir` above the size floor using bounded concurrency. Skips files whose gzip isn't
 * actually smaller (the server then falls back to serving the identity file). Returns
 * the count written.
 */
export async function precompressDir(dir: string): Promise<number> {
  const files: string[] = [];
  await collectCompressibleFiles(dir, files);
  if (files.length === 0) return 0;
  let count = 0;
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) return;
      const written = await precompressFile(files[idx]);
      count += written;
    }
  };
  const workers = Math.min(PRECOMPRESS_CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return count;
}
