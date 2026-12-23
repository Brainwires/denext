// Text and JSON formatters for `denext verify` and `denext_verify`.

import type { CheckId, VerifyFinding } from "./checks.ts";

/** One cell of the verification matrix (URL × color scheme × viewport width × text scale). */
export interface VerifyVariant {
  readonly url: string;
  readonly colorScheme: "light" | "dark";
  readonly width: number;
  readonly height: number;
  readonly textScale: number;
}

/** Audit result for a single matrix variant. */
export interface VerifyVariantResult {
  readonly variant: VerifyVariant;
  readonly findings: readonly VerifyFinding[];
  readonly passed: boolean;
}

/** Aggregate verification report across all tested variants. */
export interface VerifyReport {
  readonly passed: boolean;
  readonly variantCount: number;
  readonly totalFindings: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly countsByCheck: Readonly<Partial<Record<CheckId, number>>>;
  readonly variants: readonly VerifyVariantResult[];
}

/** Build a {@linkcode VerifyReport} from individual variant results. */
export function buildVerifyReport(variants: readonly VerifyVariantResult[]): VerifyReport {
  let totalFindings = 0;
  let errorCount = 0;
  let warningCount = 0;
  const countsByCheck: Partial<Record<CheckId, number>> = {};

  for (const v of variants) {
    for (const f of v.findings) {
      totalFindings++;
      if (f.severity === "error") errorCount++;
      else warningCount++;
      countsByCheck[f.check] = (countsByCheck[f.check] ?? 0) + 1;
    }
  }

  return {
    passed: errorCount === 0,
    variantCount: variants.length,
    totalFindings,
    errorCount,
    warningCount,
    countsByCheck,
    variants,
  };
}

/** Render a concise, agent-friendly plain-text verification report. */
export function formatVerifyText(report: VerifyReport): string {
  const status = report.passed ? "PASS" : "FAIL";
  const lines: string[] = [
    `denext verify: ${status} — ${report.variantCount} variant(s), ` +
    `${report.errorCount} error(s), ${report.warningCount} warning(s)`,
  ];

  const checkEntries = Object.entries(report.countsByCheck).sort((a, b) => b[1] - a[1]);
  if (checkEntries.length > 0) {
    lines.push(
      `Summary: ${checkEntries.map(([check, count]) => `${check}=${count}`).join(", ")}`,
    );
  }

  for (const { variant, findings } of report.variants) {
    const label = `${variant.url} [${variant.colorScheme} ${variant.width}x${variant.height} ` +
      `scale=${variant.textScale}x]`;
    if (findings.length === 0) {
      lines.push(`  ✓ ${label}`);
      continue;
    }
    lines.push(`  ✗ ${label} (${findings.length} finding(s))`);
    for (const f of findings) {
      const icon = f.severity === "error" ? "✖" : "⚠";
      lines.push(`      ${icon} [${f.check}] ${f.selector}: ${f.message}`);
    }
  }

  return lines.join("\n");
}

/** Render a structured JSON report for `--json` CLI output and programmatic consumers. */
export function formatVerifyJson(report: VerifyReport): string {
  return JSON.stringify(report, null, 2);
}
