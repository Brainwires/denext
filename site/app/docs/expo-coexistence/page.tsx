// Authored in Markdown — see ./content.md. The page is a thin wrapper that
// renders the Markdown file through the docs shell at build/export time.
import { MarkdownDoc } from "../../../components/markdown.tsx";

export const metadata = {
  title: "Expo coexistence",
  description:
    "Keep Expo's native ios/ and android/ projects (Expo Prebuild and EAS) untouched while using denext for web, desktop, or your typed API backend.",
};

export default async function ExpoCoexistence() {
  return await MarkdownDoc({ url: new URL("./content.md", import.meta.url) });
}
