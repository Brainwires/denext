import { Callout, Code, DocsShell } from "../../../components/ui.tsx";
import scorecard from "./data.json" with { type: "json" };

interface ScorecardPackage {
  name: string;
  category: string;
  version: string;
  description: string;
  nativeAddon: boolean;
  status: string;
  durationMs: number;
  notes?: string;
  error?: string;
}

export const metadata = {
  title: "Node.js Compatibility Scorecard",
  description:
    `Live compatibility scorecard for denext ${scorecard.denextVersion}'s Node.js ${scorecard.targetNodeVersion} runtime across Linux, macOS, and Windows, Lean 4 formal/differential checks, and the Top-100 real-world npm ecosystem matrix.`,
};

function statusLabel(status: string): string {
  switch (status) {
    case "pass":
      return "Pass";
    case "fail":
      return "Fail";
    case "timeout":
      return "Timeout";
    case "skip":
      return "Skipped";
    default:
      return "Pending CI";
  }
}

export default function NodeScorecard() {
  const { officialNodeSuite, ecosystem } = scorecard;
  const executed = ecosystem.passedCount + ecosystem.failedCount;
  const testedPassRate = executed > 0
    ? ((ecosystem.passedCount / executed) * 100).toFixed(1)
    : "0.0";

  const packagesByCategory = new Map<string, ScorecardPackage[]>();
  for (const pkg of ecosystem.packages as ScorecardPackage[]) {
    const list = packagesByCategory.get(pkg.category) ?? [];
    list.push(pkg);
    packagesByCategory.set(pkg.category, list);
  }

  return (
    <DocsShell
      active="node-scorecard"
      title="Node.js Compatibility Scorecard"
      lead={`denext ${scorecard.denextVersion} ships on a pinned runtime carrying Node.js ${scorecard.targetNodeVersion} compatibility, 100% of the official Node.js test suite enabled and passing across Linux, macOS, and Windows, Lean 4 formal & differential verification, and a reproducible Top-100 npm ecosystem matrix.`}
    >
      <p>
        This page is backed directly by{" "}
        <code>site/app/docs/node-scorecard/data.json</code>, updated by{" "}
        <code>scripts/parity/node-ecosystem-matrix.ts</code> and the sharded CI workflow{" "}
        <code>.github/workflows/node-ecosystem-matrix.yml</code>.
      </p>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Metric</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <strong>denext release</strong>
              </td>
              <td>
                <code>{scorecard.denextVersion}</code>
              </td>
            </tr>
            <tr>
              <td>
                <strong>Runtime build</strong>
              </td>
              <td>
                <code>{scorecard.runtimeVersion}</code>
              </td>
            </tr>
            <tr>
              <td>
                <strong>Target Node.js parity</strong>
              </td>
              <td>
                <code>v{scorecard.targetNodeVersion}</code>
              </td>
            </tr>
            <tr>
              <td>
                <strong>Official Node.js test suite</strong>
              </td>
              <td>
                <strong>{officialNodeSuite.totalTestsEnabledPct}% enabled &amp; passing</strong>
                {" "}
                (Linux, macOS, Windows)
              </td>
            </tr>
            <tr>
              <td>
                <strong>Top-100 npm matrix snapshot</strong>
              </td>
              <td>
                <strong>
                  {ecosystem.passedCount}/{executed} tested passing ({testedPassRate}%)
                </strong>{" "}
                — {ecosystem.totalPackages} total catalogued
                {ecosystem.pendingCount > 0
                  ? ` (${ecosystem.pendingCount} pending full sharded CI run)`
                  : " (100% tested)"}
              </td>
            </tr>
            <tr>
              <td>
                <strong>Last matrix update</strong>
              </td>
              <td>
                <code>{scorecard.updatedAt}</code> on <code>{ecosystem.lastRunOs}</code>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2>Official Node.js {officialNodeSuite.nodeVersion} test suite</h2>
      <p>
        denext 5.0 runs exclusively on its pinned <a href="/docs/toolchain">Deno toolchain</a>{" "}
        (built from{" "}
        <code>Brainwires/deno</code>). Every platform build is gated against the official Node.js
        {" "}
        <code>v{officialNodeSuite.nodeVersion}</code> compatibility suite:
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Platform</th>
              <th>Status</th>
              <th class="align-right">Suite Pass Rate</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            {officialNodeSuite.platforms.map((p) => (
              <tr key={p.os}>
                <td>
                  <strong>{p.os}</strong>
                </td>
                <td>
                  <code>{p.status}</code>
                </td>
                <td class="align-right">
                  <strong>{p.suitePassRatePct}%</strong>
                </td>
                <td>{p.notes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Lean 4 formal &amp; differential verification</h2>
      <p>
        {officialNodeSuite.leanVerification.summary} See{" "}
        <a href="/docs/lean">Lean 4 verification</a> for setup and usage.
      </p>
      <ul>
        {officialNodeSuite.leanVerification.checks.map((check) => <li key={check}>{check}</li>)}
      </ul>

      <h2>Top-100 npm ecosystem breakdown by category</h2>
      <p>
        Each package in <code>scripts/parity/node-ecosystem-packages.json</code>{" "}
        is executed in an isolated temporary directory under denext&apos;s Deno runtime with a real
        functional smoke assertion (not just a syntax parse). Packages marked{" "}
        <code>Pending CI</code>{" "}
        are catalogued and executed in the sharded Linux/macOS/Windows CI matrix.
      </p>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th class="align-right">Total</th>
              <th class="align-right">Passed</th>
              <th class="align-right">Failed</th>
              <th class="align-right">Pending</th>
              <th class="align-right">Tested Pass %</th>
              <th class="align-right">Avg Time</th>
            </tr>
          </thead>
          <tbody>
            {ecosystem.categories.map((cat) => (
              <tr key={cat.id}>
                <td>
                  <a href={`#cat-${cat.id}`}>{cat.label}</a>
                </td>
                <td class="align-right">{cat.total}</td>
                <td class="align-right">{cat.passed}</td>
                <td class="align-right">{cat.failed + cat.timeout}</td>
                <td class="align-right">{cat.pending}</td>
                <td class="align-right">
                  {cat.passed + cat.failed + cat.timeout > 0 ? `${cat.passRate}%` : "—"}
                </td>
                <td class="align-right">
                  {cat.avgDurationMs > 0 ? `${cat.avgDurationMs} ms` : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Callout kind="note">
        <p>
          Deno&apos;s supply-chain sandbox blocks npm lifecycle scripts by default. Packages that
          fetch or compile native bindings during install (such as <code>canvas</code> via{" "}
          <code>prebuild-install</code>) explicitly opt in via{" "}
          <code>--allow-scripts=&lt;pkg&gt;</code>{" "}
          (declared per-package in the matrix catalog), or you can use denext&apos;s built-in
          zero-N-API equivalents (<code>@denext/skia</code>, <code>@denext/photon</code>,{" "}
          <code>@denext/lightningcss</code>, <code>denext/better-sqlite3</code>).
        </p>
      </Callout>

      <h2>Full Top-100 package matrix</h2>
      {ecosystem.categories.map((cat) => {
        const items = packagesByCategory.get(cat.id) ?? [];
        return (
          <section key={cat.id}>
            <h3 id={`cat-${cat.id}`}>
              {cat.label} ({items.length})
            </h3>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Package</th>
                    <th>Range</th>
                    <th>Status</th>
                    <th class="align-right">Time</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((pkg) => (
                    <tr key={pkg.name}>
                      <td>
                        <code>{pkg.name}</code>
                        {pkg.nativeAddon ? " (N-API)" : ""}
                      </td>
                      <td>
                        <code>{pkg.version}</code>
                      </td>
                      <td>
                        <strong>{statusLabel(pkg.status)}</strong>
                      </td>
                      <td class="align-right">
                        {pkg.durationMs > 0 ? `${pkg.durationMs} ms` : "—"}
                      </td>
                      <td>
                        {pkg.description}
                        {pkg.notes ? ` — ${pkg.notes}` : ""}
                        {pkg.error ? ` (${pkg.error})` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}

      <h2>Running &amp; updating the scorecard</h2>
      <Code lang="sh">
        {`# List all 100 categorized packages
deno run -A scripts/parity/node-ecosystem-matrix.ts --list

# Run a single category or specific packages
deno run -A scripts/toolchain-deno.ts run -A scripts/parity/node-ecosystem-matrix.ts --category web-frameworks
deno run -A scripts/toolchain-deno.ts run -A scripts/parity/node-ecosystem-matrix.ts --package express,fastify,zod

# Run all 100 packages and refresh this page's data.json
deno run -A scripts/toolchain-deno.ts run -A scripts/parity/node-ecosystem-matrix.ts \\
  --concurrency 4 --update-scorecard site/app/docs/node-scorecard/data.json`}
      </Code>
    </DocsShell>
  );
}
