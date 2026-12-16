"use client";
import { SupabaseProvider, useSupabase } from "@denext/supabase/client";

function formatStatus(
  loading: boolean,
  user: { id: string; email?: string | null } | null,
): string {
  if (loading) return "Loading rust-supabase-client v0.8.0 WASM…";
  if (!user) return "Ready (anonymous session)";
  return `Signed in as ${user.email ?? user.id}`;
}

function StatusCard() {
  const { user, loading, error } = useSupabase();
  if (error) return <p style={{ color: "#f87171" }}>WASM init error: {error.message}</p>;
  return <p>{formatStatus(loading, user)}</p>;
}

export function SupabaseDemo({ url, anonKey }: { url: string; anonKey: string }) {
  return (
    <SupabaseProvider url={url} anonKey={anonKey}>
      <StatusCard />
    </SupabaseProvider>
  );
}
