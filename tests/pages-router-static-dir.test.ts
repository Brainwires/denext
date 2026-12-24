import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { staticPageDir } from "../packages/pages-router/src/static-dir.ts";

Deno.test("staticPageDir: maps valid root and nested pathnames inside staticDir", () => {
  const base = "/tmp/pages-static";
  assertEquals(staticPageDir(base, "/"), join(base, ""));
  assertEquals(staticPageDir(base, ""), join(base, ""));
  assertEquals(staticPageDir(base, "/about"), join(base, "/about"));
  assertEquals(staticPageDir(base, "/blog/hello-world"), join(base, "/blog/hello-world"));
});

Deno.test("staticPageDir: rejects traversal segments and NUL bytes", () => {
  const base = "/tmp/pages-static";
  assertEquals(staticPageDir(base, "/../etc/passwd"), null);
  assertEquals(staticPageDir(base, "/blog/../../secret"), null);
  assertEquals(staticPageDir(base, ".."), null);
  assertEquals(staticPageDir(base, "/blog\0/post"), null);
  assertEquals(staticPageDir(base, "\0"), null);
});

Deno.test("staticPageDir: rejects resolved paths outside staticDir root", () => {
  // Empty staticDir resolves to cwd, whereas join("", "/outside") resolves to "/outside".
  assertEquals(staticPageDir("", "/outside"), null);
  // Root staticDir has rootDir + SEPARATOR === "//", so "/outside" fails the prefix check.
  assertEquals(staticPageDir("/", "/outside"), null);
});
