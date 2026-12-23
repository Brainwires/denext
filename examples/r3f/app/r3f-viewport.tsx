"use client";

// Loaded dynamically with `ssr: false` from `app/r3f-studio.tsx` so WebGL only boots in the
// browser. `useContextBridge()` from `its-fine` walks denext's `FiberView` (`_reactInternals`)
// above `<Canvas>` and re-provides every denext provider inside R3F's `react-reconciler` root.
import { Canvas } from "@react-three/fiber";
import { useContextBridge } from "its-fine";
import { Scene } from "./scene.tsx";

export default function R3fViewport() {
  const ContextBridge = useContextBridge();

  return (
    <div className="viewport">
      <Canvas
        shadows
        dpr={[1, 2]}
        camera={{ position: [0, 2.3, 6.2], fov: 46, near: 0.1, far: 50 }}
      >
        <ContextBridge>
          <Scene />
        </ContextBridge>
      </Canvas>
    </div>
  );
}
