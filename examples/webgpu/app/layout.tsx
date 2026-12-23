import type { LayoutProps } from "denext/server";

export const metadata = {
  title: "denext WebGPU — Compute + Render",
  description:
    "One shared WebGPU compute and render pipeline running in the browser, Deno Desktop, and headless on the server.",
  head: `<link rel="stylesheet" href="/styles.css">`,
};

export default function RootLayout({ children }: LayoutProps) {
  return (
    <div class="shell">
      <header class="topbar">
        <span class="brand">denext / webgpu</span>
        <span class="tag">Browser · Deno Desktop · Headless Server</span>
      </header>
      <main class="main">{children}</main>
    </div>
  );
}
