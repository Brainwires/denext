// Authored in Markdown — see ./content.md. The page is a thin wrapper that
// renders the Markdown file through the docs shell at build/export time.
import { MarkdownDoc } from "../../../components/markdown.tsx";

export const metadata = {
  title: "One-commit runtime re-pin runbook",
  description:
    "Operator runbook for moving denext's bundled Deno toolchain and Deno Desktop runtime pins to a new release in one atomic, revertible commit.",
};

export default async function RuntimeRepin() {
  return await MarkdownDoc({ url: new URL("./content.md", import.meta.url) });
}
