// React Native Skia (`@shopify/react-native-skia`) running on denext in React Native mode.
// Note on imports: hooks come from `"react"` (aliased in `deno.json` to denext's
// `src/compat/react.ts`), which carries React's shared internals so components rendered inside
// Skia's `<Canvas>` reconciler (`OrbitalBeacon` below) run their hooks on Skia's fiber tree.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type GestureResponderEvent,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  Canvas,
  Circle,
  Group,
  LinearGradient,
  Path,
  RoundedRect,
  SweepGradient,
  useCanvasRef,
  vec,
} from "@shopify/react-native-skia";
import { runtimePlatform } from "denext/mobile";
import {
  BRUSH_WIDTHS,
  buildWaveRibbonPath,
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  orbitPoint,
  PALETTE,
  type Point,
  pointsToSvgPath,
  type Stroke,
} from "./sketch.ts";

/**
 * Stateful component rendered *inside* Skia's `<Canvas>` reconciler tree.
 * Proves that `useState` / `useEffect` and JSX fragments (`<>…</>`) inside `<Canvas>`
 * dispatch through denext's `react` shared internals to Skia's `react-reconciler` root.
 */
function OrbitalBeacon({ phase, accent }: { phase: number; accent: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);

  if (!ready) return null;
  const p1 = orbitPoint(CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2, 175, 95, phase);
  const p2 = orbitPoint(CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2, 120, 120, -phase * 1.4);

  return (
    <>
      <Circle cx={p1.x} cy={p1.y} r={14} color={accent} opacity={0.9} />
      <Circle cx={p1.x} cy={p1.y} r={26} color={accent} opacity={0.22} />
      <Circle cx={p2.x} cy={p2.y} r={9} color="#f8fafc" opacity={0.85} />
    </>
  );
}

function clampPoint(x: number, y: number): Point {
  return {
    x: Math.max(0, Math.min(CANVAS_WIDTH, x)),
    y: Math.max(0, Math.min(CANVAS_HEIGHT, y)),
  };
}

export function App() {
  const canvasRef = useCanvasRef();
  const nextStrokeId = useRef(1);
  const [phase, setPhase] = useState(0);
  const [animating, setAnimating] = useState(true);
  const [color, setColor] = useState<string>(PALETTE[0].hex);
  const [brushWidth, setBrushWidth] = useState<number>(BRUSH_WIDTHS[1]);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<Stroke | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [snapshotInfo, setSnapshotInfo] = useState<string | null>(null);

  const runtime = runtimePlatform();

  useEffect(() => {
    if (!animating) return;
    let rafId = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05);
      last = now;
      setPhase((prev) => (prev + dt * 1.35) % (Math.PI * 2));
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [animating]);

  const pointFromEvent = (e: GestureResponderEvent): Point => {
    const { locationX, locationY } = e.nativeEvent;
    return clampPoint(locationX ?? 0, locationY ?? 0);
  };

  const handleGrant = (e: GestureResponderEvent) => {
    const pt = pointFromEvent(e);
    setCursor(pt);
    setActiveStroke({
      id: nextStrokeId.current++,
      color,
      width: brushWidth,
      points: [pt],
    });
  };

  const handleMove = (e: GestureResponderEvent) => {
    const pt = pointFromEvent(e);
    setCursor(pt);
    setActiveStroke((prev) => (prev ? { ...prev, points: [...prev.points, pt] } : prev));
  };

  const handleRelease = () => {
    setCursor(null);
    setActiveStroke((prev) => {
      if (prev && prev.points.length > 0) {
        setStrokes((all) => [...all, prev]);
      }
      return null;
    });
  };

  const handleSnapshot = useCallback(() => {
    const img = canvasRef.current?.makeImageSnapshot();
    if (!img) {
      setSnapshotInfo("Canvas snapshot unavailable.");
      return;
    }
    setSnapshotInfo(`Captured ${img.width()}×${img.height()} RGBA snapshot via Skia`);
  }, [canvasRef]);

  const waveBack = buildWaveRibbonPath(CANVAS_WIDTH, phase, 42, 200);
  const waveFront = buildWaveRibbonPath(CANVAS_WIDTH, phase * 1.4 + 1.2, 28, 208);
  const allStrokes = activeStroke ? [...strokes, activeStroke] : strokes;

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.title}>denext + React Native Skia</Text>
        <Text style={styles.subtitle}>
          Runtime: {runtime} · Platform.OS = {Platform.OS}{" "}
          · CanvasKit WASM (`?url`) under strict CSP
        </Text>
      </View>

      <View
        style={styles.canvasFrame}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderGrant={handleGrant}
        onResponderMove={handleMove}
        onResponderRelease={handleRelease}
        onResponderTerminate={handleRelease}
      >
        <Canvas ref={canvasRef} style={styles.canvas}>
          <Group>
            <RoundedRect x={0} y={0} width={CANVAS_WIDTH} height={CANVAS_HEIGHT} r={16}>
              <LinearGradient
                start={vec(0, 0)}
                end={vec(CANVAS_WIDTH, CANVAS_HEIGHT)}
                colors={["#090d1f", "#121a36", "#0b1126"]}
              />
            </RoundedRect>

            <Circle
              cx={CANVAS_WIDTH / 2}
              cy={CANVAS_HEIGHT / 2}
              r={130 + Math.sin(phase * 2) * 10}
              style="stroke"
              strokeWidth={2}
              opacity={0.35}
            >
              <SweepGradient
                c={vec(CANVAS_WIDTH / 2, CANVAS_HEIGHT / 2)}
                colors={["#38bdf8", "#a78bfa", "#fb7185", "#fbbf24", "#38bdf8"]}
              />
            </Circle>

            <Path
              path={waveBack}
              style="stroke"
              strokeWidth={3}
              strokeCap="round"
              color="#38bdf8"
              opacity={0.45}
            />
            <Path
              path={waveFront}
              style="stroke"
              strokeWidth={2.5}
              strokeCap="round"
              color="#a78bfa"
              opacity={0.65}
            />

            <OrbitalBeacon phase={phase} accent={color} />

            {allStrokes.map((stroke) => (
              <Path
                key={stroke.id}
                path={pointsToSvgPath(stroke.points)}
                style="stroke"
                strokeWidth={stroke.width}
                strokeCap="round"
                strokeJoin="round"
                color={stroke.color}
              />
            ))}

            {cursor && (
              <>
                <Circle
                  cx={cursor.x}
                  cy={cursor.y}
                  r={brushWidth + 14}
                  color={color}
                  opacity={0.2}
                />
                <Circle
                  cx={cursor.x}
                  cy={cursor.y}
                  r={brushWidth + 4}
                  style="stroke"
                  strokeWidth={2}
                  color={color}
                />
              </>
            )}
          </Group>
        </Canvas>
      </View>

      <View style={styles.toolbar}>
        <View style={styles.row}>
          {PALETTE.map((swatch) => (
            <Pressable
              key={swatch.hex}
              accessibilityLabel={`Color ${swatch.name}`}
              onPress={() => setColor(swatch.hex)}
              style={[
                styles.swatch,
                { backgroundColor: swatch.hex },
                color === swatch.hex && styles.swatchActive,
              ]}
            />
          ))}
        </View>

        <View style={styles.row}>
          {BRUSH_WIDTHS.map((w) => (
            <Pressable
              key={w}
              onPress={() => setBrushWidth(w)}
              style={[styles.pill, brushWidth === w && styles.pillActive]}
            >
              <Text style={styles.pillText}>{w}px</Text>
            </Pressable>
          ))}
        </View>

        <View style={styles.row}>
          <Pressable onPress={() => setAnimating((a) => !a)} style={styles.button}>
            <Text style={styles.buttonText}>{animating ? "Pause" : "Animate"}</Text>
          </Pressable>
          <Pressable
            onPress={() => setStrokes((prev) => prev.slice(0, -1))}
            style={styles.buttonSecondary}
          >
            <Text style={styles.buttonText}>Undo</Text>
          </Pressable>
          <Pressable onPress={() => setStrokes([])} style={styles.buttonSecondary}>
            <Text style={styles.buttonText}>Clear ({strokes.length})</Text>
          </Pressable>
          <Pressable onPress={handleSnapshot} style={styles.buttonSecondary}>
            <Text style={styles.buttonText}>Snapshot</Text>
          </Pressable>
        </View>
      </View>

      <Text style={styles.hint}>
        {snapshotInfo ??
          "Drag or touch directly on the Skia canvas to paint smooth quadratic paths over the animated scene."}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minHeight: "100vh" as unknown as number,
    backgroundColor: "#060913",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
    gap: 14,
  },
  header: {
    alignItems: "center",
    gap: 4,
  },
  title: {
    color: "#f1f5f9",
    fontSize: 24,
    fontWeight: "700",
  },
  subtitle: {
    color: "#94a3b8",
    fontSize: 13,
  },
  canvasFrame: {
    width: CANVAS_WIDTH,
    height: CANVAS_HEIGHT,
    borderRadius: 16,
    overflow: "hidden",
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  canvas: {
    width: CANVAS_WIDTH,
    height: CANVAS_HEIGHT,
  },
  toolbar: {
    width: CANVAS_WIDTH,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    padding: 12,
    borderRadius: 12,
    backgroundColor: "#0f172a",
    borderWidth: 1,
    borderColor: "#1e293b",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  swatch: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2,
    borderColor: "transparent",
  },
  swatchActive: {
    borderColor: "#ffffff",
  },
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: "#1e293b",
  },
  pillActive: {
    backgroundColor: "#2563eb",
  },
  pillText: {
    color: "#f8fafc",
    fontSize: 12,
    fontWeight: "600",
  },
  button: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: "#38bdf8",
  },
  buttonSecondary: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
    backgroundColor: "#1e293b",
  },
  buttonText: {
    color: "#f8fafc",
    fontSize: 13,
    fontWeight: "600",
  },
  hint: {
    color: "#94a3b8",
    fontSize: 12,
  },
});
