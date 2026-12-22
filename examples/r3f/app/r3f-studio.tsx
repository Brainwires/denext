"use client";

import { dynamic } from "denext";
import { FiberProvider } from "its-fine";
import { Hud } from "./hud.tsx";
import { SceneThemeProvider, SelectionProvider } from "./scene-context.tsx";

const R3fViewport = dynamic(() => import("./r3f-viewport.tsx"), {
  ssr: false,
  loading: () => <div className="viewport-loading">Initializing WebGL scene…</div>,
});

export function R3fStudio() {
  return (
    <SceneThemeProvider>
      <SelectionProvider>
        <FiberProvider>
          <main className="studio">
            <R3fViewport />
            <Hud />
          </main>
        </FiberProvider>
      </SelectionProvider>
    </SceneThemeProvider>
  );
}
