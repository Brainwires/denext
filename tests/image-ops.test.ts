import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  type ChannelStats,
  type CompositeGravity,
  type CompositeLayer,
  DEFAULT_MAX_INPUT_PIXELS,
  type ExtractRegion,
  type FormatOptions,
  fromFile,
  image,
  type ImageCreateOptions,
  type ImageCreateSpec,
  type ImageFormat,
  type ImageInput,
  type ImageMetadata,
  type ImageOutputInfo,
  type ImageOutputResult,
  ImagePipeline,
  type ImagePipelineOptions,
  type ImageStats,
  inspectImage,
  type JpegOptions,
  type ModulateOptions,
  type OutputFormat,
  type ResizeFit,
  type ResizeKernel,
  type ResizeOptions,
  type ResizePosition,
  type RgbaColor,
  type RotationAngle,
} from "../src/server/image-ops.ts";

/** Build a PNG from an exact `width × height` RGBA pixel array via `@denext/photon`. */
async function makePngFromPixels(
  width: number,
  height: number,
  pixels: readonly number[],
): Promise<Uint8Array> {
  const { PhotonImage } = await import("@denext/photon");
  const img = new PhotonImage(new Uint8Array(pixels), width, height);
  try {
    return img.get_bytes();
  } finally {
    img.free();
  }
}

/** Decode any encoded image back to raw RGBA pixels for exact pixel assertions. */
async function decodePixels(
  bytes: Uint8Array,
): Promise<{ width: number; height: number; px: Uint8Array }> {
  const { PhotonImage } = await import("@denext/photon");
  const img = PhotonImage.new_from_byteslice(bytes);
  try {
    return { width: img.get_width(), height: img.get_height(), px: img.get_raw_pixels() };
  } finally {
    img.free();
  }
}

/** Read the `[r, g, b, a]` tuple at `(x, y)` in a decoded raster. */
function pixelAt(
  raster: { width: number; px: Uint8Array },
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * raster.width + x) * 4;
  return [raster.px[i], raster.px[i + 1], raster.px[i + 2], raster.px[i + 3]];
}

/** Build a synthetic PNG IHDR-only byte header (for fast header/bomb tests). */
function fakePngHeader(width: number, height: number, colorType: number): Uint8Array {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(8, 13);
  b.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  dv.setUint32(16, width);
  dv.setUint32(20, height);
  b[24] = 8; // bit depth
  b[25] = colorType;
  return b;
}

/** Build a minimal GIF89a header for zero-decode inspection tests. */
function fakeGifHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(13);
  b.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  const dv = new DataView(b.buffer);
  dv.setUint16(6, width, true);
  dv.setUint16(8, height, true);
  return b;
}

/** Build a minimal WebP VP8/VP8L/VP8X header for zero-decode inspection tests. */
function fakeWebpHeader(kind: "VP8 " | "VP8L" | "VP8X", alpha: boolean): Uint8Array {
  const b = new Uint8Array(32);
  b.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  b.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  for (let i = 0; i < 4; i++) b[12 + i] = kind.charCodeAt(i);
  const dv = new DataView(b.buffer);
  if (kind === "VP8X") {
    b[20] = alpha ? 0x10 : 0x00;
    // width - 1 = 99 (100px), height - 1 = 49 (50px)
    b[24] = 99;
    b[27] = 49;
  } else if (kind === "VP8 ") {
    b[23] = 0x9d;
    b[24] = 0x01;
    b[25] = 0x2a;
    dv.setUint16(26, 64, true);
    dv.setUint16(28, 32, true);
  } else {
    b[20] = 0x2f;
    // 14-bit (width-1)=15, (height-1)=7, alpha bit at bit 28 (b[24] & 0x10)
    b[21] = 15;
    b[22] = (7 & 0x03) << 6;
    b[23] = (7 >> 2) & 0xff;
    b[24] = alpha ? 0x10 : 0x00;
  }
  return b;
}

/** Minimal valid 2x2 four-colour PNG: TL=red, TR=green, BL=blue, BR=yellow. */
function quadPng(): Promise<Uint8Array> {
  return makePngFromPixels(2, 2, [
    255,
    0,
    0,
    255, // (0,0) red
    0,
    255,
    0,
    255, // (1,0) green
    0,
    0,
    255,
    255, // (0,1) blue
    255,
    255,
    0,
    255, // (1,1) yellow
  ]);
}

Deno.test("image-ops: inspectImage handles PNG, JPEG, WebP, GIF, AVIF headers without decode", async () => {
  // PNG color types: 0 (gray), 2 (rgb), 3 (palette), 4 (gray+alpha), 6 (rgba), unknown (99)
  const expectedPng: readonly [number, 1 | 2 | 3 | 4, boolean][] = [
    [0, 1, false],
    [2, 3, false],
    [3, 3, false],
    [4, 2, true],
    [6, 4, true],
    [99, 4, true],
  ];
  for (const [colorType, channels, hasAlpha] of expectedPng) {
    const meta: ImageMetadata = inspectImage(fakePngHeader(120, 80, colorType));
    assertEquals(meta, {
      width: 120,
      height: 80,
      format: "png",
      channels,
      hasAlpha,
      size: 33,
    });
  }

  // Real JPEG encoded by photon
  const jpegBytes = await image({
    create: { width: 16, height: 12, background: { r: 100, g: 150, b: 200 } },
  }).jpeg({ quality: 85 }).toBuffer();
  const jpegMeta = inspectImage(jpegBytes);
  assertEquals(jpegMeta.format, "jpeg");
  assertEquals(jpegMeta.width, 16);
  assertEquals(jpegMeta.height, 12);
  assertEquals(jpegMeta.channels, 3);
  assertEquals(jpegMeta.hasAlpha, false);
  assertEquals(jpegMeta.size, jpegBytes.byteLength);

  // Real WebP + synthetic VP8 / VP8L / VP8X headers
  const webpBytes = await image({
    create: { width: 10, height: 14, background: { r: 20, g: 40, b: 60, alpha: 0.5 } },
  }).webp().toBuffer();
  const realWebpMeta = inspectImage(webpBytes);
  assertEquals(realWebpMeta.format, "webp");
  assertEquals(realWebpMeta.width, 10);
  assertEquals(realWebpMeta.height, 14);

  assertEquals(inspectImage(fakeWebpHeader("VP8 ", false)), {
    width: 64,
    height: 32,
    format: "webp",
    channels: 3,
    hasAlpha: false,
    size: 32,
  });
  assertEquals(inspectImage(fakeWebpHeader("VP8L", true)), {
    width: 16,
    height: 8,
    format: "webp",
    channels: 4,
    hasAlpha: true,
    size: 32,
  });
  assertEquals(inspectImage(fakeWebpHeader("VP8L", false)), {
    width: 16,
    height: 8,
    format: "webp",
    channels: 3,
    hasAlpha: false,
    size: 32,
  });
  assertEquals(inspectImage(fakeWebpHeader("VP8X", true)), {
    width: 100,
    height: 50,
    format: "webp",
    channels: 4,
    hasAlpha: true,
    size: 32,
  });
  assertEquals(inspectImage(fakeWebpHeader("VP8X", false)), {
    width: 100,
    height: 50,
    format: "webp",
    channels: 3,
    hasAlpha: false,
    size: 32,
  });

  // GIF header
  assertEquals(inspectImage(fakeGifHeader(48, 24)), {
    width: 48,
    height: 24,
    format: "gif",
    channels: 4,
    hasAlpha: true,
    size: 13,
  });

  // Real AVIF encoded via @denext/avif (also tests AVIF decoding in pipeline!)
  const { encode: encodeAvif } = await import("@denext/avif");
  const avifRaw = new Uint8ClampedArray(8 * 6 * 4);
  for (let i = 0; i < avifRaw.length; i += 4) {
    avifRaw[i] = 200;
    avifRaw[i + 1] = 100;
    avifRaw[i + 2] = 50;
    avifRaw[i + 3] = 255;
  }
  const avifBuf = new Uint8Array(await encodeAvif({ data: avifRaw, width: 8, height: 6 }));
  const avifMeta = inspectImage(avifBuf);
  assertEquals(avifMeta.format, "avif");
  assertEquals(avifMeta.width, 8);
  assertEquals(avifMeta.height, 6);
  assertEquals(avifMeta.channels, 3);
  assertEquals(avifMeta.hasAlpha, false);

  // Decode AVIF through pipeline and default-encode to PNG
  const avifOut = await image(avifBuf).toBufferWithInfo();
  assertEquals(avifOut.info.format, "png");
  assertEquals(avifOut.info.width, 8);
  assertEquals(avifOut.info.height, 6);

  // Invalid / truncated / zero-dimension headers
  assertThrows(() => inspectImage(new Uint8Array([1, 2, 3, 4])), Error, "unrecognized");
  assertThrows(() => inspectImage(fakePngHeader(0, 10, 6)), Error, "unrecognized");
  assertThrows(() => inspectImage(fakePngHeader(10, 0, 6)), Error, "unrecognized");
});

Deno.test("image-ops: factories (Uint8Array, ArrayBuffer, create, fromFile/toFile) and validation", async () => {
  const spec: ImageCreateSpec = {
    width: 6,
    height: 4,
    channels: 4,
    background: { r: 10, g: 20, b: 30, alpha: 0.5 },
  };
  const createOpts: ImageCreateOptions = { create: spec };
  const pipe = image(createOpts);
  assert(pipe instanceof ImagePipeline);

  const metaCreate = await pipe.metadata();
  assertEquals(metaCreate, {
    width: 6,
    height: 4,
    format: "png",
    channels: 4,
    hasAlpha: true,
    size: 6 * 4 * 4,
  });

  // Channels = 3 forces opaque alpha
  const rgbPipe = image({
    create: { width: 4, height: 4, channels: 3, background: { r: 50, g: 60, b: 70, alpha: 0.2 } },
  });
  const rgbMeta = await rgbPipe.jpeg().metadata();
  assertEquals(rgbMeta.channels, 3);
  assertEquals(rgbMeta.hasAlpha, false);
  assertEquals(rgbMeta.format, "jpeg");
  const rgbStats = await rgbPipe.stats();
  assertEquals(rgbStats.isOpaque, true);

  // ArrayBuffer input + round-trip via toFile / fromFile
  const pngBytes = await pipe.png().toBuffer();
  const abCopy = pngBytes.slice().buffer;
  const fromAb = await image(abCopy).metadata();
  assertEquals(fromAb.width, 6);
  assertEquals(fromAb.height, 4);

  const dir = await Deno.makeTempDir({ prefix: "denext-image-ops-" });
  try {
    const outPath = `${dir}/out.png`;
    const written: ImageOutputInfo = await image(pngBytes).toFile(outPath);
    assertEquals(written.format, "png");
    assertEquals(written.width, 6);
    assertEquals(written.height, 4);
    assertEquals(written.channels, 4);
    assert(written.size > 0);

    const reloaded = await fromFile(outPath);
    const meta = await reloaded.metadata();
    assertEquals(meta.width, 6);
    assertEquals(meta.height, 4);
    assertEquals(meta.format, "png");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }

  // Input validation errors
  assertThrows(
    () => image("not-valid" as unknown as ImageInput),
    TypeError,
    "Uint8Array, ArrayBuffer, or ImageCreateOptions",
  );
  assertThrows(
    () =>
      image({
        create: {
          width: 4,
          height: 4,
          channels: 2 as unknown as 3,
          background: { r: 0, g: 0, b: 0 },
        },
      }),
    RangeError,
    "create.channels",
  );
  assertThrows(
    () => image({ create: { width: 0, height: 4, background: { r: 0, g: 0, b: 0 } } }),
    RangeError,
    "positive integer",
  );
  assertThrows(
    () => image({ create: { width: 4, height: 4, background: { r: NaN, g: 0, b: 0 } } }),
    RangeError,
    "finite numbers",
  );
  assertThrows(
    () => image(createOpts, { maxInputPixels: 0 }),
    RangeError,
    "maxInputPixels",
  );
});

Deno.test("image-ops: pixel-count bomb guard blocks huge headers, canvases, and resizes", async () => {
  assertEquals(DEFAULT_MAX_INPUT_PIXELS, 100_000_000);

  // 20000 x 20000 = 400M pixels (> 100M default), only 33 bytes on wire
  const bombHeader = fakePngHeader(20_000, 20_000, 6);
  await assertRejects(
    () => image(bombHeader).toBuffer(),
    RangeError,
    "exceeds maxInputPixels",
  );

  // Custom low maxInputPixels rejects real small PNG before decode
  const smallPng = await quadPng();
  const opts: ImagePipelineOptions = { maxInputPixels: 3 };
  await assertRejects(
    () => image(smallPng, opts).toBuffer(),
    RangeError,
    "exceeds maxInputPixels",
  );

  // Rejects synthesized canvas before allocating RGBA buffer
  await assertRejects(
    () =>
      image(
        { create: { width: 10, height: 10, background: { r: 0, g: 0, b: 0 } } },
        { maxInputPixels: 50 },
      ).toBuffer(),
    RangeError,
    "exceeds maxInputPixels",
  );

  // Rejects resize target exceeding maxInputPixels
  await assertRejects(
    () => image(smallPng, { maxInputPixels: 16 }).resize(10, 10, { fit: "fill" }).toBuffer(),
    RangeError,
    "exceeds maxInputPixels",
  );
});

Deno.test("image-ops: resize supports all fits, positions, kernels, single-axis, and withoutEnlargement", async () => {
  // 20x10 landscape image: left half red, right half blue
  const px = new Uint8Array(20 * 10 * 4);
  for (let y = 0; y < 10; y++) {
    for (let x = 0; x < 20; x++) {
      const i = (y * 20 + x) * 4;
      if (x < 10) {
        px[i] = 255;
      } else {
        px[i + 2] = 255;
      }
      px[i + 3] = 255;
    }
  }
  const landscape = await makePngFromPixels(20, 10, Array.from(px));

  // Width-only and height-only positional args
  const wOnly = await image(landscape).resize(10).toBufferWithInfo();
  assertEquals(wOnly.info.width, 10);
  assertEquals(wOnly.info.height, 5);

  const hOnly = await image(landscape).resize(null, 20).toBufferWithInfo();
  assertEquals(hOnly.info.width, 40);
  assertEquals(hOnly.info.height, 20);

  // Same-size fast path (no WASM resize needed)
  const sameSize = await image(landscape).resize({ width: 20, height: 10, fit: "fill" })
    .toBufferWithInfo();
  assertEquals(sameSize.info.width, 20);
  assertEquals(sameSize.info.height, 10);

  // All 5 fits
  const fits: readonly [ResizeFit, number, number][] = [
    ["cover", 10, 10],
    ["contain", 10, 10],
    ["fill", 10, 10],
    ["inside", 10, 5],
    ["outside", 20, 10],
  ];
  for (const [fit, expW, expH] of fits) {
    const res = await image(landscape).resize(10, 10, { fit }).toBufferWithInfo();
    assertEquals(res.info.width, expW, `fit=${fit} width`);
    assertEquals(res.info.height, expH, `fit=${fit} height`);
  }

  // Cover with positions left vs right selects red vs blue half
  const coverLeft = await decodePixels(
    await image(landscape).resize(10, 10, { fit: "cover", position: "left", kernel: "nearest" })
      .toBuffer(),
  );
  assertEquals(pixelAt(coverLeft, 5, 5), [255, 0, 0, 255]);

  const coverRight = await decodePixels(
    await image(landscape).resize(10, 10, { fit: "cover", position: "right", kernel: "nearest" })
      .toBuffer(),
  );
  assertEquals(pixelAt(coverRight, 5, 5), [0, 0, 255, 255]);

  // Contain with custom letterbox background and top / bottom / center positions
  const bg: RgbaColor = { r: 0, g: 255, b: 0, alpha: 1 };
  const positions: readonly ResizePosition[] = ["center", "top", "bottom", "left", "right"];
  for (const position of positions) {
    const out = await image(landscape).resize(10, 10, {
      fit: "contain",
      position,
      background: bg,
    }).toBufferWithInfo();
    assertEquals(out.info.width, 10);
    assertEquals(out.info.height, 10);
  }
  const containTop = await decodePixels(
    await image(landscape).resize(10, 10, {
      fit: "contain",
      position: "top",
      background: bg,
      kernel: "nearest",
    }).toBuffer(),
  );
  assertEquals(pixelAt(containTop, 5, 9), [0, 255, 0, 255]); // green letterbox at bottom

  const containBottom = await decodePixels(
    await image(landscape).resize(10, 10, {
      fit: "contain",
      position: "bottom",
      background: bg,
      kernel: "nearest",
    }).toBuffer(),
  );
  assertEquals(pixelAt(containBottom, 5, 0), [0, 255, 0, 255]); // green letterbox at top

  // withoutEnlargement across single-axis and all 5 fits
  const noEnlargeW = await image(landscape).resize(100, undefined, { withoutEnlargement: true })
    .toBufferWithInfo();
  assertEquals([noEnlargeW.info.width, noEnlargeW.info.height], [20, 10]);

  const noEnlargeH = await image(landscape).resize(null, 100, { withoutEnlargement: true })
    .toBufferWithInfo();
  assertEquals([noEnlargeH.info.width, noEnlargeH.info.height], [20, 10]);

  const noEnlargeFill = await image(landscape).resize(100, 100, {
    fit: "fill",
    withoutEnlargement: true,
  }).toBufferWithInfo();
  assertEquals([noEnlargeFill.info.width, noEnlargeFill.info.height], [20, 10]);

  const noEnlargeInside = await image(landscape).resize(100, 100, {
    fit: "inside",
    withoutEnlargement: true,
  }).toBufferWithInfo();
  assertEquals([noEnlargeInside.info.width, noEnlargeInside.info.height], [20, 10]);

  const noEnlargeCover = await image(landscape).resize(100, 100, {
    fit: "cover",
    withoutEnlargement: true,
  }).toBufferWithInfo();
  assertEquals([noEnlargeCover.info.width, noEnlargeCover.info.height], [20, 10]);

  // Cover with partial withoutEnlargement (20x10 -> 10x100 crops width to 10 without upscaling height)
  const noEnlargePartialCover = await image(landscape).resize(10, 100, {
    fit: "cover",
    withoutEnlargement: true,
  }).toBufferWithInfo();
  assertEquals([noEnlargePartialCover.info.width, noEnlargePartialCover.info.height], [10, 10]);

  const noEnlargeContain = await image(landscape).resize(40, 40, {
    fit: "contain",
    withoutEnlargement: true,
    background: bg,
  }).toBufferWithInfo();
  assertEquals([noEnlargeContain.info.width, noEnlargeContain.info.height], [40, 40]);

  // All 5 kernels
  const kernels: readonly ResizeKernel[] = [
    "lanczos3",
    "catmullRom",
    "gaussian",
    "triangle",
    "nearest",
  ];
  for (const kernel of kernels) {
    const r = await image(landscape).resize(8, 4, { fit: "fill", kernel }).toBufferWithInfo();
    assertEquals(r.info.width, 8);
    assertEquals(r.info.height, 4);
  }

  // Invalid resize arguments
  assertThrows(() => image(landscape).resize({}), RangeError, "at least one");
  assertThrows(() => image(landscape).resize(0, 10), RangeError, "positive integer");
  assertThrows(() => image(landscape).resize(10, -5), RangeError, "positive integer");
  assertThrows(() => image(landscape).resize(10.5), RangeError, "positive integer");
});

Deno.test("image-ops: extract, rotate, flip, and flop preserve exact pixel values", async () => {
  const png = await quadPng();

  // Extract bottom-right yellow pixel
  const region: ExtractRegion = { left: 1, top: 1, width: 1, height: 1 };
  const cropped = await decodePixels(await image(png).extract(region).toBuffer());
  assertEquals(cropped.width, 1);
  assertEquals(cropped.height, 1);
  assertEquals(pixelAt(cropped, 0, 0), [255, 255, 0, 255]);

  // Strict bounds validation (call-time & runtime)
  assertThrows(
    () => image(png).extract({ left: -1, top: 0, width: 1, height: 1 }),
    RangeError,
    "non-negative integer",
  );
  assertThrows(
    () => image(png).extract({ left: 0, top: 0, width: 0, height: 1 }),
    RangeError,
    "positive integer",
  );
  await assertRejects(
    () => image(png).extract({ left: 1, top: 0, width: 2, height: 1 }).toBuffer(),
    RangeError,
    "exceeds image bounds",
  );
  await assertRejects(
    () => image(png).extract({ left: 0, top: 1, width: 1, height: 2 }).toBuffer(),
    RangeError,
    "exceeds image bounds",
  );

  // Rotate on asymmetric 3x2 image:
  // row 0: (10,0,0), (20,0,0), (30,0,0)
  // row 1: (40,0,0), (50,0,0), (60,0,0)
  const asym = await makePngFromPixels(3, 2, [
    10,
    0,
    0,
    255,
    20,
    0,
    0,
    255,
    30,
    0,
    0,
    255,
    40,
    0,
    0,
    255,
    50,
    0,
    0,
    255,
    60,
    0,
    0,
    255,
  ]);

  const r0 = await decodePixels(await image(asym).rotate().toBuffer());
  assertEquals([r0.width, r0.height], [3, 2]);
  assertEquals(pixelAt(r0, 0, 0)[0], 10);

  const r90 = await decodePixels(await image(asym).rotate(90).toBuffer());
  assertEquals([r90.width, r90.height], [2, 3]);
  assertEquals(pixelAt(r90, 0, 0)[0], 40);
  assertEquals(pixelAt(r90, 1, 0)[0], 10);
  assertEquals(pixelAt(r90, 1, 2)[0], 30);

  const r180 = await decodePixels(await image(asym).rotate(180).toBuffer());
  assertEquals([r180.width, r180.height], [3, 2]);
  assertEquals(pixelAt(r180, 0, 0)[0], 60);
  assertEquals(pixelAt(r180, 2, 1)[0], 10);

  const r270 = await decodePixels(await image(asym).rotate(270).toBuffer());
  assertEquals([r270.width, r270.height], [2, 3]);
  assertEquals(pixelAt(r270, 0, 0)[0], 30);
  assertEquals(pixelAt(r270, 0, 2)[0], 10);
  assertEquals(pixelAt(r270, 1, 2)[0], 40);

  assertThrows(
    () => image(asym).rotate(45 as unknown as RotationAngle),
    RangeError,
    "0, 90, 180, or 270",
  );

  // Flip (vertical mirror) on 2x2 quad: TL becomes blue, TR becomes yellow
  const flipped = await decodePixels(await image(png).flip().toBuffer());
  assertEquals(pixelAt(flipped, 0, 0), [0, 0, 255, 255]);
  assertEquals(pixelAt(flipped, 1, 0), [255, 255, 0, 255]);
  assertEquals(pixelAt(flipped, 0, 1), [255, 0, 0, 255]);
  assertEquals(pixelAt(flipped, 1, 1), [0, 255, 0, 255]);

  // Flop (horizontal mirror) on 2x2 quad: TL becomes green, TR becomes red
  const flopped = await decodePixels(await image(png).flop().toBuffer());
  assertEquals(pixelAt(flopped, 0, 0), [0, 255, 0, 255]);
  assertEquals(pixelAt(flopped, 1, 0), [255, 0, 0, 255]);
  assertEquals(pixelAt(flopped, 0, 1), [255, 255, 0, 255]);
  assertEquals(pixelAt(flopped, 1, 1), [0, 0, 255, 255]);
});

Deno.test("image-ops: grayscale, negate, modulate, tint, blur, and flatten", async () => {
  const semiRed: ImageCreateOptions = {
    create: { width: 2, height: 2, background: { r: 100, g: 200, b: 50, alpha: 0.5 } },
  };
  const alphaByte = Math.round(0.5 * 255);

  // Grayscale (BT.709): 0.2126*100 + 0.7152*200 + 0.0722*50 = 167.91 -> 168
  const gray = await decodePixels(await image(semiRed).grayscale().toBuffer());
  assertEquals(pixelAt(gray, 0, 0), [168, 168, 168, alphaByte]);

  // Negate preserves alpha
  const neg = await decodePixels(await image(semiRed).negate().toBuffer());
  assertEquals(pixelAt(neg, 0, 0), [155, 55, 205, alphaByte]);

  // Modulate: brightness, contrast, saturation
  const bright = await decodePixels(
    await image(semiRed).modulate({ brightness: 2 }).toBuffer(),
  );
  assertEquals(pixelAt(bright, 0, 0), [200, 255, 100, alphaByte]);

  const dark = await decodePixels(
    await image(semiRed).modulate({ brightness: 0 }).toBuffer(),
  );
  assertEquals(pixelAt(dark, 0, 0), [0, 0, 0, alphaByte]);

  const flatContrast = await decodePixels(
    await image(semiRed).modulate({ contrast: 0 }).toBuffer(),
  );
  assertEquals(pixelAt(flatContrast, 0, 0), [128, 128, 128, alphaByte]);

  const desat = await decodePixels(
    await image(semiRed).modulate({ saturation: 0 }).toBuffer(),
  );
  assertEquals(pixelAt(desat, 0, 0), [168, 168, 168, alphaByte]);

  const identityMod: ModulateOptions = {};
  const unchanged = await decodePixels(await image(semiRed).modulate(identityMod).toBuffer());
  assertEquals(pixelAt(unchanged, 0, 0), [100, 200, 50, alphaByte]);

  assertThrows(
    () => image(semiRed).modulate({ brightness: -1 }),
    RangeError,
    "modulate.brightness",
  );
  assertThrows(
    () => image(semiRed).modulate({ saturation: Infinity }),
    RangeError,
    "modulate.saturation",
  );

  // Tint: white tinted orange -> orange; half-strength tint blends 50%
  const white: ImageCreateOptions = {
    create: { width: 2, height: 2, background: { r: 255, g: 255, b: 255, alpha: 0.5 } },
  };
  const tinted = await decodePixels(
    await image(white).tint({ r: 200, g: 100, b: 0 }).toBuffer(),
  );
  assertEquals(pixelAt(tinted, 0, 0), [200, 100, 0, alphaByte]);

  const halfTint = await decodePixels(
    await image(white).tint({ r: 0, g: 0, b: 0, alpha: 0.5 }).toBuffer(),
  );
  assert(halfTint.px[0] >= 126 && halfTint.px[0] <= 129);

  // Blur: sigma=0 is no-op; sigma=1.5 blurs a white dot on a black canvas + handles transparent pixels
  const impulse = new Uint8Array(7 * 7 * 4);
  for (let i = 0; i < impulse.length; i += 4) impulse[i + 3] = 255;
  const centerIdx = (3 * 7 + 3) * 4;
  impulse[centerIdx] = 255;
  impulse[centerIdx + 1] = 255;
  impulse[centerIdx + 2] = 255;
  const impulsePng = await makePngFromPixels(7, 7, Array.from(impulse));

  const noBlur = await decodePixels(await image(impulsePng).blur(0).toBuffer());
  assertEquals(pixelAt(noBlur, 3, 3), [255, 255, 255, 255]);
  assertEquals(pixelAt(noBlur, 2, 3), [0, 0, 0, 255]);

  const blurred = await decodePixels(await image(impulsePng).blur().toBuffer());
  const centerVal = pixelAt(blurred, 3, 3)[0];
  const neighborVal = pixelAt(blurred, 2, 3)[0];
  assert(centerVal < 255 && centerVal > 0);
  assert(neighborVal > 0 && neighborVal < centerVal);

  // Fully transparent canvas blurred does not produce NaN or non-zero RGB
  const transparentBlur = await image({
    create: { width: 4, height: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
  }).blur(1).stats();
  assertEquals(transparentBlur.channels[3].max, 0);

  assertThrows(() => image(impulsePng).blur(-0.5), RangeError, "blur sigma");
  assertThrows(() => image(impulsePng).blur(NaN), RangeError, "blur sigma");

  // Flatten: 50% red (200,0,0) over opaque white (255,255,255) -> ~(228, 128, 128, 255)
  const flattened = await decodePixels(
    await image({
      create: { width: 2, height: 2, background: { r: 200, g: 0, b: 0, alpha: 0.5 } },
    }).flatten({ r: 255, g: 255, b: 255 }).toBuffer(),
  );
  const [fr, fg, fb, fa] = pixelAt(flattened, 0, 0);
  assertEquals(fa, 255);
  assert(Math.abs(fr - 227) <= 1);
  assert(Math.abs(fg - 127) <= 1);
  assert(Math.abs(fb - 127) <= 1);

  // Default flatten background (opaque black)
  const defaultFlat = await image({
    create: { width: 2, height: 2, background: { r: 200, g: 100, b: 50, alpha: 0 } },
  }).flatten().stats();
  assertEquals(defaultFlat.isOpaque, true);
  assertEquals(defaultFlat.channels[0].max, 0);
});

Deno.test("image-ops: composite blends layers at explicit coords and all gravities", async () => {
  const base: ImageCreateOptions = {
    create: { width: 10, height: 10, background: { r: 0, g: 0, b: 200, alpha: 1 } },
  };
  const dotRed: ImageCreateOptions = {
    create: { width: 2, height: 2, background: { r: 200, g: 0, b: 0, alpha: 1 } },
  };
  const dotGreenPipe = image({
    create: { width: 2, height: 2, background: { r: 0, g: 200, b: 0, alpha: 0.5 } },
  });
  const dotTransparent: ImageCreateOptions = {
    create: { width: 2, height: 2, background: { r: 255, g: 255, b: 255, alpha: 0 } },
  };

  // All 5 gravities
  const gravities: readonly [CompositeGravity, number, number][] = [
    ["northwest", 0, 0],
    ["northeast", 8, 0],
    ["southwest", 0, 8],
    ["southeast", 8, 8],
    ["center", 4, 4],
  ];
  for (const [gravity, ex, ey] of gravities) {
    const out = await decodePixels(
      await image(base).composite([{ input: dotRed, gravity }]).toBuffer(),
    );
    assertEquals(pixelAt(out, ex, ey), [200, 0, 0, 255], `gravity=${gravity}`);
  }

  // Multiple layers: default gravity (northwest), ImagePipeline overlay with alpha=0.5,
  // explicit clipped negative coords, left-only / top-only coords, and fully transparent overlay
  const layers: readonly CompositeLayer[] = [
    { input: dotRed },
    { input: dotGreenPipe, left: 4, top: 4 },
    { input: await image(dotRed).png().toBuffer(), left: -1, top: 8 },
    { input: dotRed, left: 6 },
    { input: dotRed, top: 6 },
    { input: dotTransparent, left: 4, top: 4 },
  ];
  const composed = await decodePixels(await image(base).composite(layers).toBuffer());
  assertEquals(pixelAt(composed, 0, 0), [200, 0, 0, 255]); // default northwest
  assertEquals(pixelAt(composed, 0, 8), [200, 0, 0, 255]); // clipped negative left
  assertEquals(pixelAt(composed, 6, 0), [200, 0, 0, 255]); // left-only (top defaults to 0)
  assertEquals(pixelAt(composed, 0, 6), [200, 0, 0, 255]); // top-only (left defaults to 0)
  const [mr, mg, mb, ma] = pixelAt(composed, 4, 4);
  assertEquals(mr, 0);
  assert(Math.abs(mg - 100) <= 1); // 50% green over blue
  assert(Math.abs(mb - 100) <= 1);
  assertEquals(ma, 255);
});

Deno.test("image-ops: formats, metadata after ops, stats, and clone immutability", async () => {
  const png = await quadPng();
  const base: ImagePipeline = image(png).clone().resize(8, 8, { fit: "fill" });

  // Branch with clone() into PNG, JPEG, and WebP concurrently
  const fmtOpts: FormatOptions = { quality: 75 };
  const jpegOpts: JpegOptions = { quality: 90 };
  const targetFmt: OutputFormat = "webp";

  const [pngRes, jpgRes, webpRes, fmtRes]: readonly ImageOutputResult[] = await Promise.all([
    base.clone().png().toBufferWithInfo(),
    base.clone().jpeg(jpegOpts).toBufferWithInfo(),
    base.clone().webp().toBufferWithInfo(),
    base.clone().toFormat(targetFmt, fmtOpts).toBufferWithInfo(),
  ]);

  assertEquals(pngRes.info.format, "png");
  assertEquals(pngRes.info.channels, 4);
  assertEquals(jpgRes.info.format, "jpeg");
  assertEquals(jpgRes.info.channels, 3);
  assertEquals(webpRes.info.format, "webp");
  assertEquals(webpRes.info.channels, 4);
  assertEquals(fmtRes.info.format, "webp");

  // Parent pipeline was NOT mutated by any branch
  const parentInfo = await base.toBufferWithInfo();
  assertEquals(parentInfo.info.format, "png");
  assertEquals(parentInfo.info.width, 8);
  assertEquals(parentInfo.info.height, 8);

  // Preserves source JPEG/WebP format when output format isn't overridden
  const jpgEcho = await image(jpgRes.data).flip().toBufferWithInfo();
  assertEquals(jpgEcho.info.format, "jpeg");
  const webpEcho = await image(webpRes.data).flop().toBufferWithInfo();
  assertEquals(webpEcho.info.format, "webp");

  // Post-transform metadata reports transformed dims & format (both JPEG and PNG)
  const postMeta = await base.clone().resize(4, 2, { fit: "fill" }).jpeg().metadata();
  assertEquals(postMeta.width, 4);
  assertEquals(postMeta.height, 2);
  assertEquals(postMeta.format, "jpeg");
  assertEquals(postMeta.channels, 3);
  assertEquals(postMeta.hasAlpha, false);

  const postPngMeta = await base.clone().resize(4, 2, { fit: "fill" }).png().metadata();
  assertEquals(postPngMeta.format, "png");
  assertEquals(postPngMeta.channels, 4);
  assertEquals(postPngMeta.hasAlpha, true);

  // Stats accuracy on 2x2 quad (R: [255,0,0,255] -> min 0, max 255, mean 127.5, stdev 127.5)
  const stats: ImageStats = await image(png).stats();
  const redStats: ChannelStats = stats.channels[0];
  assertEquals(redStats.min, 0);
  assertEquals(redStats.max, 255);
  assertEquals(redStats.mean, 127.5);
  assertEquals(redStats.stdev, 127.5);
  assertEquals(stats.isOpaque, true);

  // Invalid JPEG quality
  assertThrows(() => image(png).jpeg({ quality: 0 }), RangeError, "between 1 and 100");
  assertThrows(() => image(png).jpeg({ quality: 101 }), RangeError, "between 1 and 100");
  assertThrows(
    () => image(png).toFormat("jpeg", { quality: NaN }),
    RangeError,
    "between 1 and 100",
  );

  // Type-level sanity check so ImageFormat & ResizeOptions are referenced cleanly
  const _formatCheck: ImageFormat = postMeta.format;
  const _resizeOptsCheck: ResizeOptions = { width: 4, height: 2, fit: "fill" };
  assertEquals(_formatCheck, "jpeg");
  assertEquals(_resizeOptsCheck.width, 4);
});
