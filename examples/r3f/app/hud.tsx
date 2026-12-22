"use client";

import {
  type PresetId,
  SCENE_OBJECTS,
  SCENE_PRESETS,
  useSceneTheme,
  useSelection,
} from "./scene-context.tsx";

const PRESET_LIST = Object.values(SCENE_PRESETS);

/**
 * DOM HUD rendered outside `<Canvas>` reading the exact same denext providers that `its-fine`
 * bridges into the 3D scene. Changes here re-light/re-shade the WebGL scene, and clicking any 3D
 * mesh inside `<Canvas>` updates the selection panel here in real time.
 */
export function Hud() {
  const {
    presetId,
    preset,
    wireframe,
    speed,
    paused,
    setPresetId,
    toggleWireframe,
    setSpeed,
    togglePaused,
  } = useSceneTheme();
  const { selectedId, hoveredId, lastSource, selectObject } = useSelection();
  const selected = SCENE_OBJECTS.find((obj) => obj.id === selectedId) ?? SCENE_OBJECTS[0];

  return (
    <>
      <header className="hud-header">
        <div>
          <h1>denext + react-three-fiber</h1>
          <p>
            Denext providers bridged into <code>&lt;Canvas&gt;</code> through <code>its-fine</code>
          </p>
        </div>
        <div className="bridge-pill">
          <span className="dot" style={{ background: preset.primary }} />
          Active preset: <strong>{preset.label}</strong>
        </div>
      </header>

      <aside className="hud-panel">
        <section className="hud-section">
          <h2>Lighting &amp; Palette (Bridged Context)</h2>
          <div className="preset-grid">
            {PRESET_LIST.map((item) => (
              <button
                key={item.id}
                type="button"
                className={presetId === item.id ? "chip active" : "chip"}
                onClick={() => setPresetId(item.id as PresetId)}
              >
                <span className="swatch" style={{ background: item.primary }} />
                {item.label}
              </button>
            ))}
          </div>
        </section>

        <section className="hud-section">
          <h2>Scene Controls</h2>
          <div className="button-row">
            <button type="button" className="btn" onClick={togglePaused}>
              {paused ? "Resume Motion" : "Pause Motion"}
            </button>
            <button
              type="button"
              className={wireframe ? "btn active" : "btn"}
              onClick={toggleWireframe}
            >
              {wireframe ? "Wireframe: ON" : "Wireframe: OFF"}
            </button>
          </div>
          <label className="slider-label">
            <span>Orbit speed: {speed.toFixed(1)}×</span>
            <input
              type="range"
              min="0.2"
              max="3.0"
              step="0.1"
              value={String(speed)}
              onInput={(e) => setSpeed(Number((e.target as HTMLInputElement).value))}
            />
          </label>
        </section>

        <section className="hud-section">
          <h2>Bidirectional Selection</h2>
          <p className="muted">
            Click any 3D mesh in the scene or pick one below. Last change came from{" "}
            <code>{lastSource}</code>.
          </p>
          <div className="object-list">
            {SCENE_OBJECTS.map((obj) => (
              <button
                key={obj.id}
                type="button"
                className={selectedId === obj.id ? "object-item active" : "object-item"}
                onClick={() => selectObject(obj.id, "dom-hud")}
              >
                <span>{obj.name}</span>
                <span className="geom">{obj.geometry}</span>
              </button>
            ))}
          </div>
          <div className="inspector-meta">
            Selected: <strong>{selected.name}</strong>
            {hoveredId ? ` · Hovering: ${hoveredId}` : ""}
          </div>
        </section>
      </aside>

      <footer className="hud-footer">
        Drag to orbit · Scroll to zoom · Click meshes to test 3D → HUD context bridging
      </footer>
    </>
  );
}
