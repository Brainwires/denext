"use client";

// Contexts that cross into a `react-reconciler` renderer (`@react-three/fiber`'s `<Canvas>`)
// are created with `createContext` from `"react"` (aliased in `deno.json` to denext's
// `src/compat/react.ts`). That gives each context a React-shaped twin that `its-fine`'s
// `useContextBridge()` discovers on denext's `FiberView` and re-provides inside `<Canvas>`.
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";

export type PresetId = "studio" | "sunset" | "cyber" | "arctic";

export interface ScenePreset {
  readonly id: PresetId;
  readonly label: string;
  readonly background: string;
  readonly fog: string;
  readonly keyLight: string;
  readonly fillLight: string;
  readonly rimLight: string;
  readonly primary: string;
  readonly secondary: string;
  readonly accent: string;
}

export const SCENE_PRESETS: Readonly<Record<PresetId, ScenePreset>> = {
  studio: {
    id: "studio",
    label: "Studio Cobalt",
    background: "#090d1b",
    fog: "#090d1b",
    keyLight: "#e0f2fe",
    fillLight: "#38bdf8",
    rimLight: "#818cf8",
    primary: "#38bdf8",
    secondary: "#a78bfa",
    accent: "#34d399",
  },
  sunset: {
    id: "sunset",
    label: "Solar Flare",
    background: "#160a14",
    fog: "#160a14",
    keyLight: "#ffedd5",
    fillLight: "#fb7185",
    rimLight: "#fbbf24",
    primary: "#fb7185",
    secondary: "#f97316",
    accent: "#fde047",
  },
  cyber: {
    id: "cyber",
    label: "Neon Grid",
    background: "#070414",
    fog: "#070414",
    keyLight: "#f0abfc",
    fillLight: "#22d3ee",
    rimLight: "#c084fc",
    primary: "#e879f9",
    secondary: "#22d3ee",
    accent: "#a3e635",
  },
  arctic: {
    id: "arctic",
    label: "Arctic Glass",
    background: "#0a1520",
    fog: "#0a1520",
    keyLight: "#f8fafc",
    fillLight: "#7dd3fc",
    rimLight: "#5eead4",
    primary: "#93c5fd",
    secondary: "#5eead4",
    accent: "#f8fafc",
  },
};

export type SceneObjectId = "knot" | "crystal-a" | "crystal-b" | "crystal-c" | "ring";

export interface SceneObjectMeta {
  readonly id: SceneObjectId;
  readonly name: string;
  readonly geometry: string;
}

export const SCENE_OBJECTS: readonly SceneObjectMeta[] = [
  { id: "knot", name: "Harmonic Knot", geometry: "TorusKnotGeometry(1.15, 0.34)" },
  { id: "crystal-a", name: "Alpha Crystal", geometry: "OctahedronGeometry(0.42)" },
  { id: "crystal-b", name: "Beta Crystal", geometry: "IcosahedronGeometry(0.38)" },
  { id: "crystal-c", name: "Gamma Crystal", geometry: "DodecahedronGeometry(0.36)" },
  { id: "ring", name: "Orbital Belt", geometry: "InstancedMesh (72 cubes)" },
];

export interface SceneThemeContextValue {
  presetId: PresetId;
  preset: ScenePreset;
  wireframe: boolean;
  speed: number;
  paused: boolean;
  setPresetId: (id: PresetId) => void;
  toggleWireframe: () => void;
  setSpeed: (speed: number) => void;
  togglePaused: () => void;
}

const SceneThemeContext = createContext<SceneThemeContextValue | null>(null);

export function SceneThemeProvider({ children }: { children: ReactNode }) {
  const [presetId, setPresetId] = useState<PresetId>("studio");
  const [wireframe, setWireframe] = useState(false);
  const [speed, setSpeed] = useState(1.0);
  const [paused, setPaused] = useState(false);

  const toggleWireframe = useCallback(() => setWireframe((w) => !w), []);
  const togglePaused = useCallback(() => setPaused((p) => !p), []);

  const value = useMemo<SceneThemeContextValue>(
    () => ({
      presetId,
      preset: SCENE_PRESETS[presetId],
      wireframe,
      speed,
      paused,
      setPresetId,
      toggleWireframe,
      setSpeed,
      togglePaused,
    }),
    [presetId, wireframe, speed, paused, toggleWireframe, togglePaused],
  );

  return <SceneThemeContext.Provider value={value}>{children}</SceneThemeContext.Provider>;
}

export function useSceneTheme(): SceneThemeContextValue {
  const ctx = useContext(SceneThemeContext);
  if (!ctx) {
    throw new Error("useSceneTheme must be used inside <SceneThemeProvider>");
  }
  return ctx;
}

export type SelectionSource = "3d-canvas" | "dom-hud";

export interface SelectionContextValue {
  selectedId: SceneObjectId;
  hoveredId: SceneObjectId | null;
  lastSource: SelectionSource;
  selectObject: (id: SceneObjectId, source: SelectionSource) => void;
  setHoveredId: (id: SceneObjectId | null) => void;
}

const SelectionContext = createContext<SelectionContextValue | null>(null);

export function SelectionProvider({ children }: { children: ReactNode }) {
  const [selectedId, setSelectedId] = useState<SceneObjectId>("knot");
  const [hoveredId, setHoveredId] = useState<SceneObjectId | null>(null);
  const [lastSource, setLastSource] = useState<SelectionSource>("dom-hud");

  const selectObject = useCallback((id: SceneObjectId, source: SelectionSource) => {
    setSelectedId(id);
    setLastSource(source);
  }, []);

  const value = useMemo<SelectionContextValue>(
    () => ({
      selectedId,
      hoveredId,
      lastSource,
      selectObject,
      setHoveredId,
    }),
    [selectedId, hoveredId, lastSource, selectObject],
  );

  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

export function useSelection(): SelectionContextValue {
  const ctx = useContext(SelectionContext);
  if (!ctx) {
    throw new Error("useSelection must be used inside <SelectionProvider>");
  }
  return ctx;
}
