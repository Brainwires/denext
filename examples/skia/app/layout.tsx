import type { VNodeChildren } from "@denext/denext";

export const metadata = {
  title: "denext + Skia",
  description: "GPU-accelerated Skia charts, widgets, and server-side PNG rendering.",
};

export default function RootLayout({ children }: { children: VNodeChildren }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: "2rem" }}>
        {children}
      </body>
    </html>
  );
}
