// Authored in Markdown — see ./content.md. The page is a thin wrapper that
// renders the Markdown file through the docs shell at build/export time. It is one of the
// kernel-sandbox section's pages, so the sidebar highlights "Kernel sandbox" and nests the
// section's pages under it.
import { MarkdownDoc } from "../../../components/markdown.tsx";
import { kernelSandboxNav } from "../../../lib/kernel-sandbox.ts";

export const metadata = {
  title: "Migrating to the kernel sandbox",
  description:
    "Step-by-step guide to preparing an app, CI workflow, compiled binary or desktop app for opt-in kernel sandbox enforcement in denext 5.0 and automatic enforcement once auto exits preview in 5.x.",
};

export default async function KernelSandboxMigrating() {
  return await MarkdownDoc({
    url: new URL("./content.md", import.meta.url),
    active: "kernel-sandbox",
    navChildren: kernelSandboxNav("migrating"),
  });
}
