// Expo coexistence:
// 1. `denext migrate --from expo --keep-native` preserves existing `ios/` and `android/`
//    (Expo Prebuild / EAS Build / Submit / Update) untouched, skips Capacitor scaffolding by
//    default, or forces Capacitor into `capacitor/` when combined with `--enable-capacitor`.
// 2. `denext/expo/client` (`src/expo/client.ts`) is a zero-Deno-dependency, zero-Node,
//    zero-reconciler thin client (`createApiClient` + `nativeSession` + `expoSecureStoreAdapter`)
//    suitable for Expo / Metro / Hermes apps talking to a denext backend.

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname, fromFileUrl, join } from "@std/path";
import { migrateProject } from "../src/build/migrate.ts";
import { checkMigration } from "../src/build/migrate-check.ts";
import { migrateCommand } from "../src/cli/commands/migrate.ts";
import { capture, makeCtx } from "./_cli-coverage-helpers.ts";
import {
  ApiClientError,
  createApiClient,
  expoSecureStoreAdapter,
  isApiClientError,
  nativeSession,
} from "../src/expo/client.ts";

const EXPO_NATIVE_FILES: Record<string, string> = {
  "ios/Podfile": "require_relative '../node_modules/expo/scripts/autolinking'\nuse_expo_modules!\n",
  "ios/MyApp.xcodeproj/project.pbxproj": "// Expo Xcode project\n",
  "android/settings.gradle": "apply from: '../node_modules/react-native/settings.gradle'\n",
  "android/app/build.gradle": "// Expo Gradle module\n",
  "eas.json": JSON.stringify({ build: { production: {} } }),
};

const BASE_EXPO_APP: Record<string, unknown> = {
  "package.json": {
    name: "coexist-app",
    dependencies: { expo: "~57.0.18", react: "19.2.3", "react-native": "0.86.3" },
  },
  "App.tsx": "export default function App() { return null; }\n",
  "app.json": {
    expo: {
      name: "Coexist",
      slug: "coexist-app",
      ios: { bundleIdentifier: "dev.coexist.app" },
    },
  },
};

async function writeTree(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, ...rel.split("/"));
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, typeof body === "string" ? body : JSON.stringify(body));
  }
}

async function snapshotDir(root: string, sub: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string) => {
    for await (const entry of Deno.readDir(join(root, ...rel.split("/")))) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory) await walk(next);
      else out[next] = await Deno.readTextFile(join(root, ...next.split("/")));
    }
  };
  await walk(sub);
  return out;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

// ── --keep-native coexistence mode ───────────────────────────────────────────

Deno.test("migrate --from expo --keep-native preserves ios/ and android/ and skips Capacitor scaffolding", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_expo_keep_native_" }));
  try {
    await writeTree(dir, { ...BASE_EXPO_APP, ...EXPO_NATIVE_FILES });
    const iosBefore = await snapshotDir(dir, "ios");
    const androidBefore = await snapshotDir(dir, "android");

    const r = await migrateProject(dir, {
      from: "expo",
      keepNative: true,
      denextLocalPath: Deno.cwd(),
    });

    assertEquals(r.kind, "expo");
    assertEquals(r.expo?.keepNative, true);
    assertEquals(r.expo?.capacitor.skipped, true);
    assertEquals(r.expo?.capacitor.configWritten, false);
    assertEquals(r.expo?.nativeLayout.shared, []);
    assert(r.expo?.nativeLayout.signals.includes("--keep-native"));

    // Existing Expo ios/ and android/ projects are completely untouched.
    assertEquals(await snapshotDir(dir, "ios"), iosBefore);
    assertEquals(await snapshotDir(dir, "android"), androidBefore);

    // No capacitor.config.ts written, and deno.json omits Capacitor mobile:* tasks.
    assertFalse(await exists(join(dir, "capacitor.config.ts")));
    const denoJson = JSON.parse(await Deno.readTextFile(join(dir, "deno.json")));
    assert(typeof denoJson.tasks.dev === "string");
    assert(typeof denoJson.tasks.export === "string");
    assertEquals(denoJson.tasks["mobile:ios"], undefined);
    assertEquals(denoJson.tasks["mobile:android"], undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("migrate --from expo --keep-native --enable-capacitor places Capacitor under capacitor/ even without existing ios/ or android/", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_expo_keep_cap_" }));
  try {
    // Managed Expo app without ios/, android/, or eas.json yet.
    await writeTree(dir, BASE_EXPO_APP);

    const r = await migrateProject(dir, {
      from: "expo",
      keepNative: true,
      capacitor: true,
      denextLocalPath: Deno.cwd(),
    });

    assertEquals(r.expo?.keepNative, true);
    assertEquals(r.expo?.capacitor.configWritten, true);
    assertEquals(r.expo?.capacitor.skipped, undefined);
    assertEquals(r.expo?.nativeLayout.capacitor, {
      ios: "capacitor/ios",
      android: "capacitor/android",
    });

    const capConfig = await Deno.readTextFile(join(dir, "capacitor.config.ts"));
    assertStringIncludes(capConfig, 'path: "capacitor/ios"');
    assertStringIncludes(capConfig, 'path: "capacitor/android"');
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("migrate --keep-native is refused on non-Expo apps and preserved in --check command", async () => {
  const viteDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "denext_keep_native_vite_" }),
  );
  const expoDir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "denext_keep_native_chk_" }),
  );
  try {
    await writeTree(viteDir, {
      "package.json": { name: "web", dependencies: { react: "19.0.0", vite: "6.0.0" } },
      "index.html": '<div id="root"></div><script type="module" src="/src/main.tsx"></script>',
      "src/main.tsx": "export {};\n",
    });
    await assertRejects(
      () => migrateProject(viteDir, { from: "vite", keepNative: true }),
      Error,
      "--keep-native",
    );

    await writeTree(expoDir, BASE_EXPO_APP);
    const check = await checkMigration(expoDir, {
      from: "expo",
      keepNative: true,
      denextLocalPath: Deno.cwd(),
    });
    assertStringIncludes(check.command, "--keep-native");
    assertFalse(await exists(join(expoDir, "denext.config.ts")), "--check writes nothing");

    // CLI output reports coexistence mode cleanly.
    const cap = capture();
    try {
      await migrateCommand.run(
        makeCtx({
          flags: { "from": "expo", "keep-native": true, "denext-local-path": Deno.cwd() },
          positionals: [expoDir],
        }),
      );
    } finally {
      cap.restore();
    }
    const out = cap.logs.join("\n");
    assertStringIncludes(out, "Native coexistence (--keep-native)");
    assertStringIncludes(out, "skipped capacitor.config.ts");
  } finally {
    await Deno.remove(viteDir, { recursive: true });
    await Deno.remove(expoDir, { recursive: true });
  }
});

// ── Zero-Deno-dependency thin client entry (`denext/expo/client`) ────────────

Deno.test("denext/expo/client has zero Deno, Node, external, or VDOM runtime dependencies", async () => {
  const entry = new URL("../src/expo/client.ts", import.meta.url);
  const cmd = new Deno.Command(Deno.execPath(), {
    args: ["info", "--json", fromFileUrl(entry)],
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await cmd.output();
  assertEquals(code, 0, new TextDecoder().decode(stderr));

  const info = JSON.parse(new TextDecoder().decode(stdout)) as {
    modules: Array<{
      specifier: string;
      dependencies?: Array<{ specifier: string; code?: { specifier?: string } }>;
    }>;
  };

  // Walk ONLY runtime (code) edges starting from entry so type-only imports don't count.
  const bySpec = new Map(info.modules.map((m) => [m.specifier, m]));
  const visited = new Set<string>();
  const queue = [entry.href];
  while (queue.length > 0) {
    const spec = queue.shift()!;
    if (visited.has(spec)) continue;
    visited.add(spec);
    assert(spec.startsWith("file://"), `runtime graph must stay pure local Web TS, got ${spec}`);
    assert(!spec.includes("/client/fiber/"), `must not pull in VDOM reconciler: ${spec}`);
    assert(!spec.includes("/server/"), `must not pull in server runtime modules: ${spec}`);

    const src = await Deno.readTextFile(fromFileUrl(spec));
    assertFalse(/\bDeno\./.test(src), `runtime module ${spec} must not reference Deno.*`);

    const mod = bySpec.get(spec);
    for (const dep of mod?.dependencies ?? []) {
      const target = dep.code?.specifier;
      if (!target) continue; // type-only dependency
      assertFalse(target.startsWith("node:"), `must not import Node built-in: ${target}`);
      assertFalse(target.startsWith("jsr:"), `must not import JSR package at runtime: ${target}`);
      assertFalse(target.startsWith("npm:"), `must not import npm package at runtime: ${target}`);
      queue.push(target);
    }
  }
  assert(visited.size >= 3, "expected api-client + native-session modules in graph");
});

Deno.test("denext/expo/client: createApiClient + nativeSession + expoSecureStoreAdapter end-to-end", async () => {
  // In-memory mock of `expo-secure-store`.
  const storeMap = new Map<string, string>();
  const mockExpoSecureStore = {
    getItemAsync: (k: string) => Promise.resolve(storeMap.get(k) ?? null),
    setItemAsync: (k: string, v: string) => {
      storeMap.set(k, v);
      return Promise.resolve();
    },
    deleteItemAsync: (k: string) => {
      storeMap.delete(k);
      return Promise.resolve();
    },
  };

  // Pre-seed a refresh token as if previously signed in.
  await mockExpoSecureStore.setItemAsync("denext.native.refreshToken", "rt_initial");

  let refreshCount = 0;
  const authHeadersSeen: string[] = [];

  const mockFetch: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.pathname === "/auth/native/token") {
      refreshCount++;
      return Promise.resolve(
        Response.json({
          access_token: `at_fresh_${refreshCount}`,
          refresh_token: `rt_next_${refreshCount}`,
          expires_in: 3600,
          user: { id: "u_1", email: "dev@example.com" },
        }),
      );
    }
    if (url.pathname === "/api/projects/42") {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      authHeadersSeen.push(auth);
      if (auth === "Bearer at_fresh_1") {
        return Promise.resolve(Response.json({ id: "42", name: "Expo Coexist" }));
      }
      return Promise.resolve(
        Response.json({ error: { code: "unauthorized", message: "Expired" } }, { status: 401 }),
      );
    }
    if (url.pathname === "/api/projects/999") {
      return Promise.resolve(
        Response.json({ error: { code: "not_found", message: "Missing" } }, { status: 404 }),
      );
    }
    return Promise.resolve(new Response("Not Found", { status: 404 }));
  };

  const session = nativeSession({
    base: "https://api.example.com",
    redirectUri: "coexist://auth/callback",
    storage: expoSecureStoreAdapter(mockExpoSecureStore),
    fetch: mockFetch,
  });

  type Schema = {
    "/api/projects/[id]": {
      GET: {
        params: { id: string };
        response: { id: string; name: string };
        errors: "not_found" | "unauthorized";
      };
    };
  };

  const api = createApiClient<Schema>({
    base: "https://api.example.com",
    auth: session,
    fetch: mockFetch,
  });

  // First call refreshes via expo-secure-store adapter and returns typed response.
  const project = await api("/api/projects/[id]", "GET", { params: { id: "42" } });
  assertEquals(project, { id: "42", name: "Expo Coexist" });
  assertEquals(refreshCount, 1);
  assertEquals(authHeadersSeen, ["Bearer at_fresh_1"]);
  assertEquals(storeMap.get("denext.native.refreshToken"), "rt_next_1");

  // Typed API error handling works identically to denext.
  let caught: unknown;
  try {
    await api("/api/projects/[id]", "GET", { params: { id: "999" } });
  } catch (err) {
    caught = err;
  }
  assert(isApiClientError(caught));
  assert(caught instanceof ApiClientError);
  assertEquals(caught.status, 404);
  assertEquals(caught.code, "not_found");
});
