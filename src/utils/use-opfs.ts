/**
 * OPFS React hooks — read, write, and *live-observe* the Origin Private File
 * System from a component. Built on {@linkcode useFileSystemObserver}: a
 * directory listing and a file's contents re-read themselves when the underlying
 * storage changes.
 *
 * - {@linkcode useOPFSRoot} — the OPFS root directory handle.
 * - {@linkcode useDirectory} — a directory's entries, auto-refreshed on change.
 * - {@linkcode useFile} — a file's contents (text / JSON / bytes) plus `write` and
 *   `remove`, auto-refreshed on change.
 *
 * All three are client-only and a graceful no-op during SSR or where OPFS is
 * unavailable (`isSupported` reports which). A path argument (`"a/b/c.json"`) is
 * resolved under the OPFS root; a handle argument is used directly, so a
 * user-picked File System Access directory works too.
 *
 * @module
 */

import { useCallback, useEffect, useRef, useState } from "../runtime/hooks.ts";
import { useFileSystemObserver } from "./use-file-system-observer.ts";
import { opfsSupported, resolveDir, resolveFile } from "./opfs-paths.ts";

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** Read a directory's immediate entries, sorted by name. */
async function readEntries(dir: FileSystemDirectoryHandle): Promise<DirectoryEntry[]> {
  const out: DirectoryEntry[] = [];
  for await (const [name, handle] of dir.entries()) {
    out.push({ name, kind: handle.kind, handle });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Run an async `read` and pipe its outcome into component state, discarding the
 * result if the effect was cleaned up meanwhile. Returns the effect's cleanup.
 * Shared by {@linkcode useDirectory} and {@linkcode useFile}.
 */
function runRead<T>(
  read: () => Promise<T>,
  onData: (value: T) => void,
  setError: (error: Error | null) => void,
  setLoading: (loading: boolean) => void,
): () => void {
  let cancelled = false;
  setLoading(true);
  read().then(
    (value) => {
      if (cancelled) return;
      onData(value);
      setError(null);
      setLoading(false);
    },
    (err: unknown) => {
      if (cancelled) return;
      setError(toError(err));
      setLoading(false);
    },
  );
  return () => {
    cancelled = true;
  };
}

// ---- useOPFSRoot -----------------------------------------------------------

/** The result of {@linkcode useOPFSRoot}. */
export interface UseOPFSRootResult {
  /** The OPFS root directory handle, or `null` until it resolves (or when unsupported). */
  readonly root: FileSystemDirectoryHandle | null;
  /** Whether OPFS is available (client + browser support). */
  readonly isSupported: boolean;
  /** The error from acquiring the root, or `null`. */
  readonly error: Error | null;
}

/**
 * Acquire the OPFS root directory handle (`navigator.storage.getDirectory()`).
 *
 * @returns `{ root, isSupported, error }` — `root` is `null` until it resolves.
 */
export function useOPFSRoot(): UseOPFSRootResult {
  const isSupported = opfsSupported();
  const [root, setRoot] = useState<FileSystemDirectoryHandle | null>(null);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!isSupported) return;
    let cancelled = false;
    navigator.storage.getDirectory().then(
      (dir) => void (cancelled || setRoot(dir)),
      (err) => void (cancelled || setError(toError(err))),
    );
    return () => {
      cancelled = true;
    };
  }, [isSupported]);

  return { root, isSupported, error };
}

// ---- useDirectory ----------------------------------------------------------

/** One entry of a directory listing. */
export interface DirectoryEntry {
  /** The entry's name within its directory. */
  readonly name: string;
  /** Whether it is a file or a subdirectory. */
  readonly kind: "file" | "directory";
  /** The entry's handle. */
  readonly handle: FileSystemFileHandle | FileSystemDirectoryHandle;
}

/** Options for {@linkcode useDirectory}. */
export interface UseDirectoryOptions {
  /** Observe the whole subtree, so a change deep inside also refreshes the listing. */
  readonly recursive?: boolean;
}

/** The result of {@linkcode useDirectory}. */
export interface UseDirectoryResult {
  /** The directory's immediate entries, sorted by name. */
  readonly entries: DirectoryEntry[];
  /** Whether OPFS is available (client + browser support). */
  readonly isSupported: boolean;
  /** Whether a read is in flight. */
  readonly loading: boolean;
  /** The last read/resolve error, or `null`. */
  readonly error: Error | null;
  /** Re-read the listing now (in addition to the automatic refresh on change). */
  readonly refresh: () => void;
}

/**
 * List a directory's entries and keep the listing live: it re-reads whenever the
 * File System Observer reports a change (when that API is available).
 *
 * @param pathOrHandle - A path under the OPFS root (`"photos/2026"`) or a
 * `FileSystemDirectoryHandle` to read directly.
 * @param options - `{ recursive }` to also refresh on deep changes.
 * @returns `{ entries, isSupported, loading, error, refresh }`.
 */
export function useDirectory(
  pathOrHandle: string | FileSystemDirectoryHandle,
  options?: UseDirectoryOptions,
): UseDirectoryResult {
  const isSupported = opfsSupported();
  const path = typeof pathOrHandle === "string" ? pathOrHandle : null;
  const givenHandle = typeof pathOrHandle === "string" ? null : pathOrHandle;

  const [dir, setDir] = useState<FileSystemDirectoryHandle | null>(givenHandle);
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [loading, setLoading] = useState(isSupported && !givenHandle);
  const [error, setError] = useState<Error | null>(null);
  const [tick, setTick] = useState(0);
  const [resolveTick, setResolveTick] = useState(0);
  const dirRef = useRef<FileSystemDirectoryHandle | null>(dir);
  dirRef.current = dir;
  const refresh = useCallback(() => {
    if (!dirRef.current && path != null) setResolveTick((t) => t + 1);
    setTick((t) => t + 1);
  }, [path]);

  // Resolve a path to a handle (a handle is used directly). Reset stale state on target change.
  useEffect(() => {
    setError(null);
    if (givenHandle) {
      setDir(givenHandle);
      setEntries([]);
      setLoading(true);
      return;
    }
    setDir(null);
    setEntries([]);
    if (path == null || !isSupported) {
      setLoading(false);
      return;
    }
    setLoading(true);
    let cancelled = false;
    navigator.storage.getDirectory()
      .then((root) => resolveDir(root, path, false))
      .then(
        (resolved) => void (cancelled || setDir(resolved)),
        (err) => {
          if (cancelled) return;
          setDir(null);
          setEntries([]);
          setError(toError(err));
          setLoading(false);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [path, givenHandle, isSupported, resolveTick]);

  // Read entries when the handle changes or a refresh ticks.
  useEffect(() => {
    if (!dir) return;
    return runRead(() => readEntries(dir), setEntries, setError, setLoading);
  }, [dir, tick]);

  useFileSystemObserver(dir, refresh, { recursive: options?.recursive });

  return { entries, isSupported, loading, error, refresh };
}

// ---- useFile ---------------------------------------------------------------

/** How {@linkcode useFile} decodes the file's contents. */
export type FileAs = "text" | "arrayBuffer" | "json";

/** Options for {@linkcode useFile}. */
export interface UseFileOptions {
  /** Decode as `"text"` (default), `"arrayBuffer"`, or `"json"` (parsed). */
  readonly as?: FileAs;
  /** Create the file (and parent directories) if missing, instead of erroring. */
  readonly create?: boolean;
}

/** The result of {@linkcode useFile}. `T` is the decoded `data` type. */
export interface UseFileResult<T> {
  /** The decoded contents, or `null` until read (or when the file is absent). */
  readonly data: T | null;
  /** Whether OPFS is available (client + browser support). */
  readonly isSupported: boolean;
  /** Whether a read is in flight. */
  readonly loading: boolean;
  /** The last read/write/remove error, or `null`. */
  readonly error: Error | null;
  /** Overwrite the file (creating it and parent dirs as needed), then refresh. */
  readonly write: (contents: FileSystemWriteChunkType) => Promise<void>;
  /** Delete the file from its parent directory, then refresh. Needs a path (not a bare handle). */
  readonly remove: () => Promise<void>;
  /** Re-read now (in addition to the automatic refresh on change). */
  readonly refresh: () => void;
}

async function readFileAs(handle: FileSystemFileHandle, as: FileAs): Promise<unknown> {
  const file = await handle.getFile();
  if (as === "arrayBuffer") return await file.arrayBuffer();
  const text = await file.text();
  return as === "json" ? JSON.parse(text) : text;
}

/**
 * The writable target for {@linkcode useFile}'s `write` (creating along the path). Returns the
 * handle plus its parent/name when resolved from a path, so `write` can adopt the freshly
 * created handle (and know its parent for a later `remove`); a bare handle has no parent.
 */
async function writableTarget(
  path: string | null,
  givenHandle: FileSystemFileHandle | null,
): Promise<
  { handle: FileSystemFileHandle; parent: FileSystemDirectoryHandle | null; name: string | null }
> {
  if (path == null) return { handle: givenHandle!, parent: null, name: null };
  const { handle, parent, name } = await resolveFile(
    await navigator.storage.getDirectory(),
    path,
    true,
  );
  return { handle, parent, name };
}

/** The parent + name needed to remove {@linkcode useFile}'s target, or `null` if unknown. */
async function removalTarget(
  cached: { parent: FileSystemDirectoryHandle; name: string } | null,
  path: string | null,
): Promise<{ parent: FileSystemDirectoryHandle; name: string } | null> {
  if (cached) return cached;
  if (path == null) return null;
  const { parent, name } = await resolveFile(await navigator.storage.getDirectory(), path, false);
  return { parent, name };
}

/** Normalized {@linkcode useFile} arguments. */
interface FileArgs {
  readonly as: FileAs;
  readonly create: boolean;
  readonly path: string | null;
  readonly givenHandle: FileSystemFileHandle | null;
}

/** Split `useFile`'s `pathOrHandle` + options into a path vs. a direct handle. */
function fileArgs(
  pathOrHandle: string | FileSystemFileHandle,
  options?: UseFileOptions,
): FileArgs {
  const isPath = typeof pathOrHandle === "string";
  return {
    as: options?.as ?? "text",
    create: options?.create ?? false,
    path: isPath ? pathOrHandle : null,
    givenHandle: isPath ? null : pathOrHandle,
  };
}

/**
 * Read a file's contents and keep them live: they re-read whenever the File
 * System Observer reports a change. Also returns `write` and `remove`.
 *
 * @param pathOrHandle - A path under the OPFS root (`"notes/todo.json"`) or a
 * `FileSystemFileHandle` to read directly (`remove` then needs a path).
 * @param options - `{ as, create }` — decode mode and whether to create on write.
 * @returns `{ data, isSupported, loading, error, write, remove, refresh }`.
 */
export function useFile(
  pathOrHandle: string | FileSystemFileHandle,
  options?: { as?: "text"; create?: boolean },
): UseFileResult<string>;
/** Read the file as an `ArrayBuffer`. See the primary overload for details. */
export function useFile(
  pathOrHandle: string | FileSystemFileHandle,
  options: { as: "arrayBuffer"; create?: boolean },
): UseFileResult<ArrayBuffer>;
/** Read and `JSON.parse` the file as `T`. See the primary overload for details. */
export function useFile<T = unknown>(
  pathOrHandle: string | FileSystemFileHandle,
  options: { as: "json"; create?: boolean },
): UseFileResult<T>;
export function useFile(
  pathOrHandle: string | FileSystemFileHandle,
  options?: UseFileOptions,
): UseFileResult<unknown> {
  const isSupported = opfsSupported();
  const { as, create, path, givenHandle } = fileArgs(pathOrHandle, options);

  const [handle, setHandle] = useState<FileSystemFileHandle | null>(givenHandle);
  const [data, setData] = useState<unknown>(null);
  const [loading, setLoading] = useState(isSupported);
  const [error, setError] = useState<Error | null>(null);
  const [tick, setTick] = useState(0);
  const [resolveTick, setResolveTick] = useState(0);
  const handleRef = useRef<FileSystemFileHandle | null>(handle);
  handleRef.current = handle;

  // The parent directory is needed for `remove`; only known when a path is given.
  // Track target identity & epoch synchronously so switching paths/handles can never delete
  // the previous file or let an in-flight write/remove overwrite newer target state.
  const parentRef = useRef<{ parent: FileSystemDirectoryHandle; name: string } | null>(null);
  const epochRef = useRef(0);
  const targetRef = useRef<string | FileSystemFileHandle>(pathOrHandle);
  if (targetRef.current !== pathOrHandle) {
    targetRef.current = pathOrHandle;
    parentRef.current = null;
    epochRef.current++;
  }

  const refresh = useCallback(() => {
    if (!handleRef.current && path != null) setResolveTick((t) => t + 1);
    setTick((t) => t + 1);
  }, [path]);

  // Resolve a path to a file handle (a handle is used directly).
  useEffect(() => {
    parentRef.current = null;
    setError(null);
    if (givenHandle) {
      setHandle(givenHandle);
      setData(null);
      setLoading(true);
      return;
    }
    setHandle(null);
    setData(null);
    if (path == null || !isSupported) {
      setLoading(false);
      return;
    }
    setLoading(true);
    let cancelled = false;
    const opEpoch = epochRef.current;
    navigator.storage.getDirectory()
      .then((root) => resolveFile(root, path, create))
      .then(
        (resolved) => {
          if (cancelled || epochRef.current !== opEpoch) return;
          parentRef.current = { parent: resolved.parent, name: resolved.name };
          setHandle(resolved.handle);
        },
        (err) => {
          if (cancelled || epochRef.current !== opEpoch) return;
          parentRef.current = null;
          setHandle(null);
          setData(null);
          setError(toError(err));
          setLoading(false);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [path, givenHandle, isSupported, create, resolveTick]);

  // Read when the handle changes or a refresh ticks.
  useEffect(() => {
    if (!handle) return;
    return runRead(() => readFileAs(handle, as), setData, setError, setLoading);
  }, [handle, as, tick]);

  useFileSystemObserver(handle, refresh);

  const write = useCallback(async (contents: FileSystemWriteChunkType) => {
    const opEpoch = epochRef.current;
    try {
      const target = await writableTarget(path, givenHandle);
      const writable = await target.handle.createWritable();
      try {
        await writable.write(contents);
        await writable.close();
      } catch (writeErr) {
        await (writable as { abort?: (r?: unknown) => Promise<void> }).abort?.(writeErr)
          .catch(() => {});
        throw writeErr;
      }
      if (epochRef.current !== opEpoch) return;
      // Adopt the (possibly just-created) handle so a write to a not-yet-existent file starts
      // reading it — with default `create:false` the resolve effect never produced a handle.
      if (target.parent && target.name) {
        parentRef.current = { parent: target.parent, name: target.name };
      } else {
        parentRef.current = null;
      }
      setHandle(target.handle);
      setTick((t) => t + 1);
    } catch (err) {
      if (epochRef.current === opEpoch) setError(toError(err));
      throw err;
    }
  }, [path, givenHandle]);

  const remove = useCallback(async () => {
    const opEpoch = epochRef.current;
    const cached = path == null ? null : parentRef.current;
    const meta = await removalTarget(cached, path);
    if (!meta) {
      throw new Error("useFile: remove() needs a path (a bare file handle has no parent).");
    }
    try {
      await meta.parent.removeEntry(meta.name);
      if (epochRef.current !== opEpoch) return;
      parentRef.current = null;
      // The file is gone — clear the contents and detach the handle, so the observer/read don't
      // fire on a now-dead handle and resurrect a spurious NotFound error.
      setData(null);
      setError(null);
      setHandle(null);
    } catch (err) {
      if (epochRef.current === opEpoch) setError(toError(err));
      throw err;
    }
  }, [path]);

  return { data, isSupported, loading, error, write, remove, refresh };
}
