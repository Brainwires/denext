// Authored in Markdown — see ./content.md. The page is a thin wrapper that
// renders the Markdown file through the docs shell at build/export time.
import { MarkdownDoc } from "../../../components/markdown.tsx";

export const metadata = {
  title: "Skia graphics & charts",
  description:
    "First-class GPU-accelerated Skia graphics, charts, widgets, and server-side PNG rendering in Denext via @denext/skia and @brainwires/react-skia-pack.",
};

export default async function Skia() {
  return await MarkdownDoc({ url: new URL("./content.md", import.meta.url) });
}
