/**
 * Sharp-like chainable image processing pipeline backed by `@denext/photon` WASM
 * (zero npm dependencies).
 *
 * All operations execute on flat RGBA pixel buffers and delegate decoding, high-quality
 * resampling, and PNG/JPEG/WebP encoding to `@denext/photon` (and AVIF decoding to
 * `@denext/avif`) loaded lazily in the process root async context. Every WASM
 * `PhotonImage` is freed in a `try`/`finally` block immediately after use, preventing
 * WASM memory leaks even when pipelines are branched or throw mid-execution.
 *
 * @example Resize, apply effects, and branch into WebP + PNG variants
 * ```ts
 * import { image } from "denext/image-ops";
 *
 * const base = image(inputBytes).resize(800, 600, { fit: "cover" });
 * const [heroWebp, thumbPng] = await Promise.all([
 *   base.clone().webp().toBuffer(),
 *   base.clone().resize(160, 160).grayscale().png().toBuffer(),
 * ]);
 * ```
 *
 * @module
 */

// Lazy codec loading: only the PhotonImage type is imported statically so the wasm
// never enters static browser bundles (mirrors src/server/image-optimizer.ts).
import type { PhotonImage as PhotonImageT } from "@denext/photon";
import { decodeAvif, isAvif } from "./image-avif.ts";
import { probeImageDimensions } from "./image-optimizer.ts";
import { inRootContext } from "./root-context.ts";

/** Default maximum input/output pixel count (`100_000_000`, ~100 MP) guarding against image bombs. */
export const DEFAULT_MAX_INPUT_PIXELS = 100_000_000;

/** Supported container formats recognized by {@linkcode inspectImage}. */
export type ImageFormat = "png" | "jpeg" | "webp" | "gif" | "avif";

/** Supported encoded output formats. */
export type OutputFormat = "png" | "jpeg" | "webp";

/** Fit modes for {@linkcode ImagePipeline.resize}. */
export type ResizeFit = "cover" | "contain" | "fill" | "inside" | "outside";

/** Alignment positions for `"cover"` cropping and `"contain"` letterboxing. */
export type ResizePosition = "center" | "top" | "bottom" | "left" | "right";

/** Resampling kernels forwarded to `@denext/photon`. */
export type ResizeKernel = "lanczos3" | "catmullRom" | "gaussian" | "triangle" | "nearest";

/** Named placement gravities for {@linkcode ImagePipeline.composite}. */
export type CompositeGravity =
  | "center"
  | "northwest"
  | "northeast"
  | "southwest"
  | "southeast";

/**
 * An RGBA colour with RGB channels in `[0, 255]` and optional `alpha` in `[0, 1]`
 * (defaults to `1`, fully opaque).
 */
export interface RgbaColor {
  /** Red channel (`0..255`). */
  readonly r: number;
  /** Green channel (`0..255`). */
  readonly g: number;
  /** Blue channel (`0..255`). */
  readonly b: number;
  /** Opacity in `[0, 1]` (defaults to `1`, fully opaque). */
  readonly alpha?: number;
}

/** Specification for synthesizing a solid-colour raster canvas. */
export interface ImageCreateSpec {
  /** Canvas width in pixels (positive integer). */
  readonly width: number;
  /** Canvas height in pixels (positive integer). */
  readonly height: number;
  /** Channel count: `3` (opaque RGB) or `4` (RGBA, default). */
  readonly channels?: 3 | 4;
  /** Initial fill colour for every pixel. */
  readonly background: RgbaColor;
}

/** Input wrapper for synthesizing a solid canvas without external image files. */
export interface ImageCreateOptions {
  /** Solid canvas specification. */
  readonly create: ImageCreateSpec;
}

/** Accepted input sources for {@linkcode image} and {@linkcode CompositeLayer.input}. */
export type ImageInput = Uint8Array | ArrayBuffer | ImageCreateOptions;

/** Pipeline-level safety and decoding options. */
export interface ImagePipelineOptions {
  /**
   * Maximum allowed pixel count (`width * height`) checked before decoding or allocating
   * RGBA buffers. Defaults to {@linkcode DEFAULT_MAX_INPUT_PIXELS} (`100_000_000`).
   */
  readonly maxInputPixels?: number;
}

/** Options for {@linkcode ImagePipeline.resize}. */
export interface ResizeOptions {
  /** Target width in pixels (positive integer). Omit to preserve aspect ratio from `height`. */
  readonly width?: number;
  /** Target height in pixels (positive integer). Omit to preserve aspect ratio from `width`. */
  readonly height?: number;
  /** Fit strategy when both `width` and `height` are specified (defaults to `"cover"`). */
  readonly fit?: ResizeFit;
  /** Alignment for `"cover"` cropping and `"contain"` letterboxing (defaults to `"center"`). */
  readonly position?: ResizePosition;
  /** Letterbox fill colour for `fit: "contain"` (defaults to transparent black). */
  readonly background?: RgbaColor;
  /** Do not enlarge past the source dimensions when `true`. */
  readonly withoutEnlargement?: boolean;
  /** Resampling kernel (defaults to `"lanczos3"`). */
  readonly kernel?: ResizeKernel;
}

/** Sub-rectangle passed to {@linkcode ImagePipeline.extract}. */
export interface ExtractRegion {
  /** Zero-based horizontal offset in pixels. */
  readonly left: number;
  /** Zero-based vertical offset in pixels. */
  readonly top: number;
  /** Width of the region in pixels (positive integer). */
  readonly width: number;
  /** Height of the region in pixels (positive integer). */
  readonly height: number;
}

/** Colour adjustment multipliers for {@linkcode ImagePipeline.modulate}. */
export interface ModulateOptions {
  /** Brightness multiplier (`1` = unchanged, `0` = black, `> 1` brighter; default `1`). */
  readonly brightness?: number;
  /** Contrast multiplier around mid-grey 128 (`1` = unchanged; default `1`). */
  readonly contrast?: number;
  /** Saturation multiplier (`1` = unchanged, `0` = grayscale; default `1`). */
  readonly saturation?: number;
}

/** One overlay layer for {@linkcode ImagePipeline.composite}. */
export interface CompositeLayer {
  /** Overlay image bytes, ArrayBuffer, synthesized canvas, or another {@linkcode ImagePipeline}. */
  readonly input: ImageInput | ImagePipeline;
  /** Explicit horizontal offset in pixels (takes precedence over `gravity`). */
  readonly left?: number;
  /** Explicit vertical offset in pixels (takes precedence over `gravity`). */
  readonly top?: number;
  /** Named placement relative to the base image when `left`/`top` are omitted (default `"northwest"`). */
  readonly gravity?: CompositeGravity;
}

/** Options for {@linkcode ImagePipeline.jpeg} and {@linkcode ImagePipeline.toFormat}. */
export interface JpegOptions {
  /** JPEG encoding quality (`1..100`, defaults to `80`). */
  readonly quality?: number;
}

/** Format encoding options accepted by {@linkcode ImagePipeline.toFormat}. */
export type FormatOptions = JpegOptions;

/** Supported lossless orthogonal rotation angles in degrees clockwise. */
export type RotationAngle = 0 | 90 | 180 | 270;

/** Image metadata returned by {@linkcode inspectImage} and {@linkcode ImagePipeline.metadata}. */
export interface ImageMetadata {
  /** Width in pixels. */
  readonly width: number;
  /** Height in pixels. */
  readonly height: number;
  /** Container format. */
  readonly format: ImageFormat;
  /** Number of channels (`1`, `2`, `3`, or `4`). */
  readonly channels: 1 | 2 | 3 | 4;
  /** Whether the image has an alpha channel. */
  readonly hasAlpha: boolean;
  /** Byte length of the encoded image (or raw RGBA buffer for synthesized canvases). */
  readonly size: number;
}

/** Summary statistics for a single 8-bit channel. */
export interface ChannelStats {
  /** Minimum pixel value (`0..255`). */
  readonly min: number;
  /** Maximum pixel value (`0..255`). */
  readonly max: number;
  /** Arithmetic mean (`0..255`). */
  readonly mean: number;
  /** Population standard deviation (`0..127.5`). */
  readonly stdev: number;
}

/** Per-channel pixel statistics returned by {@linkcode ImagePipeline.stats}. */
export interface ImageStats {
  /** Statistics for `[R, G, B, A]` in order. */
  readonly channels: readonly [ChannelStats, ChannelStats, ChannelStats, ChannelStats];
  /** `true` when every pixel has alpha `255`. */
  readonly isOpaque: boolean;
}

/** Output summary returned by {@linkcode ImagePipeline.toBufferWithInfo} and {@linkcode ImagePipeline.toFile}. */
export interface ImageOutputInfo {
  /** Encoded output format. */
  readonly format: OutputFormat;
  /** Encoded image width in pixels. */
  readonly width: number;
  /** Encoded image height in pixels. */
  readonly height: number;
  /** Output channel count (`3` for JPEG, `4` for PNG/WebP). */
  readonly channels: 3 | 4;
  /** Encoded byte length. */
  readonly size: number;
}

/** Encoded buffer paired with its {@linkcode ImageOutputInfo}. */
export interface ImageOutputResult {
  /** Encoded image bytes. */
  readonly data: Uint8Array;
  /** Output dimensions, format, channels, and byte length. */
  readonly info: ImageOutputInfo;
}

// ── Internal representations ──────────────────────────────────────────────────

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly px: Uint8Array;
}

interface NormalizedRgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

type PipelineSource =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array }
  | { readonly kind: "create"; readonly spec: ImageCreateSpec };

type PipelineOp =
  | { readonly kind: "resize"; readonly options: ResizeOptions }
  | { readonly kind: "extract"; readonly region: ExtractRegion }
  | { readonly kind: "rotate"; readonly angle: RotationAngle }
  | { readonly kind: "flip" }
  | { readonly kind: "flop" }
  | { readonly kind: "grayscale" }
  | { readonly kind: "negate" }
  | { readonly kind: "modulate"; readonly options: ModulateOptions }
  | { readonly kind: "tint"; readonly color: NormalizedRgba }
  | { readonly kind: "blur"; readonly sigma: number }
  | { readonly kind: "flatten"; readonly background: NormalizedRgba }
  | { readonly kind: "composite"; readonly layers: readonly CompositeLayer[] };

// ── Validation & colour helpers ───────────────────────────────────────────────

function clampByte(value: number): number {
  return value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`image-ops: ${label} must be a positive integer, got ${value}`);
  }
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`image-ops: ${label} must be a non-negative integer, got ${value}`);
  }
}

function assertMaxPixels(width: number, height: number, maxPixels: number): void {
  assertPositiveInt(width, "width");
  assertPositiveInt(height, "height");
  const total = width * height;
  if (total > maxPixels) {
    throw new RangeError(
      `image-ops: pixel count ${total} (${width}x${height}) exceeds maxInputPixels (${maxPixels})`,
    );
  }
}

function normalizeRgba(color: RgbaColor, forceOpaque = false): NormalizedRgba {
  const alpha = forceOpaque ? 1 : (color.alpha ?? 1);
  const values = [color.r, color.g, color.b, alpha];
  if (!values.every(Number.isFinite)) {
    throw new RangeError("image-ops: colour channel values must be finite numbers");
  }
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  return {
    r: clampByte(color.r),
    g: clampByte(color.g),
    b: clampByte(color.b),
    a: clampByte(clampedAlpha * 255),
  };
}

function validateCreateSpec(spec: ImageCreateSpec): ImageCreateSpec {
  const channels = spec.channels ?? 4;
  assertPositiveInt(spec.width, "create.width");
  assertPositiveInt(spec.height, "create.height");
  if (channels !== 3 && channels !== 4) {
    throw new RangeError(`image-ops: create.channels must be 3 or 4, got ${String(channels)}`);
  }
  normalizeRgba(spec.background, channels === 3);
  return { width: spec.width, height: spec.height, channels, background: spec.background };
}

function normalizeSource(input: ImageInput): PipelineSource {
  if (input instanceof Uint8Array) return { kind: "bytes", bytes: input };
  if (input instanceof ArrayBuffer) return { kind: "bytes", bytes: new Uint8Array(input) };
  if (typeof input === "object" && input !== null && "create" in input) {
    return { kind: "create", spec: validateCreateSpec(input.create) };
  }
  throw new TypeError("image-ops: input must be a Uint8Array, ArrayBuffer, or ImageCreateOptions");
}

function resolveMaxPixels(options?: ImagePipelineOptions): number {
  const max = options?.maxInputPixels ?? DEFAULT_MAX_INPUT_PIXELS;
  assertPositiveInt(max, "maxInputPixels");
  return max;
}

// ── Zero-decode header inspection ─────────────────────────────────────────────

interface FormatSignature {
  readonly format: Exclude<ImageFormat, "avif">;
  readonly minLength: number;
  readonly checks: ReadonlyArray<readonly [number, readonly number[]]>;
}

const FORMAT_SIGNATURES: readonly FormatSignature[] = [
  { format: "png", minLength: 26, checks: [[0, [0x89, 0x50, 0x4e, 0x47]]] },
  { format: "jpeg", minLength: 4, checks: [[0, [0xff, 0xd8]]] },
  { format: "gif", minLength: 10, checks: [[0, [0x47, 0x49, 0x46, 0x38]]] },
  {
    format: "webp",
    minLength: 30,
    checks: [[0, [0x52, 0x49, 0x46, 0x46]], [8, [0x57, 0x45, 0x42, 0x50]]],
  },
];

function matchesSignature(bytes: Uint8Array, sig: FormatSignature): boolean {
  if (bytes.length < sig.minLength) return false;
  return sig.checks.every(([offset, expected]) =>
    expected.every((byte, idx) => bytes[offset + idx] === byte)
  );
}

function detectFormat(bytes: Uint8Array): ImageFormat | null {
  for (const sig of FORMAT_SIGNATURES) {
    if (matchesSignature(bytes, sig)) return sig.format;
  }
  return isAvif(bytes) ? "avif" : null;
}

interface ChannelInfo {
  readonly channels: 1 | 2 | 3 | 4;
  readonly hasAlpha: boolean;
}

const PNG_CHANNEL_TABLE: Readonly<Record<number, ChannelInfo>> = {
  0: { channels: 1, hasAlpha: false },
  2: { channels: 3, hasAlpha: false },
  3: { channels: 3, hasAlpha: false },
  4: { channels: 2, hasAlpha: true },
  6: { channels: 4, hasAlpha: true },
};

function inspectWebpChannels(bytes: Uint8Array): ChannelInfo {
  const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  const hasAlpha = fourcc === "VP8X"
    ? (bytes[20] & 0x10) !== 0
    : fourcc === "VP8L"
    ? (bytes[24] & 0x10) !== 0
    : false;
  return { channels: hasAlpha ? 4 : 3, hasAlpha };
}

const CHANNEL_INSPECTORS: Readonly<Record<ImageFormat, (bytes: Uint8Array) => ChannelInfo>> = {
  png: (b) => PNG_CHANNEL_TABLE[b[25]] ?? { channels: 4, hasAlpha: true },
  webp: inspectWebpChannels,
  gif: () => ({ channels: 4, hasAlpha: true }),
  jpeg: () => ({ channels: 3, hasAlpha: false }),
  avif: () => ({ channels: 3, hasAlpha: false }),
};

/**
 * Inspect an encoded image's header bytes without decoding the raster.
 * Supports PNG, JPEG, WebP, GIF, and AVIF.
 *
 * @param bytes Encoded image bytes.
 * @returns Image dimensions, container format, channel count, alpha flag, and byte length.
 * @throws {Error} When the bytes do not begin with a valid supported image header.
 */
export function inspectImage(bytes: Uint8Array): ImageMetadata {
  const format = detectFormat(bytes);
  const dims = format ? probeImageDimensions(bytes) : null;
  if (!format || !dims || dims.width <= 0 || dims.height <= 0) {
    throw new Error("image-ops: unrecognized or invalid image header");
  }
  const { channels, hasAlpha } = CHANNEL_INSPECTORS[format](bytes);
  return {
    width: dims.width,
    height: dims.height,
    format,
    channels,
    hasAlpha,
    size: bytes.byteLength,
  };
}

// ── Photon WASM bridge (always frees PhotonImage in try/finally) ──────────────

async function loadPhoton() {
  return await inRootContext(() => import("@denext/photon"));
}

function createSolidRaster(spec: ImageCreateSpec, maxPixels: number): Raster {
  assertMaxPixels(spec.width, spec.height, maxPixels);
  const rgba = normalizeRgba(spec.background, spec.channels === 3);
  const px = new Uint8Array(spec.width * spec.height * 4);
  for (let i = 0; i < px.length; i += 4) {
    px[i] = rgba.r;
    px[i + 1] = rgba.g;
    px[i + 2] = rgba.b;
    px[i + 3] = rgba.a;
  }
  return { width: spec.width, height: spec.height, px };
}

async function decodeBytes(bytes: Uint8Array, maxPixels: number): Promise<Raster> {
  const meta = inspectImage(bytes);
  assertMaxPixels(meta.width, meta.height, maxPixels);
  if (meta.format === "avif") {
    const decoded = await decodeAvif(bytes);
    assertMaxPixels(decoded.width, decoded.height, maxPixels);
    return { width: decoded.width, height: decoded.height, px: decoded.rgba };
  }
  const { PhotonImage } = await loadPhoton();
  let img: PhotonImageT | undefined;
  try {
    img = PhotonImage.new_from_byteslice(bytes);
    const width = img.get_width();
    const height = img.get_height();
    assertMaxPixels(width, height, maxPixels);
    return { width, height, px: img.get_raw_pixels() };
  } finally {
    img?.free();
  }
}

async function materializeSource(source: PipelineSource, maxPixels: number): Promise<Raster> {
  return source.kind === "create"
    ? createSolidRaster(source.spec, maxPixels)
    : await decodeBytes(source.bytes, maxPixels);
}

/** Create a null-prototype lookup table so prototype keys like `"toString"` are rejected. */
function nullLookup<T extends Record<string, unknown>>(entries: T): Readonly<T> {
  return Object.assign(Object.create(null), entries);
}

async function resampleRaster(
  src: Raster,
  width: number,
  height: number,
  kernel: ResizeKernel,
  maxPixels: number,
): Promise<Raster> {
  assertMaxPixels(width, height, maxPixels);
  if (src.width === width && src.height === height) {
    return { width: src.width, height: src.height, px: src.px.slice() };
  }
  const { PhotonImage, resize, SamplingFilter } = await loadPhoton();
  const filterMap: Readonly<Record<ResizeKernel, number>> = nullLookup({
    nearest: SamplingFilter.Nearest,
    triangle: SamplingFilter.Triangle,
    catmullRom: SamplingFilter.CatmullRom,
    gaussian: SamplingFilter.Gaussian,
    lanczos3: SamplingFilter.Lanczos3,
  });
  if (!Object.hasOwn(filterMap, kernel)) {
    throw new RangeError(`image-ops: unsupported resize kernel "${String(kernel)}"`);
  }
  let inputImg: PhotonImageT | undefined;
  let outputImg: PhotonImageT | undefined;
  try {
    inputImg = new PhotonImage(src.px, src.width, src.height);
    outputImg = resize(inputImg, width, height, filterMap[kernel]);
    return { width, height, px: outputImg.get_raw_pixels() };
  } finally {
    inputImg?.free();
    outputImg?.free();
  }
}

async function encodeRaster(
  raster: Raster,
  format: OutputFormat,
  jpegQuality: number,
): Promise<Uint8Array> {
  const { PhotonImage } = await loadPhoton();
  let img: PhotonImageT | undefined;
  try {
    img = new PhotonImage(raster.px, raster.width, raster.height);
    if (format === "jpeg") return img.get_bytes_jpeg(jpegQuality);
    if (format === "webp") return img.get_bytes_webp();
    return img.get_bytes();
  } finally {
    img?.free();
  }
}

// ── Pixel operations ──────────────────────────────────────────────────────────

const POSITION_OFFSETS: Readonly<
  Record<
    ResizePosition,
    (ow: number, oh: number, iw: number, ih: number) => { x: number; y: number }
  >
> = nullLookup({
  center: (ow, oh, iw, ih) => ({ x: Math.floor((ow - iw) / 2), y: Math.floor((oh - ih) / 2) }),
  top: (ow, _oh, iw) => ({ x: Math.floor((ow - iw) / 2), y: 0 }),
  bottom: (ow, oh, iw, ih) => ({ x: Math.floor((ow - iw) / 2), y: oh - ih }),
  left: (_ow, oh, _iw, ih) => ({ x: 0, y: Math.floor((oh - ih) / 2) }),
  right: (ow, oh, iw, ih) => ({ x: ow - iw, y: Math.floor((oh - ih) / 2) }),
});

function resolvePositionOffset(
  position: ResizePosition | undefined,
  ow: number,
  oh: number,
  iw: number,
  ih: number,
): { x: number; y: number } {
  const key = position ?? "center";
  if (!Object.hasOwn(POSITION_OFFSETS, key)) {
    throw new RangeError(`image-ops: unsupported resize position "${String(key)}"`);
  }
  return POSITION_OFFSETS[key](ow, oh, iw, ih);
}

function applyExtract(src: Raster, region: ExtractRegion): Raster {
  const { left, top, width, height } = region;
  if (left + width > src.width || top + height > src.height) {
    throw new RangeError(
      `image-ops: extract region (${left}, ${top}, ${width}x${height}) exceeds image bounds (${src.width}x${src.height})`,
    );
  }
  const px = new Uint8Array(width * height * 4);
  const rowBytes = width * 4;
  for (let row = 0; row < height; row++) {
    const start = ((top + row) * src.width + left) * 4;
    px.set(src.px.subarray(start, start + rowBytes), row * rowBytes);
  }
  return { width, height, px };
}

function blendPixelOver(dst: Uint8Array, di: number, src: Uint8Array, si: number): void {
  const sa = src[si + 3] / 255;
  if (sa === 0) return;
  const da = dst[di + 3] / 255;
  const invSa = 1 - sa;
  const outA = sa + da * invSa;
  dst[di] = Math.round((src[si] * sa + dst[di] * da * invSa) / outA);
  dst[di + 1] = Math.round((src[si + 1] * sa + dst[di + 1] * da * invSa) / outA);
  dst[di + 2] = Math.round((src[si + 2] * sa + dst[di + 2] * da * invSa) / outA);
  dst[di + 3] = Math.round(outA * 255);
}

function blendOver(base: Raster, overlay: Raster, left: number, top: number): void {
  const xStart = Math.max(0, left);
  const yStart = Math.max(0, top);
  const xEnd = Math.min(base.width, left + overlay.width);
  const yEnd = Math.min(base.height, top + overlay.height);
  for (let y = yStart; y < yEnd; y++) {
    const sy = y - top;
    for (let x = xStart; x < xEnd; x++) {
      blendPixelOver(
        base.px,
        (y * base.width + x) * 4,
        overlay.px,
        (sy * overlay.width + (x - left)) * 4,
      );
    }
  }
}

async function applySingleAxisResize(
  src: Raster,
  options: ResizeOptions,
  kernel: ResizeKernel,
  maxPixels: number,
): Promise<Raster> {
  const noEnlarge = options.withoutEnlargement === true;
  if (options.width !== undefined) {
    const tw = noEnlarge ? Math.min(options.width, src.width) : options.width;
    const th = Math.max(1, Math.round(src.height * (tw / src.width)));
    return await resampleRaster(src, tw, th, kernel, maxPixels);
  }
  const targetH = options.height!;
  const th = noEnlarge ? Math.min(targetH, src.height) : targetH;
  const tw = Math.max(1, Math.round(src.width * (th / src.height)));
  return await resampleRaster(src, tw, th, kernel, maxPixels);
}

async function applyFillResize(
  src: Raster,
  w: number,
  h: number,
  options: ResizeOptions,
  kernel: ResizeKernel,
  maxPixels: number,
): Promise<Raster> {
  const tw = options.withoutEnlargement ? Math.min(w, src.width) : w;
  const th = options.withoutEnlargement ? Math.min(h, src.height) : h;
  return await resampleRaster(src, tw, th, kernel, maxPixels);
}

async function applyAspectResize(
  src: Raster,
  rawScale: number,
  options: ResizeOptions,
  kernel: ResizeKernel,
  maxPixels: number,
): Promise<Raster> {
  const scale = options.withoutEnlargement ? Math.min(1, rawScale) : rawScale;
  const tw = Math.max(1, Math.round(src.width * scale));
  const th = Math.max(1, Math.round(src.height * scale));
  return await resampleRaster(src, tw, th, kernel, maxPixels);
}

async function applyContainResize(
  src: Raster,
  w: number,
  h: number,
  options: ResizeOptions,
  kernel: ResizeKernel,
  maxPixels: number,
): Promise<Raster> {
  assertMaxPixels(w, h, maxPixels);
  const rawScale = Math.min(w / src.width, h / src.height);
  const scale = options.withoutEnlargement ? Math.min(1, rawScale) : rawScale;
  const sw = Math.max(1, Math.min(w, Math.round(src.width * scale)));
  const sh = Math.max(1, Math.min(h, Math.round(src.height * scale)));
  const resized = await resampleRaster(src, sw, sh, kernel, maxPixels);
  const bg = options.background ?? { r: 0, g: 0, b: 0, alpha: 0 };
  const canvas = createSolidRaster({ width: w, height: h, channels: 4, background: bg }, maxPixels);
  const { x, y } = resolvePositionOffset(options.position, w, h, sw, sh);
  blendOver(canvas, resized, x, y);
  return canvas;
}

async function applyCoverResize(
  src: Raster,
  w: number,
  h: number,
  options: ResizeOptions,
  kernel: ResizeKernel,
  maxPixels: number,
): Promise<Raster> {
  const noEnlarge = options.withoutEnlargement === true;
  const rawScale = Math.max(w / src.width, h / src.height);
  const scale = noEnlarge ? Math.min(1, rawScale) : rawScale;
  const minW = noEnlarge ? 1 : w;
  const minH = noEnlarge ? 1 : h;
  const scaledW = Math.max(minW, Math.round(src.width * scale));
  const scaledH = Math.max(minH, Math.round(src.height * scale));
  const cropW = Math.min(w, scaledW);
  const cropH = Math.min(h, scaledH);
  // When downscaling and cropping, extract the target aspect-ratio region from the source BEFORE
  // resampling so Photon never resamples pixels that would immediately be discarded.
  if (scale < 1 && (cropW < scaledW || cropH < scaledH)) {
    const srcCropW = Math.max(1, Math.min(src.width, Math.round(cropW / scale)));
    const srcCropH = Math.max(1, Math.min(src.height, Math.round(cropH / scale)));
    const { x, y } = resolvePositionOffset(
      options.position,
      src.width,
      src.height,
      srcCropW,
      srcCropH,
    );
    const cropped = srcCropW === src.width && srcCropH === src.height
      ? src
      : applyExtract(src, { left: x, top: y, width: srcCropW, height: srcCropH });
    return await resampleRaster(cropped, cropW, cropH, kernel, maxPixels);
  }
  const resized = await resampleRaster(src, scaledW, scaledH, kernel, maxPixels);
  if (cropW === scaledW && cropH === scaledH) return resized;
  const { x, y } = resolvePositionOffset(options.position, scaledW, scaledH, cropW, cropH);
  return applyExtract(resized, { left: x, top: y, width: cropW, height: cropH });
}

type FitHandler = (
  src: Raster,
  w: number,
  h: number,
  options: ResizeOptions,
  kernel: ResizeKernel,
  maxPixels: number,
) => Promise<Raster>;

const FIT_HANDLERS: Readonly<Record<ResizeFit, FitHandler>> = nullLookup({
  fill: applyFillResize,
  inside: (src, w, h, opts, k, max) =>
    applyAspectResize(src, Math.min(w / src.width, h / src.height), opts, k, max),
  outside: (src, w, h, opts, k, max) =>
    applyAspectResize(src, Math.max(w / src.width, h / src.height), opts, k, max),
  contain: applyContainResize,
  cover: applyCoverResize,
});

async function applyResize(
  src: Raster,
  options: ResizeOptions,
  maxPixels: number,
): Promise<Raster> {
  const kernel = options.kernel ?? "lanczos3";
  if (options.width === undefined || options.height === undefined) {
    return await applySingleAxisResize(src, options, kernel, maxPixels);
  }
  const fit = options.fit ?? "cover";
  if (!Object.hasOwn(FIT_HANDLERS, fit)) {
    throw new RangeError(`image-ops: unsupported resize fit "${String(fit)}"`);
  }
  return await FIT_HANDLERS[fit](src, options.width, options.height, options, kernel, maxPixels);
}

/** View a tightly packed RGBA Uint8Array as packed 32-bit pixels (copying only if unaligned). */
function asPixels32(px: Uint8Array): Uint32Array {
  if ((px.byteOffset & 3) === 0) {
    return new Uint32Array(px.buffer, px.byteOffset, px.byteLength >>> 2);
  }
  const aligned = px.slice();
  return new Uint32Array(aligned.buffer, 0, aligned.byteLength >>> 2);
}

function rotate90(src32: Uint32Array, dst32: Uint32Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const dstCol = h - 1 - y;
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      dst32[x * h + dstCol] = src32[rowOff + x];
    }
  }
}

function rotate180(src32: Uint32Array, dst32: Uint32Array): void {
  const last = src32.length - 1;
  for (let i = 0; i <= last; i++) {
    dst32[last - i] = src32[i];
  }
}

function rotate270(src32: Uint32Array, dst32: Uint32Array, w: number, h: number): void {
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      dst32[(w - 1 - x) * h + y] = src32[rowOff + x];
    }
  }
}

function applyRotate(src: Raster, angle: RotationAngle): Raster {
  if (angle === 0) return src;
  const { width: w, height: h, px } = src;
  const outW = angle === 180 ? w : h;
  const outH = angle === 180 ? h : w;
  const out = new Uint8Array(outW * outH * 4);
  const src32 = asPixels32(px);
  const dst32 = new Uint32Array(out.buffer, 0, outW * outH);
  if (angle === 90) rotate90(src32, dst32, w, h);
  else if (angle === 180) rotate180(src32, dst32);
  else rotate270(src32, dst32, w, h);
  return { width: outW, height: outH, px: out };
}

function applyFlip(src: Raster): Raster {
  const { width, height, px } = src;
  const out = new Uint8Array(px.length);
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    const srcOff = y * stride;
    out.set(px.subarray(srcOff, srcOff + stride), (height - 1 - y) * stride);
  }
  return { width, height, px: out };
}

function applyFlop(src: Raster): Raster {
  const { width, height, px } = src;
  const out = new Uint8Array(px.length);
  const src32 = asPixels32(px);
  const dst32 = new Uint32Array(out.buffer, 0, width * height);
  const lastX = width - 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      dst32[row + (lastX - x)] = src32[row + x];
    }
  }
  return { width, height, px: out };
}

function applyGrayscale(src: Raster): Raster {
  const px = src.px;
  for (let i = 0; i < px.length; i += 4) {
    const y = Math.round(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]);
    px[i] = y;
    px[i + 1] = y;
    px[i + 2] = y;
  }
  return src;
}

function applyNegate(src: Raster): Raster {
  const px = src.px;
  for (let i = 0; i < px.length; i += 4) {
    px[i] = 255 - px[i];
    px[i + 1] = 255 - px[i + 1];
    px[i + 2] = 255 - px[i + 2];
  }
  return src;
}

function applyModulate(src: Raster, options: ModulateOptions): Raster {
  const brightness = options.brightness ?? 1;
  const contrast = options.contrast ?? 1;
  const saturation = options.saturation ?? 1;
  const px = src.px;
  for (let i = 0; i < px.length; i += 4) {
    let r = (px[i] * brightness - 128) * contrast + 128;
    let g = (px[i + 1] * brightness - 128) * contrast + 128;
    let b = (px[i + 2] * brightness - 128) * contrast + 128;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    r = lum + (r - lum) * saturation;
    g = lum + (g - lum) * saturation;
    b = lum + (b - lum) * saturation;
    px[i] = clampByte(r);
    px[i + 1] = clampByte(g);
    px[i + 2] = clampByte(b);
  }
  return src;
}

function applyTint(src: Raster, color: NormalizedRgba): Raster {
  const strength = color.a / 255;
  const keep = 1 - strength;
  const cr = color.r * strength;
  const cg = color.g * strength;
  const cb = color.b * strength;
  const px = src.px;
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    px[i] = clampByte(r * keep + lum * cr);
    px[i + 1] = clampByte(g * keep + lum * cg);
    px[i + 2] = clampByte(b * keep + lum * cb);
  }
  return src;
}

/** Upper bound on `pixels * radius` for {@linkcode applyBlur} to prevent CPU DoS. */
const MAX_BLUR_WORK = 250_000_000;

function buildGaussianKernel(sigma: number): Float64Array {
  const denom = 2 * sigma * sigma;
  if (denom === 0 || !Number.isFinite(denom)) return Float64Array.of(1);
  const radius = Math.min(100, Math.max(1, Math.ceil(sigma * 3)));
  const kernel = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp(-(k * k) / denom);
    kernel[k + radius] = w;
    sum += w;
  }
  if (!(sum > 0) || !Number.isFinite(sum)) return Float64Array.of(1);
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
  return kernel;
}

function isRasterOpaque(px: Uint8Array): boolean {
  for (let i = 3; i < px.length; i += 4) {
    if (px[i] !== 255) return false;
  }
  return true;
}

function blurHorizOpaqueClamped(
  src: Uint8Array,
  out: Uint8Array,
  rowStart: number,
  lastX: number,
  x: number,
  kernel: Float64Array,
  radius: number,
): void {
  let r = 0;
  let g = 0;
  let b = 0;
  for (let k = -radius; k <= radius; k++) {
    const cx = x + k;
    const clamped = cx < 0 ? 0 : cx > lastX ? lastX : cx;
    const idx = rowStart + clamped * 4;
    const w = kernel[k + radius];
    r += src[idx] * w;
    g += src[idx + 1] * w;
    b += src[idx + 2] * w;
  }
  const di = rowStart + x * 4;
  out[di] = clampByte(r);
  out[di + 1] = clampByte(g);
  out[di + 2] = clampByte(b);
  out[di + 3] = 255;
}

function blurHorizontalOpaque(
  src: Uint8Array,
  out: Uint8Array,
  width: number,
  height: number,
  kernel: Float64Array,
  radius: number,
): void {
  const lastX = width - 1;
  const kLen = kernel.length;
  const leftEnd = Math.min(width, radius);
  const rightStart = Math.max(leftEnd, width - radius);
  const rowStride = width * 4;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    for (let x = 0; x < leftEnd; x++) {
      blurHorizOpaqueClamped(src, out, rowStart, lastX, x, kernel, radius);
    }
    for (let x = leftEnd; x < rightStart; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let idx = rowStart + (x - radius) * 4;
      for (let ki = 0; ki < kLen; ki++, idx += 4) {
        const w = kernel[ki];
        r += src[idx] * w;
        g += src[idx + 1] * w;
        b += src[idx + 2] * w;
      }
      const di = rowStart + x * 4;
      out[di] = clampByte(r);
      out[di + 1] = clampByte(g);
      out[di + 2] = clampByte(b);
      out[di + 3] = 255;
    }
    for (let x = rightStart; x < width; x++) {
      blurHorizOpaqueClamped(src, out, rowStart, lastX, x, kernel, radius);
    }
  }
}

function blurVertOpaqueClamped(
  src: Uint8Array,
  out: Uint8Array,
  rowStride: number,
  lastY: number,
  xOff: number,
  y: number,
  kernel: Float64Array,
  radius: number,
): void {
  let r = 0;
  let g = 0;
  let b = 0;
  for (let k = -radius; k <= radius; k++) {
    const cy = y + k;
    const clamped = cy < 0 ? 0 : cy > lastY ? lastY : cy;
    const idx = clamped * rowStride + xOff;
    const w = kernel[k + radius];
    r += src[idx] * w;
    g += src[idx + 1] * w;
    b += src[idx + 2] * w;
  }
  const di = y * rowStride + xOff;
  out[di] = clampByte(r);
  out[di + 1] = clampByte(g);
  out[di + 2] = clampByte(b);
  out[di + 3] = 255;
}

function blurVerticalOpaque(
  src: Uint8Array,
  out: Uint8Array,
  width: number,
  height: number,
  kernel: Float64Array,
  radius: number,
): void {
  const lastY = height - 1;
  const kLen = kernel.length;
  const topEnd = Math.min(height, radius);
  const bottomStart = Math.max(topEnd, height - radius);
  const rowStride = width * 4;
  for (let y = 0; y < topEnd; y++) {
    for (let x = 0; x < width; x++) {
      blurVertOpaqueClamped(src, out, rowStride, lastY, x * 4, y, kernel, radius);
    }
  }
  for (let y = topEnd; y < bottomStart; y++) {
    const baseRow = (y - radius) * rowStride;
    const dstRow = y * rowStride;
    for (let x = 0; x < width; x++) {
      const xOff = x * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let idx = baseRow + xOff;
      for (let ki = 0; ki < kLen; ki++, idx += rowStride) {
        const w = kernel[ki];
        r += src[idx] * w;
        g += src[idx + 1] * w;
        b += src[idx + 2] * w;
      }
      const di = dstRow + xOff;
      out[di] = clampByte(r);
      out[di + 1] = clampByte(g);
      out[di + 2] = clampByte(b);
      out[di + 3] = 255;
    }
  }
  for (let y = bottomStart; y < height; y++) {
    for (let x = 0; x < width; x++) {
      blurVertOpaqueClamped(src, out, rowStride, lastY, x * 4, y, kernel, radius);
    }
  }
}

function writeAlphaBlurred(
  out: Uint8Array,
  di: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (a <= 0) {
    out[di] = 0;
    out[di + 1] = 0;
    out[di + 2] = 0;
    out[di + 3] = 0;
    return;
  }
  out[di] = clampByte(r / a);
  out[di + 1] = clampByte(g / a);
  out[di + 2] = clampByte(b / a);
  out[di + 3] = clampByte(a);
}

function blurHorizAlphaClamped(
  src: Uint8Array,
  out: Uint8Array,
  rowStart: number,
  lastX: number,
  x: number,
  kernel: Float64Array,
  radius: number,
): void {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let k = -radius; k <= radius; k++) {
    const cx = x + k;
    const clamped = cx < 0 ? 0 : cx > lastX ? lastX : cx;
    const idx = rowStart + clamped * 4;
    const pa = src[idx + 3] * kernel[k + radius];
    r += src[idx] * pa;
    g += src[idx + 1] * pa;
    b += src[idx + 2] * pa;
    a += pa;
  }
  writeAlphaBlurred(out, rowStart + x * 4, r, g, b, a);
}

function blurHorizontalAlpha(
  src: Uint8Array,
  out: Uint8Array,
  width: number,
  height: number,
  kernel: Float64Array,
  radius: number,
): void {
  const lastX = width - 1;
  const kLen = kernel.length;
  const leftEnd = Math.min(width, radius);
  const rightStart = Math.max(leftEnd, width - radius);
  const rowStride = width * 4;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    for (let x = 0; x < leftEnd; x++) {
      blurHorizAlphaClamped(src, out, rowStart, lastX, x, kernel, radius);
    }
    for (let x = leftEnd; x < rightStart; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let idx = rowStart + (x - radius) * 4;
      for (let ki = 0; ki < kLen; ki++, idx += 4) {
        const pa = src[idx + 3] * kernel[ki];
        r += src[idx] * pa;
        g += src[idx + 1] * pa;
        b += src[idx + 2] * pa;
        a += pa;
      }
      writeAlphaBlurred(out, rowStart + x * 4, r, g, b, a);
    }
    for (let x = rightStart; x < width; x++) {
      blurHorizAlphaClamped(src, out, rowStart, lastX, x, kernel, radius);
    }
  }
}

function blurVertAlphaClamped(
  src: Uint8Array,
  out: Uint8Array,
  rowStride: number,
  lastY: number,
  xOff: number,
  y: number,
  kernel: Float64Array,
  radius: number,
): void {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let k = -radius; k <= radius; k++) {
    const cy = y + k;
    const clamped = cy < 0 ? 0 : cy > lastY ? lastY : cy;
    const idx = clamped * rowStride + xOff;
    const pa = src[idx + 3] * kernel[k + radius];
    r += src[idx] * pa;
    g += src[idx + 1] * pa;
    b += src[idx + 2] * pa;
    a += pa;
  }
  writeAlphaBlurred(out, y * rowStride + xOff, r, g, b, a);
}

function blurVerticalAlpha(
  src: Uint8Array,
  out: Uint8Array,
  width: number,
  height: number,
  kernel: Float64Array,
  radius: number,
): void {
  const lastY = height - 1;
  const kLen = kernel.length;
  const topEnd = Math.min(height, radius);
  const bottomStart = Math.max(topEnd, height - radius);
  const rowStride = width * 4;
  for (let y = 0; y < topEnd; y++) {
    for (let x = 0; x < width; x++) {
      blurVertAlphaClamped(src, out, rowStride, lastY, x * 4, y, kernel, radius);
    }
  }
  for (let y = topEnd; y < bottomStart; y++) {
    const baseRow = (y - radius) * rowStride;
    const dstRow = y * rowStride;
    for (let x = 0; x < width; x++) {
      const xOff = x * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let idx = baseRow + xOff;
      for (let ki = 0; ki < kLen; ki++, idx += rowStride) {
        const pa = src[idx + 3] * kernel[ki];
        r += src[idx] * pa;
        g += src[idx + 1] * pa;
        b += src[idx + 2] * pa;
        a += pa;
      }
      writeAlphaBlurred(out, dstRow + xOff, r, g, b, a);
    }
  }
  for (let y = bottomStart; y < height; y++) {
    for (let x = 0; x < width; x++) {
      blurVertAlphaClamped(src, out, rowStride, lastY, x * 4, y, kernel, radius);
    }
  }
}

function applyBlur(src: Raster, sigma: number): Raster {
  if (sigma === 0) return src;
  const kernel = buildGaussianKernel(sigma);
  const radius = (kernel.length - 1) >> 1;
  if (radius === 0) return src;
  const work = src.width * src.height * radius;
  if (work > MAX_BLUR_WORK) {
    throw new RangeError(
      `image-ops: blur work ${work} (${src.width}x${src.height}, radius ${radius}) exceeds maximum (${MAX_BLUR_WORK})`,
    );
  }
  const horiz = new Uint8Array(src.px.length);
  if (isRasterOpaque(src.px)) {
    blurHorizontalOpaque(src.px, horiz, src.width, src.height, kernel, radius);
    blurVerticalOpaque(horiz, src.px, src.width, src.height, kernel, radius);
  } else {
    blurHorizontalAlpha(src.px, horiz, src.width, src.height, kernel, radius);
    blurVerticalAlpha(horiz, src.px, src.width, src.height, kernel, radius);
  }
  return src;
}

function applyFlatten(src: Raster, bg: NormalizedRgba): Raster {
  const px = src.px;
  const br = bg.r;
  const bgG = bg.g;
  const bb = bg.b;
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 255) continue;
    if (a === 0) {
      px[i] = br;
      px[i + 1] = bgG;
      px[i + 2] = bb;
      px[i + 3] = 255;
      continue;
    }
    const sa = a / 255;
    const inv = 1 - sa;
    px[i] = Math.round(px[i] * sa + br * inv);
    px[i + 1] = Math.round(px[i + 1] * sa + bgG * inv);
    px[i + 2] = Math.round(px[i + 2] * sa + bb * inv);
    px[i + 3] = 255;
  }
  return src;
}

const GRAVITY_OFFSETS: Readonly<
  Record<
    CompositeGravity,
    (bw: number, bh: number, ow: number, oh: number) => { left: number; top: number }
  >
> = nullLookup({
  northwest: () => ({ left: 0, top: 0 }),
  northeast: (bw, _bh, ow) => ({ left: bw - ow, top: 0 }),
  southwest: (_bw, bh, _ow, oh) => ({ left: 0, top: bh - oh }),
  southeast: (bw, bh, ow, oh) => ({ left: bw - ow, top: bh - oh }),
  center: (bw, bh, ow, oh) => ({
    left: Math.floor((bw - ow) / 2),
    top: Math.floor((bh - oh) / 2),
  }),
});

function resolveLayerOffset(
  layer: CompositeLayer,
  base: Raster,
  overlay: Raster,
): { left: number; top: number } {
  if (layer.left !== undefined || layer.top !== undefined) {
    return { left: Math.trunc(layer.left ?? 0), top: Math.trunc(layer.top ?? 0) };
  }
  const gravity = layer.gravity ?? "northwest";
  if (!Object.hasOwn(GRAVITY_OFFSETS, gravity)) {
    throw new RangeError(`image-ops: unsupported composite gravity "${String(gravity)}"`);
  }
  return GRAVITY_OFFSETS[gravity](base.width, base.height, overlay.width, overlay.height);
}

async function resolveLayerRaster(
  input: ImageInput | ImagePipeline,
  maxPixels: number,
): Promise<Raster> {
  if (input instanceof ImagePipeline) {
    const raster = await executePipeline(input, maxPixels);
    assertMaxPixels(raster.width, raster.height, maxPixels);
    return raster;
  }
  return await materializeSource(normalizeSource(input), maxPixels);
}

async function applyComposite(
  src: Raster,
  layers: readonly CompositeLayer[],
  maxPixels: number,
): Promise<Raster> {
  const out: Raster = { width: src.width, height: src.height, px: src.px.slice() };
  for (const layer of layers) {
    const overlay = await resolveLayerRaster(layer.input, maxPixels);
    const { left, top } = resolveLayerOffset(layer, out, overlay);
    blendOver(out, overlay, left, top);
  }
  return out;
}

function computeStats(raster: Raster): ImageStats {
  const mins = [255, 255, 255, 255];
  const maxs = [0, 0, 0, 0];
  const sums = [0, 0, 0, 0];
  const sumSqs = [0, 0, 0, 0];
  const count = raster.width * raster.height;
  for (let i = 0; i < raster.px.length; i += 4) {
    for (let c = 0; c < 4; c++) {
      const v = raster.px[i + c];
      if (v < mins[c]) mins[c] = v;
      if (v > maxs[c]) maxs[c] = v;
      sums[c] += v;
      sumSqs[c] += v * v;
    }
  }
  const make = (c: number): ChannelStats => {
    const mean = sums[c] / count;
    const variance = Math.max(0, sumSqs[c] / count - mean * mean);
    return { min: mins[c], max: maxs[c], mean, stdev: Math.sqrt(variance) };
  };
  const channels: readonly [ChannelStats, ChannelStats, ChannelStats, ChannelStats] = [
    make(0),
    make(1),
    make(2),
    make(3),
  ];
  return { channels, isOpaque: mins[3] === 255 };
}

type OpExecutor<K extends PipelineOp["kind"]> = (
  raster: Raster,
  op: Extract<PipelineOp, { readonly kind: K }>,
  maxPixels: number,
) => Raster | Promise<Raster>;

const OP_EXECUTORS: { readonly [K in PipelineOp["kind"]]: OpExecutor<K> } = {
  resize: (r, op, max) => applyResize(r, op.options, max),
  extract: (r, op) => applyExtract(r, op.region),
  rotate: (r, op) => applyRotate(r, op.angle),
  flip: (r) => applyFlip(r),
  flop: (r) => applyFlop(r),
  grayscale: (r) => applyGrayscale(r),
  negate: (r) => applyNegate(r),
  modulate: (r, op) => applyModulate(r, op.options),
  tint: (r, op) => applyTint(r, op.color),
  blur: (r, op) => applyBlur(r, op.sigma),
  flatten: (r, op) => applyFlatten(r, op.background),
  composite: (r, op, max) => applyComposite(r, op.layers, max),
};

async function applyOp(raster: Raster, op: PipelineOp, maxPixels: number): Promise<Raster> {
  const exec = OP_EXECUTORS[op.kind] as (
    r: Raster,
    o: PipelineOp,
    m: number,
  ) => Raster | Promise<Raster>;
  return await exec(raster, op, maxPixels);
}

// ── Resize & option parsing helpers ───────────────────────────────────────────

function parseResizeArgs(
  widthOrOpts: number | null | undefined | ResizeOptions,
  height?: number | null,
  opts?: Omit<ResizeOptions, "width" | "height">,
): ResizeOptions {
  const normalized: ResizeOptions = typeof widthOrOpts === "object" && widthOrOpts !== null
    ? widthOrOpts
    : { ...opts, width: widthOrOpts ?? undefined, height: height ?? undefined };
  if (normalized.width !== undefined) assertPositiveInt(normalized.width, "resize.width");
  if (normalized.height !== undefined) assertPositiveInt(normalized.height, "resize.height");
  if (normalized.width === undefined && normalized.height === undefined) {
    throw new RangeError("image-ops: resize requires at least one of width or height");
  }
  return normalized;
}

function validateModulate(options: ModulateOptions): void {
  const entries: readonly [string, number | undefined][] = [
    ["brightness", options.brightness],
    ["contrast", options.contrast],
    ["saturation", options.saturation],
  ];
  for (const [name, value] of entries) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`image-ops: modulate.${name} must be a non-negative finite number`);
    }
  }
}

function validateJpegQuality(quality: number): number {
  if (!Number.isFinite(quality) || quality < 1 || quality > 100) {
    throw new RangeError(`image-ops: jpeg quality must be between 1 and 100, got ${quality}`);
  }
  return Math.round(quality);
}

const VALID_ANGLES = new Set<number>([0, 90, 180, 270]);

// ── ImagePipeline ─────────────────────────────────────────────────────────────

let makePipeline!: (
  source: PipelineSource,
  ops: readonly PipelineOp[],
  outputFormat: OutputFormat | undefined,
  jpegQuality: number,
  maxInputPixels: number,
) => ImagePipeline;

let executePipeline!: (pipeline: ImagePipeline, maxPixelsCap?: number) => Promise<Raster>;

/**
 * Immutable, chainable image processing pipeline backed by `@denext/photon` WASM.
 *
 * Each transform method returns a new pipeline without mutating the parent, so calling
 * {@linkcode clone} (or branching directly) is safe for generating multiple output variants.
 */
export class ImagePipeline {
  readonly #source: PipelineSource;
  readonly #ops: readonly PipelineOp[];
  readonly #outputFormat: OutputFormat | undefined;
  readonly #jpegQuality: number;
  readonly #maxInputPixels: number;

  private constructor(
    source: PipelineSource,
    ops: readonly PipelineOp[],
    outputFormat: OutputFormat | undefined,
    jpegQuality: number,
    maxInputPixels: number,
  ) {
    this.#source = source;
    this.#ops = ops;
    this.#outputFormat = outputFormat;
    this.#jpegQuality = jpegQuality;
    this.#maxInputPixels = maxInputPixels;
  }

  static {
    makePipeline = (source, ops, outputFormat, jpegQuality, maxInputPixels) =>
      new ImagePipeline(source, ops, outputFormat, jpegQuality, maxInputPixels);
    executePipeline = (pipeline, maxPixelsCap) => pipeline.#execute(maxPixelsCap);
  }

  #withOp(op: PipelineOp): ImagePipeline {
    return new ImagePipeline(
      this.#source,
      [...this.#ops, op],
      this.#outputFormat,
      this.#jpegQuality,
      this.#maxInputPixels,
    );
  }

  #resolveOutputFormat(): OutputFormat {
    if (this.#outputFormat) return this.#outputFormat;
    if (this.#source.kind === "bytes") {
      const detected = detectFormat(this.#source.bytes);
      if (detected === "png" || detected === "jpeg" || detected === "webp") {
        return detected;
      }
    }
    return "png";
  }

  async #execute(maxPixelsCap?: number): Promise<Raster> {
    const maxPixels = maxPixelsCap !== undefined
      ? Math.min(this.#maxInputPixels, maxPixelsCap)
      : this.#maxInputPixels;
    let raster = await materializeSource(this.#source, maxPixels);
    for (const op of this.#ops) {
      raster = await applyOp(raster, op, maxPixels);
    }
    return raster;
  }

  /**
   * Create an independent branch of this pipeline so multiple sizes or formats can be
   * derived from shared preprocessing without mutating the parent.
   *
   * @returns A cloned pipeline sharing the same source and queued operations.
   */
  clone(): ImagePipeline {
    return new ImagePipeline(
      this.#source,
      [...this.#ops],
      this.#outputFormat,
      this.#jpegQuality,
      this.#maxInputPixels,
    );
  }

  /**
   * Resize the image using `@denext/photon`'s high-quality resampling filters.
   *
   * @param widthOrOpts Target width in pixels (or `null`/`undefined` to derive from height),
   *   or a full {@linkcode ResizeOptions} object.
   * @param height Target height in pixels when passing positional arguments.
   * @param options Additional fit, position, background, enlargement, and kernel options.
   * @returns A new pipeline with the resize operation queued.
   */
  resize(
    widthOrOpts: number | null | undefined | ResizeOptions,
    height?: number | null,
    options?: Omit<ResizeOptions, "width" | "height">,
  ): ImagePipeline {
    const parsed = parseResizeArgs(widthOrOpts, height, options);
    return this.#withOp({ kind: "resize", options: parsed });
  }

  /**
   * Crop a rectangular region out of the image with strict bounds validation.
   *
   * @param region Zero-based `{ left, top, width, height }` rectangle.
   * @returns A new pipeline with the crop queued.
   */
  extract(region: ExtractRegion): ImagePipeline {
    assertNonNegativeInt(region.left, "extract.left");
    assertNonNegativeInt(region.top, "extract.top");
    assertPositiveInt(region.width, "extract.width");
    assertPositiveInt(region.height, "extract.height");
    return this.#withOp({ kind: "extract", region });
  }

  /**
   * Rotate the image losslessly by a multiple of 90 degrees clockwise.
   *
   * @param angle Clockwise rotation in degrees (`0`, `90`, `180`, or `270`; default `0`).
   * @returns A new pipeline with the rotation queued.
   */
  rotate(angle: RotationAngle = 0): ImagePipeline {
    if (!VALID_ANGLES.has(angle)) {
      throw new RangeError(`image-ops: rotate angle must be 0, 90, 180, or 270, got ${angle}`);
    }
    return this.#withOp({ kind: "rotate", angle });
  }

  /**
   * Mirror the image vertically (top to bottom).
   *
   * @returns A new pipeline with vertical flip queued.
   */
  flip(): ImagePipeline {
    return this.#withOp({ kind: "flip" });
  }

  /**
   * Mirror the image horizontally (left to right).
   *
   * @returns A new pipeline with horizontal flop queued.
   */
  flop(): ImagePipeline {
    return this.#withOp({ kind: "flop" });
  }

  /**
   * Convert RGB channels to BT.709 luminance grayscale while preserving alpha.
   *
   * @returns A new pipeline with grayscale conversion queued.
   */
  grayscale(): ImagePipeline {
    return this.#withOp({ kind: "grayscale" });
  }

  /**
   * Invert RGB channels (`255 - c`) while preserving alpha.
   *
   * @returns A new pipeline with channel inversion queued.
   */
  negate(): ImagePipeline {
    return this.#withOp({ kind: "negate" });
  }

  /**
   * Adjust brightness, contrast, and/or saturation.
   *
   * @param options Multipliers (`1` = unchanged).
   * @returns A new pipeline with colour modulation queued.
   */
  modulate(options: ModulateOptions): ImagePipeline {
    validateModulate(options);
    return this.#withOp({ kind: "modulate", options });
  }

  /**
   * Tint the image using the specified colour based on pixel luminance, preserving alpha.
   *
   * @param color Target tint colour.
   * @returns A new pipeline with tinting queued.
   */
  tint(color: RgbaColor): ImagePipeline {
    return this.#withOp({ kind: "tint", color: normalizeRgba(color) });
  }

  /**
   * Apply a separable Gaussian blur to RGBA pixels.
   *
   * @param sigma Standard deviation of the Gaussian kernel (`>= 0`; default `1`).
   * @returns A new pipeline with blur queued.
   */
  blur(sigma = 1): ImagePipeline {
    if (!Number.isFinite(sigma) || sigma < 0) {
      throw new RangeError(
        `image-ops: blur sigma must be a non-negative finite number, got ${sigma}`,
      );
    }
    return this.#withOp({ kind: "blur", sigma });
  }

  /**
   * Alpha-composite transparent pixels onto an opaque background colour.
   *
   * @param background Opaque background colour (defaults to black `{ r: 0, g: 0, b: 0 }`).
   * @returns A new pipeline with alpha flattening queued.
   */
  flatten(background: RgbaColor = { r: 0, g: 0, b: 0 }): ImagePipeline {
    return this.#withOp({ kind: "flatten", background: normalizeRgba(background, true) });
  }

  /**
   * Alpha-blend one or more overlay layers onto the image at explicit coordinates or gravity.
   *
   * @param layers Overlay layer definitions applied in order.
   * @returns A new pipeline with compositing queued.
   */
  composite(layers: readonly CompositeLayer[]): ImagePipeline {
    return this.#withOp({ kind: "composite", layers: [...layers] });
  }

  /**
   * Set the output format to PNG.
   *
   * @returns A new pipeline configured for PNG encoding.
   */
  png(): ImagePipeline {
    return this.toFormat("png");
  }

  /**
   * Set the output format to JPEG with optional quality (`1..100`, default `80`).
   *
   * @param options Optional JPEG encoding settings.
   * @returns A new pipeline configured for JPEG encoding.
   */
  jpeg(options?: JpegOptions): ImagePipeline {
    return this.toFormat("jpeg", options);
  }

  /**
   * Set the output format to WebP.
   *
   * @returns A new pipeline configured for WebP encoding.
   */
  webp(): ImagePipeline {
    return this.toFormat("webp");
  }

  /**
   * Set the output container format (`"png"`, `"jpeg"`, or `"webp"`).
   *
   * @param format Target output format.
   * @param options Format-specific encoding options (e.g. JPEG `quality`).
   * @returns A new pipeline configured for the requested output format.
   */
  toFormat(format: OutputFormat, options?: FormatOptions): ImagePipeline {
    const quality = options?.quality !== undefined
      ? validateJpegQuality(options.quality)
      : this.#jpegQuality;
    return new ImagePipeline(
      this.#source,
      this.#ops,
      format,
      quality,
      this.#maxInputPixels,
    );
  }

  /**
   * Return metadata for the pipeline. When no transforms are queued on encoded bytes,
   * inspects the container header without decoding; otherwise runs queued transforms and
   * reports the resulting dimensions and format.
   *
   * @returns Image metadata.
   */
  async metadata(): Promise<ImageMetadata> {
    if (this.#ops.length === 0) {
      if (this.#source.kind === "bytes") {
        return inspectImage(this.#source.bytes);
      }
      const { width, height, channels = 4 } = this.#source.spec;
      return {
        width,
        height,
        format: this.#outputFormat ?? "png",
        channels,
        hasAlpha: channels === 4,
        size: width * height * 4,
      };
    }
    const raster = await this.#execute();
    const format = this.#resolveOutputFormat();
    const hasAlpha = format !== "jpeg";
    return {
      width: raster.width,
      height: raster.height,
      format,
      channels: hasAlpha ? 4 : 3,
      hasAlpha,
      size: raster.px.byteLength,
    };
  }

  /**
   * Execute queued transforms and compute per-channel `[R, G, B, A]` min/max/mean/stdev
   * statistics along with an `isOpaque` flag.
   *
   * @returns Per-channel image statistics.
   */
  async stats(): Promise<ImageStats> {
    const raster = await this.#execute();
    return computeStats(raster);
  }

  /**
   * Execute the pipeline and encode the result to a `Uint8Array`.
   *
   * @returns Encoded output image bytes.
   */
  async toBuffer(): Promise<Uint8Array> {
    const { data } = await this.toBufferWithInfo();
    return data;
  }

  /**
   * Execute the pipeline and return both the encoded bytes and output metadata.
   *
   * @returns Encoded bytes and {@linkcode ImageOutputInfo}.
   */
  async toBufferWithInfo(): Promise<ImageOutputResult> {
    const raster = await this.#execute();
    const format = this.#resolveOutputFormat();
    const data = await encodeRaster(raster, format, this.#jpegQuality);
    return {
      data,
      info: {
        format,
        width: raster.width,
        height: raster.height,
        channels: format === "jpeg" ? 3 : 4,
        size: data.byteLength,
      },
    };
  }

  /**
   * Execute the pipeline, encode the result, and write it to `path` on disk.
   *
   * @param path Destination file path.
   * @returns Output metadata for the written file.
   */
  async toFile(path: string): Promise<ImageOutputInfo> {
    const { data, info } = await this.toBufferWithInfo();
    await Deno.writeFile(path, data);
    return info;
  }
}

/**
 * Create a new chainable {@linkcode ImagePipeline} from encoded image bytes, an
 * `ArrayBuffer`, or a solid-canvas specification.
 *
 * @param input Encoded PNG/JPEG/WebP/GIF/AVIF bytes, `ArrayBuffer`, or {@linkcode ImageCreateOptions}.
 * @param options Optional pipeline safety configuration (e.g. `maxInputPixels`).
 * @returns An immutable {@linkcode ImagePipeline}.
 */
export function image(
  input: ImageInput,
  options?: ImagePipelineOptions,
): ImagePipeline {
  const source = normalizeSource(input);
  const maxPixels = resolveMaxPixels(options);
  return makePipeline(source, [], undefined, 80, maxPixels);
}

/**
 * Read an image file from disk and create a chainable {@linkcode ImagePipeline}.
 *
 * @param path Path to an image file on disk.
 * @param options Optional pipeline safety configuration (e.g. `maxInputPixels`).
 * @returns An immutable {@linkcode ImagePipeline} backed by the file's bytes.
 */
export async function fromFile(
  path: string,
  options?: ImagePipelineOptions,
): Promise<ImagePipeline> {
  const bytes = await Deno.readFile(path);
  return image(bytes, options);
}
