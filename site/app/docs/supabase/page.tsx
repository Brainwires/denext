// Authored in Markdown — see ./content.md. The page is a thin wrapper that
// renders the Markdown file through the docs shell at build/export time.
import { MarkdownDoc } from "../../../components/markdown.tsx";

export const metadata = {
  title: "Supabase",
  description:
    "@denext/supabase: first-class Supabase client & @supabase/ssr-compatible cookie authentication powered by Brainwires rust-supabase-client v0.8.0 WASM.",
};

export default async function Supabase() {
  return await MarkdownDoc({ url: new URL("./content.md", import.meta.url) });
}
