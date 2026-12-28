// A subprocess with a deadline. `new Deno.Command(...).output()` waits for the child to exit AND
// for its stdout / stderr to close, so a hung child, or a grandchild that inherited the pipes (an
// esbuild service, a `deno info`, the CLI's re-exec), keeps a test waiting until the CI job's
// own timeout. Here the output is read as it arrives; at the deadline the whole process tree is
// killed (`taskkill /T /F` on Windows, every `pgrep -P` descendant elsewhere), the reads are
// cancelled instead of awaited, and the result says it timed out, with what the child printed so
// far — the phase it was stuck in.
//
// A child that has EXITED is not waited on past a short grace for its pipes: on Windows a process
// spawned by another thread of the same process (`deno test --parallel` runs each test file on a
// thread of its own) inherits whatever inheritable pipe handles exist at that moment, this child's
// included, and keeps them open for as long as it lives. Everything the child wrote is in the pipe
// by the time it exits, so reading stops once the pipes go quiet after the exit.

import { fromFileUrl } from "@std/path";

/** What {@linkcode runBounded} reports. */
export interface BoundedResult {
  /** The child exited 0 before the deadline. */
  readonly success: boolean;
  /** The deadline passed; the tree was killed. */
  readonly timedOut: boolean;
  /** stdout then stderr, as far as the child got. */
  readonly output: string;
  /** stdout alone. */
  readonly stdout: string;
  /** stderr alone. */
  readonly stderr: string;
  /**
   * The child exited but a pipe was still open after {@linkcode BoundedOptions.drainMs}: another
   * process holds an inherited copy of its write end (see the module comment).
   */
  readonly pipesHeld: boolean;
  /** The child's pid, to name it when it stalls. */
  readonly pid: number;
  /** Its exit code (`-1` when it timed out). */
  readonly code: number;
  /** Its exit signal, or `null`. */
  readonly signal: Deno.Signal | null;
  /** stdout's raw bytes. */
  readonly stdoutBytes: Uint8Array<ArrayBuffer>;
  /** stderr's raw bytes. */
  readonly stderrBytes: Uint8Array<ArrayBuffer>;
  /**
   * When it timed out: the child's process tree as it stood at the deadline, before the kill
   * ({@linkcode processTree}); `""` otherwise.
   */
  readonly tree: string;
}

/** Options for {@linkcode runBounded}. */
export interface BoundedOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  /** Start from `env` alone instead of this process's environment plus `env`. */
  readonly clearEnv?: boolean;
  /** The deadline, in ms. */
  readonly timeoutMs: number;
  /** How long the pipes may stay open once the child has exited (default 10 s). */
  readonly drainMs?: number;
  /**
   * Called once at the deadline, with the child's pid, before its tree is listed and killed: what
   * the caller reads here (a trace the child writes) is still what the child was doing, not what
   * the kill made it write on the way out.
   */
  readonly onDeadline?: (pid: number) => void | Promise<void>;
}

/** Kill `pid` and every descendant. */
export async function killProcessTree(pid: number): Promise<void> {
  if (Deno.build.os === "windows") {
    await new Deno.Command("taskkill", {
      args: ["/PID", String(pid), "/T", "/F"],
      stdout: "null",
      stderr: "null",
    }).output().catch(() => {});
    // Where taskkill is refused (a restricted account), at least the child itself goes.
    try {
      Deno.kill(pid, "SIGKILL");
    } catch { /* already gone */ }
    return;
  }
  const kids = await new Deno.Command("pgrep", { args: ["-P", String(pid)], stdout: "piped" })
    .output()
    .then((o) => new TextDecoder().decode(o.stdout).trim().split(/\s+/).filter(Boolean))
    .catch(() => [] as string[]);
  // Stop the parent first so it cannot start another child while its tree is being walked.
  try {
    Deno.kill(pid, "SIGSTOP");
  } catch { /* already gone */ }
  for (const kid of kids) await killProcessTree(Number(kid));
  try {
    Deno.kill(pid, "SIGKILL");
  } catch { /* already gone */ }
}

/** How long {@linkcode processTree} may take before it gives up. */
const TREE_DEADLINE_MS = 30_000;

/**
 * How long the Windows listing may take once the OS snapshot is in hand
 * ({@linkcode windowsProcessSnapshot}): it only adds the command lines, so a host too loaded to
 * start PowerShell quickly falls back to the snapshot instead of holding the caller.
 */
const ENRICH_DEADLINE_MS = 5_000;

/** `sizeof(PROCESSENTRY32W)` on 64-bit Windows, and its fields' offsets. */
const ENTRY_SIZE = 568;
const ENTRY_PID = 8;
const ENTRY_THREADS = 28;
const ENTRY_PPID = 32;
const ENTRY_EXE = 44;
const ENTRY_EXE_CHARS = 260;

/**
 * One `PROCESSENTRY32W` (64-bit layout) as a {@linkcode processListCommand}-shaped row: pid, tab,
 * parent, tab, thread count, tab, executable name (the snapshot has no command lines).
 *
 * @param entry The struct's bytes.
 * @returns The row.
 */
export function toolhelpRow(entry: DataView): string {
  const pid = entry.getUint32(ENTRY_PID, true);
  const ppid = entry.getUint32(ENTRY_PPID, true);
  const threads = entry.getUint32(ENTRY_THREADS, true);
  let exe = "";
  for (let i = 0; i < ENTRY_EXE_CHARS; i++) {
    const unit = entry.getUint16(ENTRY_EXE + 2 * i, true);
    if (unit === 0) break;
    exe += String.fromCharCode(unit);
  }
  return `${pid}\t${ppid}\tthreads ${threads}\t${exe}`;
}

/**
 * Every process, from the OS's own snapshot (`CreateToolhelp32Snapshot` through FFI, in this
 * process): pid, parent, threads and executable name, one {@linkcode toolhelpRow} each. Nothing is
 * spawned, so a host too loaded to start PowerShell in time still answers. `null` off Windows,
 * without FFI permission, or when the call fails.
 */
function windowsProcessSnapshot(): string[] | null {
  if (Deno.build.os !== "windows") return null;
  try {
    if (Deno.permissions.querySync({ name: "ffi" }).state !== "granted") return null;
    const lib = Deno.dlopen("kernel32.dll", {
      CreateToolhelp32Snapshot: { parameters: ["u32", "u32"], result: "pointer" },
      Process32FirstW: { parameters: ["pointer", "buffer"], result: "i32" },
      Process32NextW: { parameters: ["pointer", "buffer"], result: "i32" },
      CloseHandle: { parameters: ["pointer"], result: "i32" },
    });
    try {
      const TH32CS_SNAPPROCESS = 0x2;
      const snap = lib.symbols.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      // INVALID_HANDLE_VALUE is -1: all bits set.
      if (snap === null || BigInt(Deno.UnsafePointer.value(snap)) === 0xffff_ffff_ffff_ffffn) {
        return null;
      }
      try {
        const entry = new Uint8Array(ENTRY_SIZE);
        const view = new DataView(entry.buffer);
        view.setUint32(0, ENTRY_SIZE, true); // dwSize
        const rows: string[] = [];
        for (
          let ok = lib.symbols.Process32FirstW(snap, entry);
          ok !== 0;
          ok = lib.symbols.Process32NextW(snap, entry)
        ) rows.push(toolhelpRow(view));
        return rows;
      } finally {
        lib.symbols.CloseHandle(snap);
      }
    } finally {
      lib.close();
    }
  } catch {
    return null;
  }
}

/**
 * {@linkcode processTree}'s rendering of the OS snapshot when the full listing could not be had:
 * the snapshot names executables, not command lines, so the root is matched by `expectCommand`'s
 * file name.
 *
 * @param rows The snapshot's rows ({@linkcode toolhelpRow}).
 * @param pid The root of the tree.
 * @param why Why the full listing is missing.
 * @param expectCommand What the root's command line must contain ({@linkcode renderTree}).
 * @returns The listing, under a `# ` note saying it lacks command lines.
 */
export function renderSnapshot(
  rows: readonly string[],
  pid: number,
  why: string,
  expectCommand?: string,
): string {
  const note = `# ${why}: the OS's process snapshot instead, command lines unavailable`;
  const exe = expectCommand?.split(/[\\/]/).pop();
  return renderTree([note, ...rows].join("\n"), pid, exe);
}

/** One process in a {@linkcode processTree} listing: its ids and the rest of its line. */
interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly line: string;
}

/**
 * The OS's process list, one {@linkcode ProcessRow} per process, as `[program, args]`. On Windows
 * where `Win32_Process` is refused (a non-admin remote session), the processes started since
 * `pid` stand in for its descendants, under a `# ` note saying so.
 */
function processListCommand(pid: number): [string, string[]] {
  if (Deno.build.os === "windows") {
    // Seconds of CPU (user + kernel) and the thread / handle counts tell a process spinning from
    // one blocked on a pipe, a lock or the network.
    const ps = "try { Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { " +
      '"$($_.ProcessId)`t$($_.ParentProcessId)`tstarted $($_.CreationDate)' +
      " cpu $([math]::Round(($_.UserModeTime + $_.KernelModeTime) / 1e7, 1))s" +
      ' threads $($_.ThreadCount) handles $($_.HandleCount)`t$($_.CommandLine)" } } catch { ' +
      `$root = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; ` +
      `"# Win32_Process refused; processes started since pid ${pid} instead, parents unknown"; ` +
      "if ($root) { Get-Process | Where-Object { $_.StartTime -ge $root.StartTime } | " +
      `ForEach-Object { "$($_.Id)\`t$(if ($_.Id -eq ${pid}) { 0 } else { ${pid} })\`t` +
      "started $($_.StartTime) cpu $([math]::Round($_.CPU, 1))s threads $($_.Threads.Count)" +
      ' handles $($_.HandleCount)`t$($_.Path)" } } }';
    return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]];
  }
  return ["ps", ["-A", "-o", "pid=,ppid=,etime=,time=,stat=,command="]];
}

/** Parse {@linkcode processListCommand}'s output: its rows, and its `# ` notes. */
function processRows(text: string): { rows: ProcessRow[]; notes: string[] } {
  const rows: ProcessRow[] = [];
  const notes: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("# ")) notes.push(raw.slice(2));
    const m = Deno.build.os === "windows"
      ? /^(\d+)\t(\d+)\t(.*)$/.exec(raw)
      : /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(raw);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), line: m[3].replace("\t", "  ") });
  }
  return { rows, notes };
}

/**
 * `pid` and every descendant, one line each (pid, parent, age or start time, CPU time, state,
 * command line), indented by depth: what a stalled child and its grandchildren (an esbuild
 * service, a `deno info`) were doing at the deadline. Never waits past `timeoutMs`: a listing that
 * doesn't come back in time is killed, and the reason is returned instead.
 *
 * @param pid The root of the tree.
 * @param timeoutMs How long the listing may take.
 * @param expectCommand What the root's command line must contain; another process holding the
 *   recycled id then reads as gone ({@linkcode renderTree}).
 * @returns The listing, or why there is none.
 */
export async function processTree(
  pid: number,
  timeoutMs = TREE_DEADLINE_MS,
  expectCommand?: string,
): Promise<string> {
  // Windows: the OS snapshot first, taken in this process as things stand now; PowerShell then
  // adds the command lines if it comes back in time.
  const snapshot = windowsProcessSnapshot();
  const budget = snapshot ? Math.min(timeoutMs, ENRICH_DEADLINE_MS) : timeoutMs;
  const without = (why: string) =>
    snapshot ? renderSnapshot(snapshot, pid, why, expectCommand) : `(no process list: ${why})`;
  const [program, args] = processListCommand(pid);
  let lister: Deno.ChildProcess;
  try {
    lister = new Deno.Command(program, { args, stdin: "null", stdout: "piped", stderr: "null" })
      .spawn();
  } catch (err) {
    return without(err instanceof Error ? err.message : String(err));
  }
  const out: Sink = { text: "", chunks: [] };
  const read = drain(lister.stdout, out);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((r) => timer = setTimeout(() => r("late"), budget));
  const ended = await Promise.race([lister.status, late]);
  clearTimeout(timer);
  if (ended === "late") {
    try {
      lister.kill("SIGKILL");
    } catch { /* exited meanwhile */ }
    await read.cancel();
    await within(lister.status, 5_000);
    return without(`${program} still running after ${budget} ms`);
  }
  // Exited: read what is in the pipe, but not past a short grace (see the module comment).
  await within(read.done, 5_000);
  await read.cancel();
  return renderTree(out.text, pid, expectCommand);
}

/**
 * {@linkcode processTree}'s rendering of a process listing. A row for `pid` whose command line
 * lacks `expectCommand` is another process that was handed the id after `pid` exited (ids are
 * recycled, and a loaded host starts processes constantly): it is not `pid`, nor are its children
 * `pid`'s descendants, so the tree reads as gone.
 *
 * @param text The process list's output.
 * @param pid The root of the tree.
 * @param expectCommand What the root's command line must contain to be the same process.
 * @returns The listing, or that `pid` and its descendants are gone.
 */
export function renderTree(text: string, pid: number, expectCommand?: string): string {
  const { rows, notes } = processRows(text);
  const lines: string[] = [...notes];
  const walk = (at: number, depth: number) => {
    if (depth > 32) return; // a pid reused as its own ancestor
    for (const row of rows) {
      if (row.ppid !== at || row.pid === at) continue;
      lines.push(`${"  ".repeat(depth)}${row.pid} (parent ${row.ppid})  ${row.line}`);
      walk(row.pid, depth + 1);
    }
  };
  const found = rows.find((r) => r.pid === pid);
  const root = found && (!expectCommand || found.line.includes(expectCommand)) ? found : undefined;
  if (root) {
    lines.push(`${pid}  ${root.line}`);
    walk(pid, 1);
  } else if (!found) walk(pid, 0); // Win32_Process refused: parents unknown, no root row
  return lines.length > notes.length
    ? lines.join("\n")
    : [...notes, `(pid ${pid} and its descendants are gone)`].join("\n");
}

/** What {@linkcode drain} has read so far. */
interface Sink {
  text: string;
  readonly chunks: Uint8Array[];
}

/** Read `stream` into `sink` until it closes; `cancel()` stops it without waiting for EOF. */
function drain(stream: ReadableStream<Uint8Array>, sink: Sink) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        sink.chunks.push(value);
        sink.text += decoder.decode(value, { stream: true });
      }
    } catch { /* cancelled */ }
  })();
  return { done, cancel: () => reader.cancel().catch(() => {}) };
}

/** The chunks in `sink`, joined. */
function joined(sink: Sink): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(sink.chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of sink.chunks) out.set(c, (at += c.length) - c.length);
  return out;
}

/** Resolve after `ms`, or as soon as `p` settles, leaving no timer behind. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise((r) => timer = setTimeout(r, ms))]).catch(() => {});
  clearTimeout(timer);
}

/**
 * Run `cmd args` with a deadline; never waits past it.
 *
 * @param cmd The executable.
 * @param args Its arguments.
 * @param options The working directory, extra environment and the deadline.
 * @returns Whether it succeeded, whether it timed out, and its output.
 */
export async function runBounded(
  cmd: string,
  args: string[],
  options: BoundedOptions,
): Promise<BoundedResult> {
  const child = new Deno.Command(cmd, {
    args,
    cwd: options.cwd,
    env: options.env,
    clearEnv: options.clearEnv,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const out: Sink = { text: "", chunks: [] };
  const err: Sink = { text: "", chunks: [] };
  const reads = [drain(child.stdout, out), drain(child.stderr, err)];
  let tree = "";
  const result = (
    status: Deno.CommandStatus | null,
    timedOut: boolean,
    pipesHeld: boolean,
  ): BoundedResult => ({
    success: status?.success ?? false,
    timedOut,
    pipesHeld,
    pid: child.pid,
    code: status?.code ?? -1,
    signal: status?.signal ?? null,
    output: out.text + err.text,
    stdout: out.text,
    stderr: err.text,
    stdoutBytes: joined(out),
    stderrBytes: joined(err),
    tree,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
  });
  const done = await Promise.race([child.status, deadline]);
  clearTimeout(timer);
  if (done !== "timeout") {
    // Exited: what it wrote is in the pipes. Read it, but not past the grace: a process another
    // thread spawned meanwhile may hold an inherited write end for as long as it lives.
    let grace: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.all(reads.map((r) => r.done)).then(() => true),
      new Promise<false>((resolve) =>
        grace = setTimeout(() => resolve(false), options.drainMs ?? 10_000)
      ),
    ]);
    clearTimeout(grace);
    if (!drained) await Promise.all(reads.map((r) => r.cancel()));
    return result(done, false, !drained);
  }
  // What the tree was doing, before it is killed: the caller's own snapshot, then the process
  // that never finished, by name.
  await options.onDeadline?.(child.pid);
  tree = await processTree(child.pid, undefined, cmd);
  await killProcessTree(child.pid);
  // A grandchild the kill could not reach may still hold the pipes: stop reading, don't wait.
  await Promise.all(reads.map((r) => r.cancel()));
  await within(child.status, 5_000);
  return result(null, true, false);
}

/** The deadline {@linkcode boundedOutput} uses unless told otherwise: 10 minutes, a failure bound for one CLI verb on a loaded runner. */
const OUTPUT_DEADLINE_MS = 600_000;

/** {@linkcode boundedOutput}'s options: `Deno.CommandOptions` with piped output and no stdin. */
export type BoundedOutputOptions =
  & Pick<Deno.CommandOptions, "args" | "cwd" | "env" | "clearEnv">
  & {
    /** The deadline, in ms (default {@linkcode OUTPUT_DEADLINE_MS}). */
    readonly timeoutMs?: number;
    /** How long the pipes may stay open once the child has exited. */
    readonly drainMs?: number;
  };

/**
 * `new Deno.Command(cmd, options).output()` with a deadline: the same `Deno.CommandOutput`
 * (stdout and stderr piped, stdin null), but a child still running at the deadline has its
 * whole tree killed and the call throws, naming the command, its pid and what it printed, where
 * `output()` would wait until the CI job's own timeout.
 *
 * @param cmd The executable.
 * @param options Its arguments, working directory, environment and the deadline.
 * @returns The child's output once it exits.
 */
export async function boundedOutput(
  cmd: string | URL,
  options: BoundedOutputOptions = {},
): Promise<Deno.CommandOutput> {
  const timeoutMs = options.timeoutMs ?? OUTPUT_DEADLINE_MS;
  const program = cmd instanceof URL ? fromFileUrl(cmd) : cmd;
  const args = options.args ?? [];
  const r = await runBounded(program, args, {
    cwd: options.cwd instanceof URL ? fromFileUrl(options.cwd) : options.cwd,
    env: options.env,
    clearEnv: options.clearEnv,
    timeoutMs,
    drainMs: options.drainMs,
  });
  if (r.timedOut) {
    throw new Error(
      `${[program, ...args].join(" ")} (pid ${r.pid}) still running after ${timeoutMs} ms; ` +
        `its tree was killed. It printed:\n${r.stdout}\n${r.stderr}\n` +
        `Its process tree at the deadline:\n${r.tree}`,
    );
  }
  return {
    code: r.code,
    success: r.success,
    signal: r.signal,
    stdout: r.stdoutBytes,
    stderr: r.stderrBytes,
  };
}
