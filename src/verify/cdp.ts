// CDP matrix runner for `denext verify`: evaluates pages across color schemes (light/dark),
// viewport widths (390/768/1280), and text scales (1x/1.5x) via Chrome DevTools Protocol.

import {
  type CheckOptions,
  DOM_SNAPSHOT_SCRIPT,
  type DomSnapshot,
  runDomChecks,
} from "./checks.ts";
import {
  buildVerifyReport,
  type VerifyReport,
  type VerifyVariant,
  type VerifyVariantResult,
} from "./report.ts";

/** Minimal CDP client interface satisfied by WebSocketCdpTransport, CdpConnection, and mocks. */
export interface VerifyCdpClient {
  send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T>;
  once?(event: string, signal?: AbortSignal): Promise<unknown>;
  waitForLoad?(signal?: AbortSignal): Promise<void>;
  close?(): void | Promise<void>;
}

/** Matrix configuration for `verifyMatrix`. */
export interface VerifyMatrixOptions extends CheckOptions {
  /** One or more URLs to audit. */
  readonly urls: readonly string[];
  /** Color schemes to emulate (default: `["light", "dark"]`). */
  readonly colorSchemes?: readonly ("light" | "dark")[];
  /** Viewport widths in CSS pixels (default: `[390, 768, 1280]`). */
  readonly widths?: readonly number[];
  /** Text scale multipliers (default: `[1, 1.5]`). */
  readonly textScales?: readonly number[];
  /** Optional fixed viewport height (default: 844 for widths <= 480, 900 otherwise). */
  readonly height?: number;
}

interface EvaluateAnswer {
  result?: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

async function evaluateJson<T>(client: VerifyCdpClient, expression: string): Promise<T> {
  const ans = await client.send<EvaluateAnswer>("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (ans.exceptionDetails) {
    const msg = ans.exceptionDetails.exception?.description ?? ans.exceptionDetails.text ??
      "script error";
    throw new Error(`denext verify: evaluation failed — ${msg}`);
  }
  return ans.result?.value as T;
}

async function navigateTo(client: VerifyCdpClient, url: string): Promise<void> {
  const loadAbort = new AbortController();
  const loaded = client.once ? client.once("Page.loadEventFired", loadAbort.signal) : null;
  loaded?.catch(() => {});
  let nav: { errorText?: string } | undefined;
  try {
    nav = await client.send<{ errorText?: string }>("Page.navigate", { url });
  } catch (err) {
    loadAbort.abort(err);
    throw err;
  }
  if (nav?.errorText) {
    const err = new Error(`denext verify: failed to load ${url}: ${nav.errorText}`);
    loadAbort.abort(err);
    throw err;
  }
  try {
    if (loaded) await loaded;
    else if (client.waitForLoad) await client.waitForLoad(loadAbort.signal);
  } finally {
    loadAbort.abort();
  }
}

async function auditVariant(
  client: VerifyCdpClient,
  variant: VerifyVariant,
  options: VerifyMatrixOptions,
): Promise<VerifyVariantResult> {
  await evaluateJson<unknown>(
    client,
    `(() => {
      document.documentElement.style.fontSize = ${JSON.stringify(`${variant.textScale * 100}%`)};
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
    })()`,
  );
  const snapshot = await evaluateJson<DomSnapshot>(client, DOM_SNAPSHOT_SCRIPT);
  const findings = runDomChecks(snapshot, options);
  return {
    variant,
    findings,
    passed: findings.every((f) => f.severity !== "error"),
  };
}

async function auditWidthAcrossScales(
  client: VerifyCdpClient,
  url: string,
  colorScheme: "light" | "dark",
  width: number,
  textScales: readonly number[],
  options: VerifyMatrixOptions,
  results: VerifyVariantResult[],
): Promise<void> {
  const mobile = width <= 768;
  const height = options.height ?? (width <= 480 ? 844 : 900);
  await client.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
  });
  for (const textScale of textScales) {
    results.push(
      await auditVariant(client, { url, colorScheme, width, height, textScale }, options),
    );
  }
}

async function auditUrlAcrossSchemes(
  client: VerifyCdpClient,
  url: string,
  colorSchemes: readonly ("light" | "dark")[],
  widths: readonly number[],
  textScales: readonly number[],
  options: VerifyMatrixOptions,
  results: VerifyVariantResult[],
): Promise<void> {
  await navigateTo(client, url);
  const prevFontSize = await evaluateJson<unknown>(
    client,
    `document.documentElement?.style?.fontSize ?? ""`,
  ).catch(() => "");
  const restoreSize = typeof prevFontSize === "string" ? prevFontSize : "";
  try {
    for (const colorScheme of colorSchemes) {
      await client.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: colorScheme }],
      });
      for (const width of widths) {
        await auditWidthAcrossScales(client, url, colorScheme, width, textScales, options, results);
      }
    }
  } finally {
    await evaluateJson<unknown>(
      client,
      `(() => { if (document.documentElement) document.documentElement.style.fontSize = ${
        JSON.stringify(restoreSize)
      }; return true; })()`,
    ).catch(() => {});
  }
}

/**
 * Execute the full verification matrix (`urls × colorSchemes × widths × textScales`) over a CDP
 * client and return the structured {@linkcode VerifyReport}.
 */
export async function verifyMatrix(
  client: VerifyCdpClient,
  options: VerifyMatrixOptions,
): Promise<VerifyReport> {
  const colorSchemes = options.colorSchemes?.length
    ? options.colorSchemes
    : ["light", "dark"] as const;
  const widths = options.widths?.length ? options.widths : [390, 768, 1280];
  const textScales = options.textScales?.length ? options.textScales : [1, 1.5];

  await client.send("Page.enable");
  await client.send("Runtime.enable");

  const variantResults: VerifyVariantResult[] = [];
  let failed = false;
  try {
    for (let i = 0; i < options.urls.length; i++) {
      const url = options.urls[i];
      await auditUrlAcrossSchemes(
        client,
        url,
        colorSchemes,
        widths,
        textScales,
        options,
        variantResults,
      );
      if (i < options.urls.length - 1) {
        await client.send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
      }
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    await client.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    if (failed) {
      await client.send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {});
    }
  }
  return buildVerifyReport(variantResults);
}
