import { SupabaseDemo } from "./supabase-demo.tsx";

export default function HomePage() {
  const url = Deno.env.get("SUPABASE_URL") ?? "http://127.0.0.1:54321";
  const anonKey = Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY") ??
    "demo-anon-key";
  return (
    <main style={{ maxWidth: 680 }}>
      <h1>@denext/supabase (rust-supabase-client v0.8.0)</h1>
      <p>
        Zero-copy WASM serving,{" "}
        <code>@supabase/ssr</code>-compatible chunked cookies, and PKCE callback protection.
      </p>
      <SupabaseDemo url={url} anonKey={anonKey} />
    </main>
  );
}
