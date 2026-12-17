import { skiaImageResponse } from "@denext/skia/server";

export async function GET(): Promise<Response> {
  return await skiaImageResponse({
    width: 600,
    height: 315,
    format: "png",
    cacheControl: "public, max-age=300",
    onDraw(canvas, ck) {
      const c = canvas as {
        clear: (color: unknown) => void;
        drawCircle: (cx: number, cy: number, r: number, paint: unknown) => void;
      };
      const Color4f = ck.Color4f as (r: number, g: number, b: number, a: number) => unknown;
      const Paint = ck.Paint as new () => {
        setColor: (c: unknown) => void;
        setAntiAlias: (aa: boolean) => void;
        delete: () => void;
      };
      c.clear(Color4f(0.05, 0.08, 0.14, 1));
      const paint = new Paint();
      try {
        paint.setAntiAlias(true);
        paint.setColor(Color4f(0.22, 0.74, 0.97, 1));
        c.drawCircle(300, 157, 72, paint);
      } finally {
        paint.delete();
      }
    },
  });
}
