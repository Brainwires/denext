import type { VNodeChildren } from "denext";

export default function Layout({ children }: { children: VNodeChildren }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>@denext/supabase example</title>
      </head>
      <body
        style={{
          fontFamily: "system-ui, sans-serif",
          margin: "2rem",
          background: "#0b1220",
          color: "#e2e8f0",
        }}
      >
        {children}
      </body>
    </html>
  );
}
