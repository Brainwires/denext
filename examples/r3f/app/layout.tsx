import type { LayoutProps } from "denext/server";

export const metadata = {
  title: "denext + react-three-fiber",
  description:
    "Declarative 3D scene with react-three-fiber, OrbitControls, and denext providers bridged into <Canvas> through its-fine.",
  head: `<link rel="stylesheet" href="/styles.css">`,
};

export default function RootLayout({ children }: LayoutProps) {
  return <div className="r3f-root">{children}</div>;
}
