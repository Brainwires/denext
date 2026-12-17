"use client";

import { useState } from "@denext/denext";
import { SkiaProvider } from "@denext/skia/client";
import { BarChart } from "@denext/skia/charts";
import { SkiaKnob } from "@denext/skia/widgets";

export function SkiaDemo() {
  const [scale, setScale] = useState(80);
  const data = [
    { label: "Q1", value: Math.round(scale * 0.65) },
    { label: "Q2", value: Math.round(scale * 0.85) },
    { label: "Q3", value: scale },
    { label: "Q4", value: Math.round(scale * 0.92) },
  ];

  return (
    <SkiaProvider>
      <div style={{ display: "flex", gap: "2rem", alignItems: "center", flexWrap: "wrap" }}>
        <BarChart data={data} width={480} height={260} aria-label="Quarterly throughput" />
        <SkiaKnob value={scale} min={10} max={100} onChange={setScale} label="Scale" />
      </div>
    </SkiaProvider>
  );
}
