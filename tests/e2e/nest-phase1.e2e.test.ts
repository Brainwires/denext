// NestJS Phase 1 acceptance bed: proves unmodified NestJS 11 apps run end-to-end on Denext's
// pinned Deno runtime (`deno x --install-node-shims`, zero real Node.js on PATH) across macOS,
// Linux and Windows.
//
// Five acceptance scenarios:
//   1. Express NestJS app (`npx @nestjs/cli new` + `npm run build` + `npm run start:prod` HTTP
//      smoke, constructor DI + `@Controller`/`@Injectable`/`reflect-metadata`, plus direct
//      `deno run -A src/main.ts` without tsc).
//   2. Fastify NestJS app (`@nestjs/platform-fastify`, `npm run build` + `npm run start:prod`
//      HTTP smoke).
//   3. Watch mode (`nest start --watch` + live source edit triggering automatic incremental
//      rebuild & updated HTTP response).
//   4. Tests (`npm test` Jest unit suite + `npm run test:e2e` Supertest HTTP e2e + `deno test`
//      WITHOUT `--no-check` proving G4 `supertest/types` + G5 `baseUrl`/ambient Jest types +
//      G6 `better-sqlite3` under both Jest and `deno test` + G8 `deno task -- <flag>`).
//   5. `jail-scripts` reading & writing `package.json`'s `"deno"` object (G2: no `deno.json`
//      created, Node mode + extensionless imports preserved, `deno info --json` `lifecycleJail`)
//      + cross-platform command/path handling (`child_process.spawn("node", ..., { shell: true })`
//      matching Nest CLI on Windows).
//
// Run: `deno task test:nest-bed` (or `deno task test:e2e`). NETWORK-REQUIRED for npm installs.

import { assert, assertEquals, assertFalse, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  applyJailExceptions,
  readJailSetting,
  readLifecycleJail,
} from "../../src/build/jail-scripts.ts";
import { jailScriptsCheck } from "../../src/cli/commands/doctor.ts";
import { skipOrFailInCi } from "./harness.ts";
import {
  fetchJson,
  jestEnv,
  type NestBedToolchain,
  NETWORK_FAILURE,
  prepareShimToolchain,
  probeRuntimeRatchet,
  type RuntimeRatchet,
  runTool,
  startNestServer,
  waitForHttpText,
} from "./_nest-bed.ts";

const NO_ENV = () => undefined;

/** Check whether a path exists on disk. */
async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

/**
 * Scaffold a Nest 11 app via `npx -y @nestjs/cli@11 new`, skipping offline locally if npm is
 * unreachable (and failing under CI).
 */
async function scaffoldNestApp(
  tc: NestBedToolchain,
  workDir: string,
  name: string,
  extraArgs: string[] = [],
): Promise<boolean> {
  const r = await runTool(
    tc.npx,
    ["-y", "@nestjs/cli@11", "new", name, "--package-manager", "npm", "--skip-git", ...extraArgs],
    workDir,
    tc.env,
    240_000,
  );
  if (r.success) return true;
  if (NETWORK_FAILURE.test(r.output)) {
    skipOrFailInCi(
      `nest-bed: \`npx @nestjs/cli new ${name}\` failed (npm unreachable?):\n${r.output}`,
    );
    return false;
  }
  throw new Error(
    `nest-bed: \`npx @nestjs/cli new ${name}\` failed (exit ${r.code}):\n${r.output}`,
  );
}

/** Run `npm install` through the shim, handling offline network skips consistently. */
async function npmInstall(tc: NestBedToolchain, appDir: string): Promise<boolean> {
  const r = await runTool(tc.npm, ["install"], appDir, tc.env, 240_000);
  if (r.success) return true;
  if (NETWORK_FAILURE.test(r.output)) {
    skipOrFailInCi(
      `nest-bed: \`npm install\` failed in ${appDir} (npm unreachable?):\n${r.output}`,
    );
    return false;
  }
  throw new Error(`nest-bed: \`npm install\` failed in ${appDir} (exit ${r.code}):\n${r.output}`);
}

/** Add a constructor-injected `@Injectable()` service and `/di` JSON endpoint to prove DI + reflect-metadata. */
async function addExpressDiProbe(appDir: string): Promise<void> {
  await Deno.writeTextFile(
    join(appDir, "src", "greeting.service.ts"),
    [
      "import { Injectable } from '@nestjs/common';",
      "",
      "@Injectable()",
      "export class GreetingService {",
      "  describe(): { framework: string; runtime: string; di: boolean } {",
      "    return { framework: 'express', runtime: 'denext', di: true };",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await Deno.writeTextFile(
    join(appDir, "src", "app.controller.ts"),
    [
      "import { Controller, Get } from '@nestjs/common';",
      "import { AppService } from './app.service';",
      "import { GreetingService } from './greeting.service';",
      "",
      "@Controller()",
      "export class AppController {",
      "  constructor(",
      "    private readonly appService: AppService,",
      "    private readonly greetingService: GreetingService,",
      "  ) {}",
      "",
      "  @Get()",
      "  getHello(): string {",
      "    return this.appService.getHello();",
      "  }",
      "",
      "  @Get('di')",
      "  getDi() {",
      "    return this.greetingService.describe();",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  await Deno.writeTextFile(
    join(appDir, "src", "app.module.ts"),
    [
      "import { Module } from '@nestjs/common';",
      "import { AppController } from './app.controller';",
      "import { AppService } from './app.service';",
      "import { GreetingService } from './greeting.service';",
      "",
      "@Module({",
      "  imports: [],",
      "  controllers: [AppController],",
      "  providers: [AppService, GreetingService],",
      "})",
      "export class AppModule {}",
      "",
    ].join("\n"),
  );
  // Keep `src/app.controller.spec.ts` passing with the added DI provider.
  await Deno.writeTextFile(
    join(appDir, "src", "app.controller.spec.ts"),
    [
      "import { Test, TestingModule } from '@nestjs/testing';",
      "import { AppController } from './app.controller';",
      "import { AppService } from './app.service';",
      "import { GreetingService } from './greeting.service';",
      "",
      "describe('AppController', () => {",
      "  let appController: AppController;",
      "",
      "  beforeEach(async () => {",
      "    const app: TestingModule = await Test.createTestingModule({",
      "      controllers: [AppController],",
      "      providers: [AppService, GreetingService],",
      "    }).compile();",
      "    appController = app.get<AppController>(AppController);",
      "  });",
      "",
      "  describe('root', () => {",
      "    it('should return \"Hello World!\"', () => {",
      "      expect(appController.getHello()).toBe('Hello World!');",
      "    });",
      "    it('should resolve constructor DI via reflect-metadata', () => {",
      "      expect(appController.getDi()).toEqual({ framework: 'express', runtime: 'denext', di: true });",
      "    });",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  // Bind IPv4 loopback explicitly so Windows/macOS/Linux HTTP fetches all hit 127.0.0.1.
  await Deno.writeTextFile(
    join(appDir, "src", "main.ts"),
    [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      "",
      "async function bootstrap() {",
      "  const app = await NestFactory.create(AppModule);",
      "  await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');",
      "}",
      "bootstrap();",
      "",
    ].join("\n"),
  );
}

/** Scenario 1: Express app (`nest new`, `npm run build`, `npm run start:prod`, DI, direct `deno run`). */
async function runExpressScenario(tc: NestBedToolchain, appDir: string): Promise<void> {
  assertFalse(await exists(join(appDir, "deno.json")), "nest new must stay in package.json mode");
  await addExpressDiProbe(appDir);

  const built = await runTool(tc.npm, ["run", "build"], appDir, tc.env, 120_000);
  assert(built.success, `Express \`npm run build\` failed:\n${built.output}`);
  assert(await exists(join(appDir, "dist", "main.js")), "dist/main.js should be emitted");

  // `npm run start:prod` executes `node dist/main` (extensionless relative path — G1).
  const prod = await startNestServer(
    tc.npm,
    ["run", "start:prod"],
    appDir,
    tc.env,
    "/",
    "Hello World!",
    "Express start:prod",
  );
  try {
    const di = await fetchJson<{ framework: string; runtime: string; di: boolean }>(
      `${prod.origin}/di`,
    );
    assertEquals(di, { framework: "express", runtime: "denext", di: true });
  } finally {
    await prod.proc.close();
  }

  // Direct `.ts` execution without tsc (reads tsconfig.json emitDecoratorMetadata + experimentalDecorators).
  const direct = await startNestServer(
    tc.deno,
    ["run", "-A", "src/main.ts"],
    appDir,
    tc.env,
    "/",
    "Hello World!",
    "Express direct deno run",
  );
  try {
    const di = await fetchJson<{ framework: string; runtime: string; di: boolean }>(
      `${direct.origin}/di`,
    );
    assertEquals(di, { framework: "express", runtime: "denext", di: true });
  } finally {
    await direct.proc.close();
  }
}

/** Scenario 2: Fastify app (`@nestjs/platform-fastify`, `npm run build`, `npm run start:prod`). */
async function runFastifyScenario(tc: NestBedToolchain, workDir: string): Promise<void> {
  if (!(await scaffoldNestApp(tc, workDir, "app-fastify", ["--skip-install"]))) return;
  const appDir = join(workDir, "app-fastify");

  const pkgPath = join(appDir, "package.json");
  const pkg = JSON.parse(await Deno.readTextFile(pkgPath)) as {
    dependencies: Record<string, string>;
  };
  pkg.dependencies["@nestjs/platform-fastify"] = "^11.0.1";
  await Deno.writeTextFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  if (!(await npmInstall(tc, appDir))) return;

  await Deno.writeTextFile(
    join(appDir, "src", "main.ts"),
    [
      "import { NestFactory } from '@nestjs/core';",
      "import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';",
      "import { AppModule } from './app.module';",
      "",
      "async function bootstrap() {",
      "  const app = await NestFactory.create<NestFastifyApplication>(",
      "    AppModule,",
      "    new FastifyAdapter(),",
      "  );",
      "  await app.listen(Number(process.env.PORT ?? 3000), '127.0.0.1');",
      "}",
      "bootstrap();",
      "",
    ].join("\n"),
  );
  await Deno.writeTextFile(
    join(appDir, "src", "app.controller.ts"),
    [
      "import { Controller, Get } from '@nestjs/common';",
      "import { AppService } from './app.service';",
      "",
      "@Controller()",
      "export class AppController {",
      "  constructor(private readonly appService: AppService) {}",
      "",
      "  @Get()",
      "  getHello(): string {",
      "    return this.appService.getHello();",
      "  }",
      "",
      "  @Get('fastify')",
      "  getFastify(): { adapter: string; ok: boolean } {",
      "    return { adapter: 'fastify', ok: true };",
      "  }",
      "}",
      "",
    ].join("\n"),
  );

  const built = await runTool(tc.npm, ["run", "build"], appDir, tc.env, 120_000);
  assert(built.success, `Fastify \`npm run build\` failed:\n${built.output}`);

  const prod = await startNestServer(
    tc.npm,
    ["run", "start:prod"],
    appDir,
    tc.env,
    "/",
    "Hello World!",
    "Fastify start:prod",
  );
  try {
    const info = await fetchJson<{ adapter: string; ok: boolean }>(`${prod.origin}/fastify`);
    assertEquals(info, { adapter: "fastify", ok: true });
  } finally {
    await prod.proc.close();
  }
}

/** Scenario 3: `nest start --watch` + live source edit triggering incremental rebuild & restart. */
async function runWatchScenario(
  tc: NestBedToolchain,
  ratchet: RuntimeRatchet,
  appDir: string,
): Promise<void> {
  const servicePath = join(appDir, "src", "app.service.ts");
  const original = await Deno.readTextFile(servicePath);
  const watch = await startNestServer(
    tc.npx,
    ["nest", "start", "--watch", ...ratchet.watchExtraArgs],
    appDir,
    tc.env,
    "/",
    "Hello World!",
    "nest start --watch initial boot",
    35_000,
  );
  try {
    const updated = original.replace("Hello World!", "Hello Watch Reloaded!");
    assert(updated !== original, "expected Hello World! in src/app.service.ts");
    await Deno.writeTextFile(servicePath, updated);

    const body = await waitForHttpText(
      `${watch.origin}/`,
      "Hello Watch Reloaded!",
      watch.proc,
      { timeoutMs: 30_000, intervalMs: 200, label: "nest start --watch reload after edit" },
    );
    assertEquals(body, "Hello Watch Reloaded!");
  } finally {
    await watch.proc.close();
    await Deno.writeTextFile(servicePath, original);
  }
}

/**
 * Scenario 4: `npm test` (real Jest unit), `npm run test:e2e` (real Jest + Supertest),
 * `deno test` WITHOUT `--no-check` (G4 + G5), G6 `better-sqlite3` under Jest & `deno test`,
 * and G8 `deno task <script> -- <flag>` arg forwarding.
 */
async function runTestsScenario(
  tc: NestBedToolchain,
  ratchet: RuntimeRatchet,
  appDir: string,
): Promise<void> {
  const envForJest = jestEnv(tc.env, ratchet);

  // 4a. Real Jest unit suite (`npm test`).
  const unit = await runTool(tc.npm, ["test"], appDir, envForJest, 120_000);
  assert(unit.success, `\`npm test\` failed (exit ${unit.code}):\n${unit.output}`);
  assertStringIncludes(unit.output, "PASS");

  // 4b. Real Jest + Supertest HTTP e2e (`npm run test:e2e`).
  const e2e = await runTool(tc.npm, ["run", "test:e2e"], appDir, envForJest, 120_000);
  assert(e2e.success, `\`npm run test:e2e\` failed (exit ${e2e.code}):\n${e2e.output}`);
  assertStringIncludes(e2e.output, "PASS");

  // 4c. `deno test` WITHOUT `--no-check` (proves G4 `supertest/types` + G5 `baseUrl` & Jest globals).
  const denoTest = await runTool(
    tc.deno,
    ["test", "-A", "src/app.controller.spec.ts", "test/app.e2e-spec.ts"],
    appDir,
    tc.env,
    120_000,
  );
  assert(
    denoTest.success,
    `\`deno test -A\` (WITHOUT --no-check) failed (exit ${denoTest.code}):\n${denoTest.output}`,
  );
  assertStringIncludes(denoTest.output, "ok |");

  // 4d. G6 (`better-sqlite3` under BOTH real Jest and `deno test` without `--no-check`) + G8 (`--` forwarding).
  const pkgPath = join(appDir, "package.json");
  const pkg = JSON.parse(await Deno.readTextFile(pkgPath)) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    scripts: Record<string, string>;
  };
  pkg.dependencies["better-sqlite3"] = "^11.10.0";
  pkg.devDependencies["@types/better-sqlite3"] = "^7.6.13";
  pkg.scripts["echo-args"] = "node src/echo-args.cjs";
  await Deno.writeTextFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
  await Deno.writeTextFile(
    join(appDir, "src", "echo-args.cjs"),
    "console.log(JSON.stringify(process.argv.slice(2)));\n",
  );

  if (!(await npmInstall(tc, appDir))) return;

  await Deno.writeTextFile(
    join(appDir, "src", "sqlite.spec.ts"),
    [
      "import Database from 'better-sqlite3';",
      "",
      "describe('better-sqlite3 (G6)', () => {",
      "  it('queries in-memory SQLite via built-in override', () => {",
      "    const db = new Database(':memory:');",
      "    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, label TEXT)');",
      "    db.prepare('INSERT INTO t (label) VALUES (?)').run('denext-nest');",
      "    const row = db.prepare('SELECT label FROM t WHERE id = 1').get() as { label: string };",
      "    expect(row.label).toBe('denext-nest');",
      "    db.close();",
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  const sqliteDeno = await runTool(
    tc.deno,
    ["test", "-A", "src/sqlite.spec.ts"],
    appDir,
    tc.env,
    120_000,
  );
  assert(
    sqliteDeno.success,
    `\`deno test -A src/sqlite.spec.ts\` (G6) failed:\n${sqliteDeno.output}`,
  );

  const sqliteJest = await runTool(
    tc.npm,
    ["test", "--", "src/sqlite.spec.ts"],
    appDir,
    envForJest,
    120_000,
  );
  assert(
    sqliteJest.success,
    `real Jest \`better-sqlite3\` (G6) failed:\n${sqliteJest.output}`,
  );
  assertStringIncludes(sqliteJest.output, "PASS");

  // G8: `deno task <script> -- --forceExit` strips the separator `--` just like `npm run`.
  const g8Task = await runTool(
    tc.deno,
    ["task", "echo-args", "--", "--forceExit", "sentinel-arg"],
    appDir,
    tc.env,
    60_000,
  );
  assert(
    g8Task.success,
    `G8 \`deno task echo-args -- --forceExit sentinel-arg\` failed:\n${g8Task.output}`,
  );
  assertEquals(
    JSON.parse(g8Task.stdout.trim()),
    ["--forceExit", "sentinel-arg"],
    "deno task must strip `--` before forwarding args in package.json mode (G8)",
  );
  const g8Npm = await runTool(
    tc.npm,
    ["run", "echo-args", "--", "--forceExit", "sentinel-arg"],
    appDir,
    tc.env,
    60_000,
  );
  assert(
    g8Npm.success,
    `G8 \`npm run echo-args -- --forceExit sentinel-arg\` failed:\n${g8Npm.output}`,
  );
  assertEquals(JSON.parse(g8Npm.stdout.trim()), ["--forceExit", "sentinel-arg"]);
}

/**
 * Scenario 5: `jail-scripts` reading & writing `package.json`'s `"deno"` object (G2) +
 * cross-platform command/path handling (`child_process.spawn("node", ..., { shell: true })`).
 */
async function runJailAndCrossPlatformScenario(
  tc: NestBedToolchain,
  workDir: string,
): Promise<void> {
  const appDir = join(workDir, "app-jail");
  await Deno.mkdir(join(appDir, "src"), { recursive: true });

  // A package.json-only project (no deno.json) with a dependency in JAIL_SCRIPT_EXCEPTIONS (`re2`).
  await Deno.writeTextFile(
    join(appDir, "package.json"),
    JSON.stringify(
      {
        name: "app-jail",
        version: "0.0.1",
        private: true,
        scripts: {
          "spawn-shell": "node src/spawn-check.cjs",
        },
        dependencies: {
          "reflect-metadata": "^0.2.2",
          re2: "1",
        },
      },
      null,
      2,
    ) + "\n",
  );
  await Deno.writeTextFile(
    join(appDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2023",
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
        },
      },
      null,
      2,
    ) + "\n",
  );
  await Deno.writeTextFile(
    join(appDir, "src", "dep.ts"),
    "export const TAG = 'package-json-deno-mode-ok';\n",
  );
  // Extensionless import `./dep` ONLY works if Node mode is preserved (G2: no deno.json).
  await Deno.writeTextFile(
    join(appDir, "src", "index.ts"),
    [
      "import 'reflect-metadata';",
      "import { TAG } from './dep';",
      "console.log(TAG);",
      "",
    ].join("\n"),
  );
  // Exercise `child_process.spawn("node", ..., { shell: true })` (Nest CLI's Windows spawn path).
  await Deno.writeTextFile(
    join(appDir, "src", "spawn-check.cjs"),
    [
      'const { spawnSync } = require("node:child_process");',
      'const path = require("node:path");',
      'const res = spawnSync("node", ["-e", "console.log(JSON.stringify({ deno: Boolean(process.versions.deno), sep: require(\'node:path\').sep }))"], {',
      "  shell: true,",
      '  encoding: "utf8",',
      "});",
      "if (res.status !== 0) {",
      "  console.error(res.stderr || res.error);",
      "  process.exit(res.status ?? 1);",
      "}",
      "process.stdout.write(res.stdout);",
      "",
    ].join("\n"),
  );

  // 5a. `applyJailExceptions` writes into `package.json` `"deno"` object and creates NO `deno.json`.
  const applied = await applyJailExceptions(appDir, { version: tc.runtimeVersion, env: NO_ENV });
  assertEquals(applied.home, "package.json");
  assertEquals(applied.action, "written");
  assertFalse(
    await exists(join(appDir, "deno.json")),
    "jail-scripts must write into package.json's deno object, never creating deno.json (G2)",
  );

  const updatedPkg = JSON.parse(await Deno.readTextFile(join(appDir, "package.json"))) as {
    deno?: { supplyChain?: { jailScripts?: { packages?: Record<string, unknown> } } };
    dependencies: Record<string, string>;
  };
  assert(
    updatedPkg.deno?.supplyChain?.jailScripts?.packages?.re2 !== undefined,
    "expected re2 jail exception under package.json deno.supplyChain.jailScripts.packages",
  );

  // 5b. `readJailSetting` and `jailScriptsCheck` read back from `package.json`'s `"deno"` object.
  const setting = readJailSetting({
    denoJson: updatedPkg.deno as Record<string, unknown>,
    home: "package.json",
    version: tc.runtimeVersion,
    env: NO_ENV,
  });
  assert(setting.packages.re2 !== undefined, "readJailSetting should expose re2 exception");

  const doctor = await jailScriptsCheck(appDir, {
    version: tc.runtimeVersion,
    env: NO_ENV,
    os: Deno.build.os === "windows" ? "windows" : "linux",
    lifecycleJail: null,
  });
  assertEquals(doctor?.ok, true, `jailScriptsCheck failed: ${doctor?.detail}`);
  assertStringIncludes(doctor!.detail, "exceptions configured for re2");

  // 5c. Live `deno info --json` reports `lifecycleJail` on the pinned toolchain.
  const liveJail = await readLifecycleJail(tc.deno, appDir);
  assert(liveJail !== null, "expected pinned toolchain `deno info --json` to report lifecycleJail");
  assert(typeof liveJail.osSandbox === "string" && liveJail.osSandbox.length > 0);

  // 5d. Remove `re2` (native build not needed for install check) while KEEPING `"deno"` in
  // package.json, then run `npm install` + extensionless `.ts` run to prove G2 Node mode holds.
  delete updatedPkg.dependencies.re2;
  await Deno.writeTextFile(
    join(appDir, "package.json"),
    JSON.stringify(updatedPkg, null, 2) + "\n",
  );
  if (!(await npmInstall(tc, appDir))) return;
  assertFalse(await exists(join(appDir, "deno.json")), "npm install must not create deno.json");

  const nodeMode = await runTool(tc.deno, ["run", "-A", "src/index.ts"], appDir, tc.env, 60_000);
  assert(
    nodeMode.success,
    `extensionless import failed with package.json "deno" present (G2):\n${nodeMode.output}`,
  );
  assertStringIncludes(nodeMode.stdout, "package-json-deno-mode-ok");

  // 5e. Cross-platform `spawn("node", ..., { shell: true })` via `npm run` (Windows Nest CLI path).
  const spawned = await runTool(tc.npm, ["run", "spawn-shell"], appDir, tc.env, 60_000);
  assert(spawned.success, `cross-platform shell:true node spawn failed:\n${spawned.output}`);
  const parsed = JSON.parse(spawned.stdout.trim()) as { deno: boolean; sep: string };
  assertEquals(parsed.deno, true, "shell:true spawned node must resolve to Denext's Deno shim");
  assertEquals(parsed.sep, Deno.build.os === "windows" ? "\\" : "/");
}

Deno.test({
  name:
    "e2e: NestJS Phase 1 acceptance bed (Express, Fastify, watch, Jest/deno test, jail-scripts)",
}, async (t) => {
  const workDir = await Deno.makeTempDir({ prefix: "denext_nest_phase1_" });
  try {
    const tc = await prepareShimToolchain(workDir);
    const ratchet = await probeRuntimeRatchet(tc, workDir);

    // Scaffold the primary Express app once (reused across Scenarios 1, 3 and 4).
    const scaffolded = await scaffoldNestApp(tc, workDir, "app-express");
    if (!scaffolded) return;
    const expressDir = join(workDir, "app-express");

    await t.step(
      "1. Express app: nest new, build, start:prod HTTP smoke, DI & direct deno run",
      () => runExpressScenario(tc, expressDir),
    );

    await t.step(
      "2. Fastify app: @nestjs/platform-fastify build & start:prod HTTP smoke",
      () => runFastifyScenario(tc, workDir),
    );

    await t.step(
      "3. Watch mode: nest start --watch + live source edit rebuild & reload",
      () => runWatchScenario(tc, ratchet, expressDir),
    );

    await t.step(
      "4. Tests: npm test, npm run test:e2e, deno test (no --no-check), G6 sqlite & G8 args",
      () => runTestsScenario(tc, ratchet, expressDir),
    );

    await t.step(
      "5. jail-scripts package.json deno object (G2) & cross-platform shell:true spawn",
      () => runJailAndCrossPlatformScenario(tc, workDir),
    );
  } finally {
    await Deno.remove(workDir, { recursive: true }).catch(() => {});
  }
});
