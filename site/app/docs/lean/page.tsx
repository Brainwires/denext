// Authored in Markdown — see ./content.md. The page is a thin wrapper that
// renders the Markdown file through the docs shell at build/export time.
import { MarkdownDoc } from "../../../components/markdown.tsx";

export const metadata = {
  title: "Lean 4 verification",
  description:
    "Opt-in formal verification for critical Denext kernels with @denext/lean: zero-sorry & axiom auditing, worker/FFI typed bindings, and differential oracle testing.",
};

export default async function Lean() {
  return await MarkdownDoc({ url: new URL("./content.md", import.meta.url) });
}
