import { SkiaDemo } from "./skia-demo.tsx";

export default function HomePage() {
  return (
    <main>
      <h1>denext + Skia</h1>
      <p>
        Client charts &amp; widgets rendered on Skia CanvasKit WASM, plus a server-rendered PNG at
        {" "}
        <a href="/api/card">/api/card</a>.
      </p>
      <SkiaDemo />
    </main>
  );
}
