"use client";

import { useEffect, useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import {
  SCENE_OBJECTS,
  type SceneObjectId,
  useSceneTheme,
  useSelection,
} from "./scene-context.tsx";

const BELT_COUNT = 72;

/** Lights driven live by the bridged `SceneThemeContext`. */
function SceneLighting() {
  const { preset, paused, speed } = useSceneTheme();
  const orbitLightRef = useRef<THREE.PointLight | null>(null);
  const clockRef = useRef(0);

  useFrame((_state, delta) => {
    if (!paused) clockRef.current += delta * speed;
    if (orbitLightRef.current) {
      const t = clockRef.current * 0.7;
      orbitLightRef.current.position.set(
        Math.cos(t) * 4.5,
        1.8 + Math.sin(t * 1.4) * 0.8,
        Math.sin(t) * 4.5,
      );
    }
  });

  return (
    <>
      <color attach="background" args={[preset.background]} />
      <fog attach="fog" args={[preset.fog, 8, 20]} />
      <ambientLight intensity={0.4} />
      <hemisphereLight args={[preset.keyLight, preset.background, 0.75]} />
      <directionalLight
        position={[4.5, 6.5, 4.0]}
        intensity={1.7}
        color={preset.keyLight}
        castShadow
      />
      <pointLight
        ref={orbitLightRef}
        position={[4.5, 1.8, 0]}
        intensity={18}
        distance={14}
        decay={2}
        color={preset.fillLight}
      />
      <pointLight
        position={[-4.2, -2.0, -3.5]}
        intensity={10}
        distance={12}
        color={preset.rimLight}
      />
    </>
  );
}

/** Central procedural torus-knot reacting to both bridged providers. */
function CentralTorusKnot() {
  const { preset, wireframe, speed, paused } = useSceneTheme();
  const { selectedId, hoveredId, selectObject, setHoveredId } = useSelection();
  const meshRef = useRef<THREE.Mesh | null>(null);
  const isSelected = selectedId === "knot";
  const isHovered = hoveredId === "knot";

  useFrame((_state, delta) => {
    if (!meshRef.current || paused) return;
    meshRef.current.rotation.x += delta * 0.32 * speed;
    meshRef.current.rotation.y += delta * 0.48 * speed;
  });

  return (
    <mesh
      ref={meshRef}
      castShadow
      receiveShadow
      scale={isSelected ? 1.08 : isHovered ? 1.04 : 1.0}
      onClick={(e) => {
        e.stopPropagation();
        selectObject("knot", "3d-canvas");
      }}
      onPointerOver={(e) => {
        e.stopPropagation();
        setHoveredId("knot");
      }}
      onPointerOut={() => setHoveredId(null)}
    >
      <torusKnotGeometry args={[1.15, 0.34, 180, 32]} />
      <meshStandardMaterial
        color={preset.primary}
        emissive={preset.rimLight}
        emissiveIntensity={isSelected ? 0.55 : isHovered ? 0.3 : 0.12}
        metalness={0.55}
        roughness={0.22}
        wireframe={wireframe}
      />
    </mesh>
  );
}

interface SatelliteSpec {
  id: SceneObjectId;
  radius: number;
  tilt: number;
  phase: number;
  orbitRate: number;
  shape: "octa" | "icosa" | "dodeca";
}

const SATELLITES: readonly SatelliteSpec[] = [
  { id: "crystal-a", radius: 2.55, tilt: 0.35, phase: 0, orbitRate: 0.65, shape: "octa" },
  { id: "crystal-b", radius: 2.95, tilt: -0.45, phase: 2.1, orbitRate: -0.5, shape: "icosa" },
  { id: "crystal-c", radius: 2.35, tilt: 0.72, phase: 4.2, orbitRate: 0.8, shape: "dodeca" },
];

/** Orbiting crystal satellites clickable in 3D to update the bridged `SelectionContext`. */
function OrbitingSatellites() {
  const { preset, wireframe, speed, paused } = useSceneTheme();
  const { selectedId, hoveredId, selectObject, setHoveredId } = useSelection();
  const refs = useRef<Array<THREE.Mesh | null>>([]);
  const elapsedRef = useRef(0);

  useFrame((_state, delta) => {
    if (!paused) elapsedRef.current += delta * speed;
    const t = elapsedRef.current;
    SATELLITES.forEach((sat, index) => {
      const mesh = refs.current[index];
      if (!mesh) return;
      const angle = sat.phase + t * sat.orbitRate;
      mesh.position.set(
        Math.cos(angle) * sat.radius,
        Math.sin(angle * 1.2) * Math.sin(sat.tilt) * sat.radius * 0.65,
        Math.sin(angle) * sat.radius,
      );
      mesh.rotation.x = t * 0.9 + index;
      mesh.rotation.y = t * 1.1;
    });
  });

  return (
    <group>
      {SATELLITES.map((sat, index) => {
        const isSelected = selectedId === sat.id;
        const isHovered = hoveredId === sat.id;
        return (
          <mesh
            key={sat.id}
            ref={(el) => {
              refs.current[index] = el;
            }}
            castShadow
            scale={isSelected ? 1.28 : isHovered ? 1.12 : 1.0}
            onClick={(e) => {
              e.stopPropagation();
              selectObject(sat.id, "3d-canvas");
            }}
            onPointerOver={(e) => {
              e.stopPropagation();
              setHoveredId(sat.id);
            }}
            onPointerOut={() => setHoveredId(null)}
          >
            {sat.shape === "octa" && <octahedronGeometry args={[0.42, 0]} />}
            {sat.shape === "icosa" && <icosahedronGeometry args={[0.38, 0]} />}
            {sat.shape === "dodeca" && <dodecahedronGeometry args={[0.36, 0]} />}
            <meshStandardMaterial
              color={index === 2 ? preset.accent : preset.secondary}
              emissive={preset.fillLight}
              emissiveIntensity={isSelected ? 0.65 : isHovered ? 0.35 : 0.14}
              metalness={0.4}
              roughness={0.28}
              wireframe={wireframe}
            />
          </mesh>
        );
      })}
    </group>
  );
}

/** Procedural 72-cube instanced orbital belt updated every frame in `useFrame`. */
function ProceduralOrbitalRing() {
  const { preset, wireframe, speed, paused } = useSceneTheme();
  const { selectedId, selectObject, setHoveredId } = useSelection();
  const instancedRef = useRef<THREE.InstancedMesh | null>(null);
  const dummy = useMemo(() => new THREE.Object3D(), []);
  const elapsedRef = useRef(0);
  const isSelected = selectedId === "ring";

  const seeds = useMemo(
    () =>
      Array.from({ length: BELT_COUNT }, (_, i) => ({
        angle: (i / BELT_COUNT) * Math.PI * 2,
        radius: 3.45 + Math.sin(i * 1.9) * 0.35,
        yOffset: Math.cos(i * 2.7) * 0.22,
        scale: 0.08 + ((i * 7) % 5) * 0.02,
      })),
    [],
  );

  useEffect(() => {
    const mesh = instancedRef.current;
    if (!mesh) return;
    seeds.forEach((s, i) => {
      dummy.position.set(Math.cos(s.angle) * s.radius, s.yOffset, Math.sin(s.angle) * s.radius);
      dummy.scale.setScalar(s.scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  }, [dummy, seeds]);

  useFrame((_state, delta) => {
    const mesh = instancedRef.current;
    if (!mesh) return;
    if (!paused) elapsedRef.current += delta * speed;
    const t = elapsedRef.current * 0.28;
    seeds.forEach((s, i) => {
      const a = s.angle + t;
      dummy.position.set(
        Math.cos(a) * s.radius,
        s.yOffset + Math.sin(a * 3 + t * 2) * 0.08,
        Math.sin(a) * s.radius,
      );
      dummy.rotation.set(t + i * 0.1, a, i * 0.2);
      dummy.scale.setScalar(isSelected ? s.scale * 1.35 : s.scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  });

  return (
    <instancedMesh
      ref={instancedRef}
      args={[undefined, undefined, BELT_COUNT]}
      rotation={[0.24, 0, -0.18]}
      onClick={(e) => {
        e.stopPropagation();
        selectObject("ring", "3d-canvas");
      }}
      onPointerOver={(e) => {
        e.stopPropagation();
        setHoveredId("ring");
      }}
      onPointerOut={() => setHoveredId(null)}
    >
      <boxGeometry args={[1, 1, 1]} />
      <meshStandardMaterial
        color={preset.accent}
        emissive={preset.accent}
        emissiveIntensity={isSelected ? 0.6 : 0.18}
        metalness={0.3}
        roughness={0.35}
        wireframe={wireframe}
      />
    </instancedMesh>
  );
}

/**
 * In-canvas floating badge rendered by R3F's reconciler tree reading the EXACT same
 * bridged `SceneThemeContext` and `SelectionContext` as the DOM HUD outside `<Canvas>`.
 */
function CanvasContextBadge() {
  const { preset, wireframe } = useSceneTheme();
  const { selectedId } = useSelection();
  const selected = SCENE_OBJECTS.find((obj) => obj.id === selectedId);

  return (
    <Html position={[0, 2.35, 0]} center distanceFactor={8}>
      <div className="canvas-badge">
        <strong>Inside &lt;Canvas&gt;</strong> · {preset.label} · {selected?.name ?? selectedId}
        {wireframe ? " · wireframe" : ""}
      </div>
    </Html>
  );
}

/** Complete procedural 3D scene mounted inside `<Canvas>`. */
export function Scene() {
  return (
    <>
      <SceneLighting />
      <CentralTorusKnot />
      <OrbitingSatellites />
      <ProceduralOrbitalRing />
      <CanvasContextBadge />
      <OrbitControls
        makeDefault
        enableDamping
        dampingFactor={0.08}
        minDistance={3.2}
        maxDistance={14}
      />
    </>
  );
}
