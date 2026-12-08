// The default web browser (`desktop.app.webBrowser`): the status / outcome checks, the backend
// calls over a fake `Deno.desktop.defaultBrowser` (and the `unsupported` / `forbidden` / `failed`
// mapping), the `defaultBrowser` capability, the page calls through the fake runtime gate (user
// activation for `setAsDefaultBrowser`, `onOpenUrl` over the `openUrls` queue), and what packaging writes: the Info.plist URL and document
// types, the MSI's Default Programs registration, the Linux entry's MIME types and `%u`, the
// `--allow-sys` grant, the config validation and the launch setting.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  defaultBrowserStatusFrom,
  setDefaultBrowserOutcomeFrom,
} from "../src/desktop/default-browser-shape.ts";
import {
  createDefaultBrowserCapability,
  defaultBrowserError,
  defaultBrowserStatus,
  isDefaultBrowser,
  setAsDefaultBrowser,
} from "../src/desktop/default-browser.ts";
import { type DesktopCapCtx, DesktopCapError } from "../src/desktop/extension.ts";
import * as pageApp from "../src/desktop/app.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import {
  createFakeDesktopRuntime,
  type FakeMethod,
  until,
} from "./helpers/desktop-fake-runtime.ts";
import { desktopWebBrowser, withWebBrowserTypes } from "../src/build/desktop-app-config.ts";
import { parsePlist, type PlistNode } from "../src/build/plist-value.ts";
import {
  linuxDesktopEntry,
  packageMetaFrom,
  webBrowserProgId,
  wixSource,
  wixWebBrowser,
} from "../src/build/desktop-installers.ts";
import {
  finishLinuxBundleEntry,
  linuxEntryKeys,
  WEB_BROWSER_MIME_TYPES,
} from "../src/build/desktop-linux-entry.ts";
import { desktopBuildFlags } from "../src/build/desktop-capabilities.ts";
import { resolveDesktopAppSettings } from "../src/desktop/window-config.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import type { DenextConfig } from "../src/server/config.ts";

const STATUS = {
  isDefault: false,
  canSet: true,
  schemes: { http: false, https: false },
};

/** A fake `Deno.desktop` with `defaultBrowser`, recording `set` calls. */
function fakeDesktop(
  status: unknown = STATUS,
  outcome: unknown = { result: "declined", status: STATUS },
) {
  const calls: string[] = [];
  return {
    calls,
    api: {
      defaultBrowser: {
        status: () => {
          calls.push("status");
          return Promise.resolve(status);
        },
        set: () => {
          calls.push("set");
          return Promise.resolve(outcome);
        },
      },
    },
  };
}

// --- the shapes ---------------------------------------------------------------------------------

Deno.test("default browser: a status is made safe (isDefault needs both schemes)", () => {
  assertEquals(defaultBrowserStatusFrom(null), {
    isDefault: false,
    canSet: false,
    schemes: { http: false, https: false },
  });
  // The runtime claims isDefault but only http is ours: not the default.
  assertEquals(
    defaultBrowserStatusFrom({ isDefault: true, canSet: true, schemes: { http: true } }),
    { isDefault: false, canSet: true, schemes: { http: true, https: false } },
  );
  // Without `schemes`, isDefault stands for both.
  assertEquals(defaultBrowserStatusFrom({ isDefault: true }).schemes, { http: true, https: true });
  // Truthy non-booleans are not `true`; the reason is trimmed and bounded.
  const s = defaultBrowserStatusFrom({
    canSet: "yes",
    reason: `  ${"x".repeat(900)}  `,
    schemes: { http: 1, https: "true" },
  });
  assertEquals(s.canSet, false);
  assertEquals(s.schemes, { http: false, https: false });
  assertEquals(s.reason?.length, 500);
  assertEquals(defaultBrowserStatusFrom({ reason: "   " }).reason, undefined);
});

Deno.test("default browser: an outcome with an unknown result reads failed", () => {
  for (const result of ["ok", "declined", "settings-opened", "not-supported", "failed"]) {
    assertEquals(setDefaultBrowserOutcomeFrom({ result, status: STATUS }).result, result);
  }
  assertEquals(setDefaultBrowserOutcomeFrom({ result: "maybe" }).result, "failed");
  assertEquals(setDefaultBrowserOutcomeFrom(undefined).status.isDefault, false);
});

// --- the backend calls (`denext/desktop`) ---------------------------------------------------------

Deno.test("default browser: the backend reads and sets through Deno.desktop.defaultBrowser", async () => {
  const yes = { isDefault: true, canSet: true, schemes: { http: true, https: true } };
  const fake = fakeDesktop(yes, { result: "ok", status: yes });
  assertEquals(await defaultBrowserStatus({ api: fake.api }), yes);
  assertEquals(await isDefaultBrowser({ api: fake.api }), true);
  assertEquals(await setAsDefaultBrowser({ api: fake.api }), { result: "ok", status: yes });
  assertEquals(fake.calls, ["status", "status", "set"]);
});

Deno.test("default browser: a runtime without the call answers unsupported (501)", async () => {
  for (const api of [{}, { defaultBrowser: { status: () => Promise.resolve({}) } }]) {
    const err = await assertRejects(() => defaultBrowserStatus({ api }), DesktopCapError);
    assertEquals([err.code, err.status], ["unsupported", 501]);
    assertStringIncludes(err.message, "Deno.desktop.defaultBrowser");
    await assertRejects(() => setAsDefaultBrowser({ api }), DesktopCapError, "default browser");
  }
});

Deno.test("default browser: runtime errors map to forbidden / a fixed failed", async () => {
  const notCapable = Object.assign(new Error("needs --allow-sys"), { name: "NotCapable" });
  assertEquals(defaultBrowserError(notCapable).code, "forbidden");
  assertEquals(defaultBrowserError(notCapable).status, 403);
  const failed = defaultBrowserError(new Error("/home/u/.config/mimeapps.list: denied"));
  assertEquals([failed.code, failed.status], ["failed", 500]);
  // The OS's own message (which can name paths) stays in the process.
  assert(!failed.message.includes("/home"));
  const own = new DesktopCapError("x", "y");
  assertEquals(defaultBrowserError(own), own);
  const api = {
    defaultBrowser: {
      status: () => Promise.reject(notCapable),
      set: () => Promise.reject(new Error("boom")),
    },
  };
  const e1 = await assertRejects(() => defaultBrowserStatus({ api }), DesktopCapError);
  assertEquals(e1.code, "forbidden");
  const e2 = await assertRejects(() => setAsDefaultBrowser({ api }), DesktopCapError);
  assertEquals(e2.code, "failed");
});

Deno.test("default browser: the capability serves status and set, set without a timeout", async () => {
  const fake = fakeDesktop();
  const cap = createDefaultBrowserCapability(() => fake.api);
  assertEquals(cap.name, "defaultBrowser");
  assertEquals(cap.methods.set.timeoutMs, false);
  const ctx = {} as DesktopCapCtx;
  assertEquals(await cap.methods.status.handler({}, ctx), STATUS);
  assertEquals(await cap.methods.set.handler({}, ctx), { result: "declined", status: STATUS });
  assertEquals(fake.calls, ["status", "set"]);
});

// --- the page calls (`denext/desktop/app`) ---------------------------------------------------------

async function inDesktop(
  caps: Record<string, Record<string, FakeMethod>>,
  fn: () => Promise<void>,
): Promise<void> {
  const rt = createFakeDesktopRuntime(caps);
  const restore = rt.install();
  try {
    await fn();
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
}

Deno.test("default browser: the page reads the status and asks to become the default", async () => {
  const yes = { isDefault: true, canSet: true, schemes: { http: true, https: true } };
  await inDesktop({
    defaultBrowser: {
      status: () => ({ ...yes, extra: "dropped" }),
      set: () => ({ result: "settings-opened", status: STATUS }),
    },
  }, async () => {
    assertEquals(await pageApp.defaultBrowserStatus(), yes);
    assertEquals(await pageApp.isDefaultBrowser(), true);
    assertEquals(await pageApp.setAsDefaultBrowser(), {
      result: "settings-opened",
      status: { isDefault: false, canSet: true, schemes: { http: false, https: false } },
    });
  });
});

Deno.test("default browser: onOpenUrl takes the openUrls queue; only http(s) URLs pass", async () => {
  const queued: unknown[] = [
    { url: "https://example.com/cold", launch: true },
    { url: "myapp://x", launch: false }, // never a web link
    { url: 42 },
    { url: "HTTP://Example.com/", launch: "yes" },
  ];
  await inDesktop({ openUrls: { take: () => queued.splice(0) } }, async () => {
    const got: unknown[] = [];
    const stop = pageApp.onOpenUrl((e) => got.push(e));
    await until(() => got.length === 2);
    stop();
    assertEquals(got, [
      { url: "https://example.com/cold", launch: true },
      { url: "HTTP://Example.com/", launch: false },
    ]);
    assertEquals(queued, []);
  });
});

Deno.test("default browser: setAsDefaultBrowser needs the user's click where the webview reports it", async () => {
  let called = false;
  await inDesktop({
    defaultBrowser: {
      set: () => {
        called = true;
        return { result: "ok", status: STATUS };
      },
    },
  }, async () => {
    Object.defineProperty(navigator, "userActivation", {
      value: { isActive: false },
      configurable: true,
    });
    try {
      const err = await assertRejects(() => pageApp.setAsDefaultBrowser());
      assertEquals((err as { code?: string }).code, "user_activation_required");
      assertEquals(called, false);
    } finally {
      delete (navigator as { userActivation?: unknown }).userActivation;
    }
  });
});

// --- packaging --------------------------------------------------------------------------------

/** The strings under `key` in each dict of a plist array value of the root. */
function plistArrayOf(root: PlistNode, arrayKey: string, key: string): string[][] {
  if (root.kind !== "dict") return [];
  const arr = root.entries.find(([k]) => k === arrayKey)?.[1];
  if (arr?.kind !== "array") return [];
  return arr.items.map((d) => {
    if (d.kind !== "dict") return [];
    const v = d.entries.find(([k]) => k === key)?.[1];
    return v?.kind === "array" ? v.items.flatMap((i) => i.kind === "string" ? [i.text] : []) : [];
  });
}

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>com.acme.browser</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>com.acme.browser</string>
      <key>CFBundleURLSchemes</key><array><string>acme</string></array>
    </dict>
  </array>
</dict>
</plist>
`;

Deno.test("default browser: Info.plist gains http / https and an HTML document type, once", () => {
  const once = withWebBrowserTypes(PLIST);
  const root = parsePlist(once);
  // The deep-link entry stays; the web schemes come in their own entry.
  assertEquals(plistArrayOf(root, "CFBundleURLTypes", "CFBundleURLSchemes"), [
    ["acme"],
    ["http", "https"],
  ]);
  assertEquals(plistArrayOf(root, "CFBundleDocumentTypes", "LSItemContentTypes"), [
    ["public.html", "public.xhtml"],
  ]);
  assertStringIncludes(once, "<string>com.acme.browser</string>");
  // Applying it again adds nothing.
  assertEquals(withWebBrowserTypes(once), once);
  assert(desktopWebBrowser({ desktop: { app: { webBrowser: true } } }));
  assert(!desktopWebBrowser({ desktop: { app: { webBrowser: "yes" } } }));
  assert(!desktopWebBrowser(undefined));
});

Deno.test("default browser: a scheme the bundle already claims is not declared twice", () => {
  const plist = PLIST.replace(
    "<string>acme</string>",
    "<string>acme</string><string>HTTP</string>",
  );
  const root = parsePlist(withWebBrowserTypes(plist));
  assertEquals(plistArrayOf(root, "CFBundleURLTypes", "CFBundleURLSchemes"), [
    ["acme", "HTTP"],
    ["https"],
  ]);
});

const META = packageMetaFrom(
  { version: "1.2.3", desktop: { app: { name: "Acme Browser", identifier: "com.acme.browser" } } },
  { desktop: { app: { webBrowser: true } } },
  "fallback",
  undefined,
  "windows",
);

Deno.test("default browser: the package metadata carries webBrowser", () => {
  assertEquals(META.webBrowser, true);
  const plain = packageMetaFrom({}, { desktop: { app: { identifier: "a.b" } } }, "x");
  assertEquals(plain.webBrowser, undefined);
});

Deno.test("default browser: the ProgID fits 39 characters and starts with a letter", () => {
  assertEquals(webBrowserProgId("com.acme.browser"), "com.acme.browser.HTML");
  assertEquals(webBrowserProgId("9-weird_id!.app"), "weirdid.app.HTML");
  assertEquals(webBrowserProgId("---"), "App.HTML");
  const long = webBrowserProgId(`com.${"a".repeat(80)}`);
  assert(long.length <= 39, long);
  assert(!long.includes("..HTML"));
});

Deno.test("default browser: the MSI registers the app with Default Programs", () => {
  const wxs = wixSource({
    meta: META,
    bundleDir: "C:\\build\\Acme Browser-x64",
    exe: "Acme-Browser-x64.exe",
    upgradeCode: "{00000000-0000-0000-0000-000000000000}",
    entries: [{ path: "Acme-Browser-x64.exe", kind: "file", mode: 0o755, size: 1 }],
  });
  assertStringIncludes(wxs, wixWebBrowser(META));
  assertStringIncludes(
    wxs,
    '<RegistryValue Root="HKMU" Key="Software\\RegisteredApplications" Name="com.acme.browser" ' +
      'Type="string" Value="Software\\Clients\\StartMenuInternet\\com.acme.browser\\Capabilities" ' +
      'KeyPath="yes" />',
  );
  assertStringIncludes(
    wxs,
    '<RegistryValue Name="http" Type="string" Value="com.acme.browser.HTML" />',
  );
  assertStringIncludes(
    wxs,
    '<RegistryValue Name="https" Type="string" Value="com.acme.browser.HTML" />',
  );
  assertStringIncludes(
    wxs,
    '<RegistryValue Name=".html" Type="string" Value="com.acme.browser.HTML" />',
  );
  assertStringIncludes(wxs, 'Key="Software\\Classes\\com.acme.browser.HTML"');
  // The ProgID opens the URL after `--`, as a deep link does.
  assertStringIncludes(wxs, 'Value="&quot;[#MainExe]&quot; -- &quot;%1&quot;"');
  // Not a browser: no registration.
  const plain = wixSource({
    meta: { ...META, webBrowser: undefined },
    bundleDir: "C:\\b",
    exe: "a.exe",
    upgradeCode: "{}",
    entries: [{ path: "a.exe", kind: "file", mode: 0o755, size: 1 }],
  });
  assert(!plain.includes("RegisteredApplications"));
});

Deno.test("default browser: the Linux entry claims http, https and HTML and takes a URL", () => {
  const meta = { ...META, deepLinks: [] };
  assertEquals(linuxEntryKeys(meta).mimeTypes, [...WEB_BROWSER_MIME_TYPES]);
  const entry = linuxDesktopEntry(meta);
  assertStringIncludes(
    entry,
    "MimeType=x-scheme-handler/http;x-scheme-handler/https;text/html;application/xhtml+xml;\n",
  );
  assert(/^Exec=env LAUFEY_APP_ID=com\.acme\.browser \S+ %u$/m.test(entry), entry);
  // A configured type is kept and not repeated.
  const keys = linuxEntryKeys({
    ...meta,
    desktopEntry: { mimeTypes: ["text/html", "image/svg+xml"] },
  });
  assertEquals(keys.mimeTypes, [
    "text/html",
    "image/svg+xml",
    ...WEB_BROWSER_MIME_TYPES.filter((m) => m !== "text/html"),
  ]);
});

Deno.test("default browser: the bundle's own entry gains the types and %u", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(dir, "com.acme.browser.desktop"),
      "[Desktop Entry]\nType=Application\nName=x\nExec=env LAUFEY_APP_ID=com.acme.browser ./x\n",
    );
    const path = await finishLinuxBundleEntry(dir, { ...META, deepLinks: [] });
    const text = await Deno.readTextFile(path!);
    assertStringIncludes(text, "Exec=env LAUFEY_APP_ID=com.acme.browser ./x %u\n");
    assertStringIncludes(text, "x-scheme-handler/http;x-scheme-handler/https;text/html;");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("default browser: packaging bakes an unscoped --allow-sys", () => {
  const flags = desktopBuildFlags(
    { desktop: { app: { identifier: "com.acme.browser", webBrowser: true } } } as never,
    "darwin",
  );
  assert(flags.includes("--allow-sys"), flags.join(" "));
  const plain = desktopBuildFlags(
    { desktop: { app: { identifier: "com.acme.browser" } } } as never,
    "darwin",
  );
  assert(!plain.includes("--allow-sys"), plain.join(" "));
});

Deno.test("default browser: the config needs a boolean and an identifier", () => {
  validateDenextConfig(
    { desktop: { app: { identifier: "com.acme.browser", webBrowser: true } } } as DenextConfig,
  );
  for (const app of [{ identifier: "com.acme.browser", webBrowser: "yes" }, { webBrowser: true }]) {
    let threw = false;
    try {
      validateDenextConfig({ desktop: { app } } as unknown as DenextConfig);
    } catch (err) {
      threw = true;
      assertStringIncludes(String(err), "desktop.app.webBrowser");
    }
    assert(threw, JSON.stringify(app));
  }
  assertEquals(resolveDesktopAppSettings({ app: { webBrowser: true } }).webBrowser, true);
  assertEquals(resolveDesktopAppSettings({ app: {} }).webBrowser, undefined);
});
