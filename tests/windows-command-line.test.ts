import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { splitWindowsCommandLine, windowsCommandLine } from "../src/cli/windows-command-line.ts";
import { ownCommandLine, type parseRunCommandLine } from "../src/cli/self-exec.ts";

Deno.test("splitWindowsCommandLine: MSVC's quoting and backslash rules", () => {
  // The program takes no escapes; quotes only group.
  assertEquals(
    splitWindowsCommandLine(
      `"C:\\Program Files\\deno\\deno.exe" run -A --config C:\\app\\deno.json C:\\fw\\cli.ts build`,
    ),
    [
      "C:\\Program Files\\deno\\deno.exe",
      "run",
      "-A",
      "--config",
      "C:\\app\\deno.json",
      "C:\\fw\\cli.ts",
      "build",
    ],
  );
  assertEquals(splitWindowsCommandLine(`deno.exe "a b"  c\td`), ["deno.exe", "a b", "c", "d"]);
  // A trailing backslash before a closing quote: 2n backslashes are n, and the quote ends it.
  assertEquals(splitWindowsCommandLine(`x "C:\\dir with space\\\\" next`), [
    "x",
    "C:\\dir with space\\",
    "next",
  ]);
  // 2n+1 backslashes before a quote: n backslashes and a literal quote.
  assertEquals(splitWindowsCommandLine(`x a\\"b "c\\\\\\"d"`), ["x", 'a"b', 'c\\"d']);
  // Backslashes not before a quote are literal; "" inside quotes is a literal quote.
  assertEquals(splitWindowsCommandLine(`x a\\\\b "say ""hi"""`), ["x", "a\\\\b", 'say "hi"']);
  assertEquals(splitWindowsCommandLine(`x "" y`), ["x", "", "y"]);
  assertEquals(splitWindowsCommandLine("   "), []);
  assertEquals(splitWindowsCommandLine(""), []);
  assertEquals(splitWindowsCommandLine("deno.exe"), ["deno.exe"]);
  assertEquals(splitWindowsCommandLine('\t"C:\\unclosed path'), ["C:\\unclosed path"]);
});

/** Temporarily override configurable Deno properties and restore them on exit. */
function withDenoStubs(overrides: Record<string, unknown>, fn: () => void): void {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Deno, key));
    Object.defineProperty(Deno, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  try {
    fn();
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(Deno, key, desc);
    }
  }
}

Deno.test("windowsCommandLine: returns null off Windows without touching FFI", () => {
  let dlopenCalled = false;
  withDenoStubs({
    build: { ...Deno.build, os: "linux" },
    dlopen: () => {
      dlopenCalled = true;
      throw new Error("should not call dlopen");
    },
  }, () => {
    assertEquals(windowsCommandLine(), null);
  });
  assertEquals(dlopenCalled, false);
});

Deno.test("windowsCommandLine: returns null on Windows when FFI permission is not granted", () => {
  let dlopenCalled = false;
  withDenoStubs({
    build: { ...Deno.build, os: "windows" },
    permissions: { querySync: () => ({ state: "prompt" }) },
    dlopen: () => {
      dlopenCalled = true;
      throw new Error("should not call dlopen");
    },
  }, () => {
    assertEquals(windowsCommandLine(), null);
  });
  assertEquals(dlopenCalled, false);
});

Deno.test("windowsCommandLine: returns null and closes lib when GetCommandLineW returns null", () => {
  let closed = false;
  withDenoStubs({
    build: { ...Deno.build, os: "windows" },
    permissions: { querySync: () => ({ state: "granted" }) },
    dlopen: () => ({
      symbols: { GetCommandLineW: () => null },
      close: () => {
        closed = true;
      },
    }),
  }, () => {
    assertEquals(windowsCommandLine(), null);
  });
  assertEquals(closed, true);
});

Deno.test("windowsCommandLine: decodes UTF-16LE command line via UnsafePointerView and closes lib", () => {
  const cmdLine =
    `"C:\\Program Files\\deno\\deno.exe" run --config "C:\\my app\\deno.json" "hi ""world"""`;
  const fakePtr = { tag: "ptr" };
  let closed = false;
  let openedLib = "";

  class FakePointerView {
    constructor(private readonly ptr: unknown) {}
    getUint16(offset: number): number {
      assertEquals(this.ptr, fakePtr);
      const index = offset / 2;
      return index < cmdLine.length ? cmdLine.charCodeAt(index) : 0;
    }
  }

  withDenoStubs({
    build: { ...Deno.build, os: "windows" },
    permissions: { querySync: () => ({ state: "granted" }) },
    dlopen: (name: string) => {
      openedLib = name;
      return {
        symbols: { GetCommandLineW: () => fakePtr },
        close: () => {
          closed = true;
        },
      };
    },
    UnsafePointerView: FakePointerView,
  }, () => {
    assertEquals(windowsCommandLine(), [
      "C:\\Program Files\\deno\\deno.exe",
      "run",
      "--config",
      "C:\\my app\\deno.json",
      'hi "world"',
    ]);
  });
  assertEquals(openedLib, "kernel32.dll");
  assertEquals(closed, true);
});

Deno.test("windowsCommandLine: catches FFI failures and returns null", () => {
  withDenoStubs({
    build: { ...Deno.build, os: "windows" },
    permissions: { querySync: () => ({ state: "granted" }) },
    dlopen: () => {
      throw new Error("kernel32 unavailable");
    },
  }, () => {
    assertEquals(windowsCommandLine(), null);
  });
});

// The toolchain re-exec reads its parent's `--config` from here. It used to return null on
// Windows, so a CLI started with `--config <app>/deno.json` on a local checkout re-ran with the
// checkout's own config and lost the app's import map.
Deno.test("ownCommandLine: a child reads its own --config and resolution flags, on every OS", async () => {
  assert(await ownCommandLine() !== null, "this process's command line is readable");
  const dir = await Deno.makeTempDir({ prefix: "denext_cmdline_" });
  try {
    // The checkout's config (its import map resolves self-exec.ts's imports), named explicitly:
    // the probe's own directory has none, so only the flag can have said it.
    const config = fromFileUrl(new URL("../deno.json", import.meta.url));
    const script = join(dir, "probe.ts");
    const selfExec = new URL("../src/cli/self-exec.ts", import.meta.url).href;
    await Deno.writeTextFile(
      script,
      `import { ownCommandLine, parseRunCommandLine } from ${JSON.stringify(selfExec)};\n` +
        `const argv = await ownCommandLine();\n` +
        `console.log(JSON.stringify(argv && parseRunCommandLine(argv)));\n`,
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--config", config, "--node-modules-dir=none", script],
      cwd: dir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const dec = new TextDecoder();
    assert(out.success, dec.decode(out.stderr));
    const line = JSON.parse(dec.decode(out.stdout)) as ReturnType<typeof parseRunCommandLine>;
    assert(line !== null, "the command line is readable");
    assertEquals(line.config, config);
    assertEquals(line.resolution, ["--node-modules-dir=none"]);
    assertEquals(line.script, script);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
