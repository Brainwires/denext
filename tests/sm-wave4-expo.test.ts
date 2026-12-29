// Wave 4 state-machine regression tests for src/expo/*:
// - E1: AudioPlayer (PlayerPhase, stale #load(), seekTo clearing ended) & AudioRecorder
//       (RecorderPhase, double prepareToRecordAsync, unmount/error mic cleanup).
// - E2: VideoPlayer / VideoView (VideoBackend exclusivity, stale #load()).
// - E3: internal/fs.ts (per-URI version checks on async queue & read completions).
// - E4: sqlite.ts (SQLiteProvider unmount handle leak, withExclusiveTransactionAsync lock
//       invalidation after commit/rollback).
// - E5: speech.ts (numeric utterance IDs & stopGeneration), notifications.ts + common.ts
//       (setNotificationHandler starting native feed via Emitter.retain), widgets.ts
//       (ActivityState push-token buffering & #refresh() race guards).
// - E6: camera.ts (recorder.start throw timer cleanup & ScannerView reset), image.ts
//       (refcounted blob: URLs), auth-session.ts (PkceState dedupe), auth-session-google.ts
//       (no re-exchange of consumed code), web-browser.ts (REDIRECT_KEY cleanup on cancel/error).

import { assert, assertEquals, assertMatch, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { AudioPlayer, AudioRecorder } from "../src/expo/audio.ts";
import * as Video from "../src/expo/video.ts";
import * as FS from "../packages/expo/internal/fs.ts";
import * as SQLite from "../src/expo/sqlite.ts";
import * as Speech from "../src/expo/speech.ts";
import * as Notifications from "../src/expo/notifications.ts";
import { createEmitter } from "../packages/expo/internal/common.ts";
import * as Widgets from "../src/expo/widgets.ts";
import { CameraView, type CameraViewHandle } from "../src/expo/camera.ts";
import { Image } from "../src/expo/image.ts";
import * as AuthSession from "../src/expo/auth-session.ts";
import * as Google from "../src/expo/auth-session-google.ts";
import * as WebBrowser from "../src/expo/web-browser.ts";
import { resetSqliteForTesting } from "@denext/mobile/sqlite";
import { pageTracker, type TrackerEnv } from "../packages/mobile/native-view-tracker.ts";
import { PARK_MS } from "../packages/mobile/native-view-park.ts";
import {
  type Any,
  fakePlugin,
  inShell,
  mount,
  nativeIn,
  passiveSettled,
  settle,
  withGlobals,
} from "./helpers/mobile-fakes.ts";
import { makeDom } from "./helpers/dom.ts";
import { waitFor } from "./helpers/wait-for.ts";

/** Let queued microtasks, timers, and reconciler effects run. */
async function tick(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
}

/** A deferred promise helper for deterministic race ordering. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---- E1: expo-audio (AudioPlayer & AudioRecorder) -------------------------------------------

Deno.test("E1 expo-audio: AudioPlayer seekTo clears ended and stale #load() is discarded", async () => {
  class FakeAudio {
    static made: FakeAudio[] = [];
    paused = true;
    ended = false;
    currentTime = 0;
    duration = 120;
    playbackRate = 1;
    readyState = 4;
    muted = false;
    loop = false;
    volume = 1;
    preload = "";
    src = "";
    private listeners = new Map<string, Set<() => void>>();
    constructor() {
      FakeAudio.made.push(this);
    }
    addEventListener(type: string, fn: () => void): void {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    fire(type: string): void {
      for (const fn of this.listeners.get(type) ?? []) fn();
    }
    play(): Promise<void> {
      this.paused = false;
      this.fire("play");
      return Promise.resolve();
    }
    pause(): void {
      this.paused = true;
      this.fire("pause");
    }
    removeAttribute(attr: string): void {
      if (attr === "src") this.src = "";
    }
  }

  const readGate = deferred<{ data: string }>();
  const fsPlugin = {
    writeFile: () => Promise.resolve({ uri: "a.mp3" }),
    readFile: () => readGate.promise,
    deleteFile: () => Promise.resolve(),
  };

  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    const u = `blob:audio-${createdUrls.length + 1}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => void revokedUrls.push(u);

  FS.resetFileSystemForTesting();
  try {
    await inShell("ios", { Filesystem: fsPlugin }, async () => {
      // Seed an indexed local file that is NOT in the content cache so displayUrl awaits readFile.
      const storage = new Map<string, string>();
      storage.set(
        "denext-expo-file-system",
        JSON.stringify([["file:///documents/slow.mp3", { dir: false, size: 3, mtime: 1 }]]),
      );
      await withGlobals({
        Audio: FakeAudio,
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => void storage.set(k, v),
          removeItem: (k: string) => void storage.delete(k),
        },
      }, async () => {
        const player = new AudioPlayer("https://cdn.test/track.mp3");
        const statuses: string[] = [];
        player.addListener("playbackStatusUpdate", (s) => statuses.push(s.playbackState));
        const el = FakeAudio.made[0];
        el.fire("ended");
        assertEquals(player.currentStatus.didJustFinish, true);
        assertEquals(player.currentStatus.playbackState, "ended");

        // seekTo clears ended state and notifies listeners.
        await player.seekTo(15);
        assertEquals(el.currentTime, 15);
        assertEquals(player.currentStatus.didJustFinish, false);
        assertEquals(player.currentStatus.playbackState, "ready");
        assertEquals(statuses.at(-1), "ready");

        // Stale #load() race: start slow local load, then replace with remote URL before it settles.
        player.replace("file:///documents/slow.mp3");
        player.replace("https://cdn.test/newer.mp3");
        assertEquals(el.src, "https://cdn.test/newer.mp3");

        // Resolve the slow local read now: its blob URL must be revoked immediately, NOT overwrite src.
        readGate.resolve({ data: btoa("abc") });
        await settle();
        assertEquals(el.src, "https://cdn.test/newer.mp3");
        assertEquals(revokedUrls, ["blob:audio-1"]);

        player.remove();
      });
    });
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    FS.resetFileSystemForTesting();
  }
});

Deno.test("E1 expo-audio: AudioRecorder guards double prepare, unmount race, and error cleanup", async () => {
  const stoppedTracks: string[] = [];
  const closedContexts: number[] = [];
  let ctxId = 0;

  function makeStream(label: string) {
    return {
      getTracks: () => [{ stop: () => void stoppedTracks.push(label) }],
    };
  }

  class FakeAudioContext {
    id = ++ctxId;
    createAnalyser() {
      return { fftSize: 1024, getFloatTimeDomainData: () => {} };
    }
    createMediaStreamSource() {
      return { connect: () => {} };
    }
    close() {
      closedContexts.push(this.id);
      return Promise.resolve();
    }
  }

  let failRecorderCtor = false;
  let lastRecorder: Any = null;
  class FakeMediaRecorder {
    static isTypeSupported = () => true;
    state = "inactive";
    mimeType = "audio/webm";
    ondataavailable: ((e: Any) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(public stream: unknown) {
      if (failRecorderCtor) throw new Error("codec unsupported");
      lastRecorder = this;
    }
    start() {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.onstop?.();
    }
  }

  const g1 = deferred<unknown>();
  const g2 = deferred<unknown>();
  const g3 = deferred<unknown>();
  const g4 = deferred<unknown>();
  const streams = [g1.promise, g2.promise, g3.promise, g4.promise];
  let callIdx = 0;

  await withGlobals({
    AudioContext: FakeAudioContext,
    MediaRecorder: FakeMediaRecorder,
    navigator: {
      mediaDevices: {
        getUserMedia: () => streams[callIdx++],
      },
    },
  }, async () => {
    const reports: Array<{ isFinished: boolean; hasError: boolean; error: string | null }> = [];
    const rec = new AudioRecorder(
      { isMeteringEnabled: true },
      (s) => reports.push({ isFinished: s.isFinished, hasError: s.hasError, error: s.error }),
    );

    // 1. Double concurrent prepareToRecordAsync: superseded first stream must be stopped.
    const p1 = rec.prepareToRecordAsync();
    const p2 = rec.prepareToRecordAsync();
    g1.resolve(makeStream("stale-1"));
    g2.resolve(makeStream("active-2"));
    await Promise.all([p1, p2]);
    assertEquals(stoppedTracks, ["stale-1"]);
    assertEquals(rec.getStatus().canRecord, true);

    // 2. Fatal onerror (recorder transitions to inactive) releases mic + AudioContext and reports error.
    rec.record();
    assertEquals(rec.isRecording, true);
    lastRecorder.state = "inactive";
    lastRecorder.onerror();
    assertEquals(rec.isRecording, false);
    assertEquals(rec.getStatus().canRecord, false);
    assertEquals(stoppedTracks, ["stale-1", "active-2"]);
    assertEquals(closedContexts, [1]);
    assertEquals(reports, [{ isFinished: false, hasError: true, error: "recording failed" }]);

    // 3. Constructor error in prepareToRecordAsync cleans up the newly acquired stream.
    failRecorderCtor = true;
    g3.resolve(makeStream("ctor-fail-3"));
    await assertRejects(() => rec.prepareToRecordAsync(), Error, "codec unsupported");
    assertEquals(stoppedTracks, ["stale-1", "active-2", "ctor-fail-3"]);
    failRecorderCtor = false;

    // 4. release() while prepareToRecordAsync is awaiting getUserMedia stops the late stream.
    const p4 = rec.prepareToRecordAsync();
    rec.release();
    g4.resolve(makeStream("unmounted-4"));
    await p4;
    assertEquals(stoppedTracks, ["stale-1", "active-2", "ctor-fail-3", "unmounted-4"]);
  });
});

// ---- E2: expo-video (VideoBackend exclusivity & stale #load()) ------------------------------

Deno.test("E2 expo-video: stale #load() is discarded and native AVPlayer tears down/excludes web <video>", async () => {
  const { doc, container } = makeDom();
  const origCreateEl = doc.createElement.bind(doc);
  const videos: Any[] = [];
  doc.createElement = (tag: string) => {
    const el = origCreateEl(tag) as Any;
    if (tag.toLowerCase() === "video") {
      el.paused = true;
      el.ended = false;
      el.loop = false;
      el.muted = false;
      el.volume = 1;
      el.playbackRate = 1;
      el.currentTime = 0;
      el.duration = 60;
      el.buffered = { length: 0, end: () => 0 };
      el.play = () => {
        el.paused = false;
        el.dispatch("play");
        return Promise.resolve();
      };
      el.pause = () => {
        el.paused = true;
        el.dispatch("pause");
      };
      el.removed = false;
      const origRemove = el.remove.bind(el);
      el.remove = () => {
        el.removed = true;
        origRemove();
      };
      videos.push(el);
    }
    return el;
  };

  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => {
    const u = `blob:vid-${createdUrls.length + 1}`;
    createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => void revokedUrls.push(u);

  const readGate = deferred<{ data: string }>();
  const fsPlugin = {
    writeFile: () => Promise.resolve({ uri: "slow.mp4" }),
    readFile: () => readGate.promise,
    deleteFile: () => Promise.resolve(),
  };

  FS.resetFileSystemForTesting();
  try {
    const storage = new Map<string, string>();
    storage.set(
      "denext-expo-file-system",
      JSON.stringify([["file:///documents/slow.mp4", { dir: false, size: 4, mtime: 1 }]]),
    );

    // Part 1: Stale #load() generation on web backend.
    await inShell("ios", { Filesystem: fsPlugin }, async () => {
      await withGlobals({
        document: doc,
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => void storage.set(k, v),
          removeItem: (k: string) => void storage.delete(k),
        },
      }, async () => {
        const player = Video.createVideoPlayer("https://cdn.test/a.mp4");
        const v = player.element as Any;
        const slow = player.replaceAsync("file:///documents/slow.mp4");
        const newer = player.replaceAsync("https://cdn.test/b.mp4");
        await newer;
        assertEquals(v.src, "https://cdn.test/b.mp4");
        readGate.resolve({ data: btoa("abcd") });
        await slow;
        assertEquals(v.src, "https://cdn.test/b.mp4", "stale load must not overwrite newer src");
        assertEquals(revokedUrls, ["blob:vid-1"], "stale blob URL must be revoked");
        player.release();
      });
    });

    // Part 2: Native backend tears down web <video> and never spawns/runs <video> alongside AVPlayer.
    const nvPlugin = fakePlugin(["types", "create", "update", "setProps", "command", "destroy"], {
      types: { types: ["video"] },
      create: { placement: "under" },
      update: undefined,
      setProps: undefined,
      command: undefined,
      destroy: undefined,
    });
    videos.length = 0;
    await inShell("ios", { DenextNativeViews: nvPlugin.plugin }, async () => {
      pageTracker(nvPlugin.plugin as Any, {
        now: () => 0,
        raf: () => 0,
        caf: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        viewport: () => ({ x: 0, y: 0, width: 400, height: 800 }),
        visualViewport: () => undefined,
        styleOf: () => ({}),
        hitTest: () => [null],
        dpr: () => 3,
        pageScroll: () => ({ x: 0, y: 0, width: 400, height: 800 }),
        nativeFollows: () => false,
        listen: () => () => {},
        observeResize: () => () => {},
      } as TrackerEnv);
      await withGlobals({ document: doc }, async () => {
        const player = Video.createVideoPlayer("https://cdn.test/one.mp4");
        // Start playing on web before native slot attaches.
        player.play();
        assertEquals(videos.length, 1);
        const initialWebVideo = videos[0];
        assertEquals(initialWebVideo.paused, false);

        const playingEvents: boolean[] = [];
        player.addListener("playingChange", (e) => playingEvents.push(e.isPlaying));

        setDocument(doc as Any);
        const root = createRoot(container as Any);
        root.render(h(Video.VideoView as Any, { player }));
        flushSync();
        await nativeIn(container);
        await tick();
        // Native view is now attached: initial web <video> must be paused, src cleared, removed,
        // and its pause event must NOT have emitted a spurious playingChange: false.
        assertEquals(initialWebVideo.paused, true);
        assertEquals(initialWebVideo.getAttribute("src"), null);
        assertEquals(initialWebVideo.removed, true);
        assertEquals(playingEvents, []);

        const videosAfterNative = videos.length;
        // Calling replaceAsync, play, pause, currentTime, volume, playbackRate while native
        // must NOT create or start any web <video> element!
        await player.replaceAsync("https://cdn.test/two.mp4");
        player.volume = 0.4;
        player.playbackRate = 1.5;
        player.currentTime = 10;
        player.play();
        player.pause();
        assertEquals(videos.length, videosAfterNative, "no new web <video> while native");

        // Any stale event fired on the retired web <video> is ignored.
        initialWebVideo.dispatch("play");
        assertEquals(playingEvents, []);

        root.unmount();
        await passiveSettled();
        player.release();
        // Let the native-view park timer expire cleanly before Deno's leak sanitizer checks.
        await new Promise((r) => setTimeout(r, PARK_MS + 30));
      });
    });
  } finally {
    URL.createObjectURL = origCreateUrl;
    URL.revokeObjectURL = origRevokeUrl;
    FS.resetFileSystemForTesting();
  }
});

// ---- E3: internal/fs.ts (per-URI version checks) --------------------------------------------

Deno.test("E3 internal/fs: stale async completions do not clobber newer writes or deletes", async () => {
  const disk = new Map<string, string>();
  let slowReadGate: ReturnType<typeof deferred<{ data: string }>> | null = null;
  let slowReadPath = "";
  const fsPlugin = {
    writeFile: ({ path, data }: { path: string; data: string }) => {
      disk.set(path, data);
      return Promise.resolve({ uri: path });
    },
    readFile: ({ path }: { path: string }) => {
      if (slowReadGate && path === slowReadPath) {
        const g = slowReadGate;
        slowReadGate = null;
        return g.promise;
      }
      return Promise.resolve({ data: disk.get(path) ?? "" });
    },
    deleteFile: ({ path }: { path: string }) => {
      disk.delete(path);
      return Promise.resolve();
    },
  };

  FS.resetFileSystemForTesting();
  const storage = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };

  try {
    await inShell("ios", { Filesystem: fsPlugin }, async () => {
      await withGlobals({ localStorage: fakeLocalStorage }, async () => {
        // 1. deferredWrite (copy from uncached source) superseded by writeBytes on target.
        disk.set("src.txt", btoa("OLD"));
        storage.set(
          "denext-expo-file-system",
          JSON.stringify([["file:///documents/src.txt", { dir: false, size: 3, mtime: 1 }]]),
        );
        FS.resetFileSystemForTesting();

        slowReadPath = "src.txt";
        const copyGate = deferred<{ data: string }>();
        slowReadGate = copyGate;
        FS.copy("file:///documents/src.txt", "file:///documents/dst.txt");
        // Synchronously overwrite dst while copy's readBacking is still pending.
        await FS.writeBytes("file:///documents/dst.txt", new TextEncoder().encode("NEW"));
        copyGate.resolve({ data: btoa("OLD") });
        await FS.settled();
        assertEquals(new TextDecoder().decode(FS.cached("file:///documents/dst.txt")), "NEW");
        assertEquals(atob(disk.get("dst.txt")!), "NEW");

        // 2. copyExternal superseded by remove(target) must not resurrect the deleted file.
        const fetchGate = deferred<Response>();
        await withGlobals({ fetch: () => fetchGate.promise }, async () => {
          FS.copy("https://cdn.test/file.bin", "file:///documents/ext.txt");
          FS.remove("file:///documents/ext.txt");
          fetchGate.resolve(new Response("STALE"));
          await FS.settled();
          assertEquals(FS.stat("file:///documents/ext.txt"), undefined);
          assertEquals(FS.cached("file:///documents/ext.txt"), undefined);
          assertEquals(disk.has("ext.txt"), false);
        });

        // 3. readBytes raced against writeBytes must not overwrite cache with stale bytes.
        disk.set("raced.txt", btoa("V1"));
        storage.set(
          "denext-expo-file-system",
          JSON.stringify([["file:///documents/raced.txt", { dir: false, size: 2, mtime: 1 }]]),
        );
        FS.resetFileSystemForTesting();
        slowReadPath = "raced.txt";
        const readGate = deferred<{ data: string }>();
        slowReadGate = readGate;
        const readP = FS.readBytes("file:///documents/raced.txt");
        await settle();
        // While readBacking is in flight, write newer bytes.
        const writeP = FS.writeBytes("file:///documents/raced.txt", new TextEncoder().encode("V2"));
        readGate.resolve({ data: btoa("V1") });
        await Promise.all([readP, writeP]);
        assertEquals(new TextDecoder().decode(FS.cached("file:///documents/raced.txt")), "V2");

        // 4. Two back-to-back appendBytes on an uncached file preserve both appends.
        disk.set("log.txt", btoa("A"));
        storage.set(
          "denext-expo-file-system",
          JSON.stringify([["file:///documents/log.txt", { dir: false, size: 1, mtime: 1 }]]),
        );
        FS.resetFileSystemForTesting();
        const a1 = FS.appendBytes("file:///documents/log.txt", new TextEncoder().encode("B"));
        const a2 = FS.appendBytes("file:///documents/log.txt", new TextEncoder().encode("C"));
        await Promise.all([a1, a2]);
        assertEquals(new TextDecoder().decode(FS.cached("file:///documents/log.txt")), "ABC");
        assertEquals(atob(disk.get("log.txt")!), "ABC");
      });
    });
  } finally {
    FS.resetFileSystemForTesting();
  }
});

// ---- E4: expo-sqlite (SQLiteProvider unmount leak & post-commit lock invalidation) ----------

function makeSqlitePlugin() {
  const files = new Map<string, DatabaseSync>();
  const conns = new Map<string, { db: DatabaseSync | null }>();
  const calls: Array<[string, Any]> = [];
  let openGate: ReturnType<typeof deferred<void>> | null = null;

  const conn = (database: string) => {
    const c = conns.get(database);
    if (!c?.db) throw new Error(`database ${database} not opened`);
    return c.db;
  };
  const plugin = {
    checkConnectionsConsistency: () => Promise.resolve({ result: false }),
    createConnection: (o: Any) => {
      calls.push(["createConnection", o]);
      conns.set(o.database, { db: null });
      return Promise.resolve();
    },
    open: async (o: Any) => {
      calls.push(["open", o]);
      if (openGate) {
        const g = openGate;
        openGate = null;
        await g.promise;
      }
      let db = files.get(o.database);
      if (!db) files.set(o.database, db = new DatabaseSync(":memory:"));
      conns.get(o.database)!.db = db;
    },
    isDBOpen: (o: Any) => Promise.resolve({ result: !!conns.get(o.database)?.db }),
    close: (o: Any) => {
      calls.push(["close", o]);
      if (conns.has(o.database)) conns.get(o.database)!.db = null;
      return Promise.resolve();
    },
    closeConnection: (o: Any) => {
      calls.push(["closeConnection", o]);
      conns.delete(o.database);
      return Promise.resolve();
    },
    run: (o: Any) => {
      const res = conn(o.database).prepare(o.statement).run(...(o.values ?? []));
      return Promise.resolve({
        changes: { changes: Number(res.changes), lastId: Number(res.lastInsertRowid) },
      });
    },
    query: (o: Any) => {
      const stmt = conn(o.database).prepare(o.statement);
      return Promise.resolve({ values: stmt.all(...(o.values ?? [])) });
    },
    isTransactionActive: (o: Any) => Promise.resolve({ result: conn(o.database).isTransaction }),
    deleteDatabase: (o: Any) => {
      files.delete(o.database);
      return Promise.resolve();
    },
  };
  return {
    plugin,
    calls,
    conns,
    holdNextOpen: () => (openGate = deferred<void>()),
  };
}

Deno.test("E4 expo-sqlite: SQLiteProvider closes handle on unmount during open and after mount", async () => {
  const fake = makeSqlitePlugin();
  resetSqliteForTesting();
  try {
    await inShell("android", { CapacitorSQLite: fake.plugin }, async () => {
      // 1. Unmount while openDatabaseAsync is still pending: handle must close and onInit must not run.
      const gate = fake.holdNextOpen();
      let onInitCalls = 0;
      const m1 = mount(() =>
        h(SQLite.SQLiteProvider as Any, {
          databaseName: "pending.db",
          onInit: () => {
            onInitCalls++;
            return Promise.resolve();
          },
        })
      );
      await tick();
      m1.root.unmount();
      gate.resolve();
      await tick();
      assertEquals(onInitCalls, 0, "onInit must not run after unmount");
      assertEquals(fake.conns.has("pending"), false, "DB handle must be closed on late open");

      // 2. Unmount while mounted closes DB once.
      let childMounted = false;
      function Child() {
        const db = SQLite.useSQLiteContext();
        childMounted = db.databasePath === "live.db";
        return null;
      }
      const m2 = mount(() =>
        h(SQLite.SQLiteProvider as Any, { databaseName: "live.db" }, h(Child as Any, null))
      );
      await tick();
      assertEquals(childMounted, true);
      assertEquals(fake.conns.has("live"), true);
      m2.root.unmount();
      await tick();
      assertEquals(fake.conns.has("live"), false, "DB handle must be closed on unmount");

      // 3. onInit error closes DB immediately instead of leaking.
      const errors: string[] = [];
      const m3 = mount(() =>
        h(SQLite.SQLiteProvider as Any, {
          databaseName: "bad.db",
          onInit: () => Promise.reject(new Error("migration failed")),
          onError: (e: Error) => void errors.push(e.message),
        })
      );
      await tick();
      assertEquals(errors, ["migration failed"]);
      assertEquals(fake.conns.has("bad"), false, "DB handle must be closed when onInit fails");
      m3.root.unmount();
    });
  } finally {
    resetSqliteForTesting();
  }
});

Deno.test("E4 expo-sqlite: withExclusiveTransactionAsync invalidates txn lock hold after commit", async () => {
  const fake = makeSqlitePlugin();
  resetSqliteForTesting();
  try {
    await inShell("android", { CapacitorSQLite: fake.plugin }, async () => {
      const db = await SQLite.openDatabaseAsync("lock.db");
      await db.execAsync("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");

      let leakedTxn!: SQLite.SQLiteDatabase;
      await db.withExclusiveTransactionAsync(async (txn) => {
        leakedTxn = txn;
        await txn.runAsync("INSERT INTO t (v) VALUES (?)", "first");
      });

      // Start a second exclusive transaction and hold its lock.
      const order: string[] = [];
      const tx2Gate = deferred<void>();
      const tx2 = db.withExclusiveTransactionAsync(async (txn) => {
        order.push("tx2-start");
        await tx2Gate.promise;
        await txn.runAsync("INSERT INTO t (v) VALUES (?)", "second");
        order.push("tx2-end");
      });

      // Using the leaked txn from the committed first transaction MUST NOT bypass the lock!
      const leakedCall = leakedTxn.getAllAsync<{ v: string }>("SELECT v FROM t ORDER BY id").then(
        (rows) => {
          order.push(`leaked:${rows.map((r) => r.v).join(",")}`);
        },
      );

      await new Promise((r) => setTimeout(r, 10));
      assertEquals(order, ["tx2-start"], "leaked txn must wait for tx2 to release the lock");
      tx2Gate.resolve();
      await Promise.all([tx2, leakedCall]);
      assertEquals(order, ["tx2-start", "tx2-end", "leaked:first,second"]);

      await db.closeAsync();
    });
  } finally {
    resetSqliteForTesting();
  }
});

// ---- E5: speech, notifications + common, widgets --------------------------------------------

Deno.test("E5 expo-speech: numeric utterance IDs and stopGeneration guard callbacks", async () => {
  // 1. Native: duplicate SpeechOptions object queued twice speaks both utterances.
  const spoken: string[] = [];
  const speakGates: Array<ReturnType<typeof deferred<void>>> = [];
  const voicesGate = deferred<
    { voices: Array<{ lang: string; name: string; voiceURI: string }> }
  >();
  const rangeListeners = new Set<
    (info: { start: number; end: number; spokenWord: string }) => void
  >();

  const ttsPlugin = {
    speak: (o: { text: string }) => {
      spoken.push(o.text);
      const g = deferred<void>();
      speakGates.push(g);
      return g.promise;
    },
    stop: () => Promise.resolve(),
    getSupportedVoices: () => voicesGate.promise,
    addListener: (
      _event: string,
      fn: (info: { start: number; end: number; spokenWord: string }) => void,
    ) => {
      rangeListeners.add(fn);
      return Promise.resolve({ remove: () => void rangeListeners.delete(fn) });
    },
  };

  await inShell("android", { TextToSpeech: ttsPlugin }, async () => {
    let doneCount = 0;
    const sharedOpts: Speech.SpeechOptions = {
      onDone: () => {
        doneCount++;
      },
    };
    Speech.speak("one", sharedOpts);
    Speech.speak("two", sharedOpts);
    await settle();
    assertEquals(spoken, ["one"]);
    speakGates[0].resolve();
    await settle();
    assertEquals(spoken, ["one", "two"]);
    speakGates[1].resolve();
    await settle();
    assertEquals(doneCount, 2, "same options object must not collide in queue");

    // 2. Native: stop() during getSupportedVoices prevents speak + suppresses stale callbacks.
    const events: string[] = [];
    Speech.speak("cancelled-while-loading-voices", {
      voice: "v1",
      onStart: () => void events.push("old-start"),
      onDone: () => void events.push("old-done"),
      onStopped: () => void events.push("old-stopped"),
      onBoundary: () => void events.push("old-boundary"),
    });
    await settle();
    await Speech.stop();
    voicesGate.resolve({ voices: [{ lang: "en-US", name: "V1", voiceURI: "v1" }] });
    await settle();
    assertEquals(events, ["old-stopped"]);
    assertEquals(spoken, ["one", "two"], "stopped utterance must not invoke plugin.speak");
  });

  // 3. Web: stopGeneration prevents stale callbacks from stopped utterance firing into/corrupting newer one.
  const utterances: Any[] = [];
  class FakeUtterance {
    onstart?: () => void;
    onend?: () => void;
    onerror?: (e: { error?: string }) => void;
    onboundary?: () => void;
    constructor(public text = "") {}
  }
  const fakeSynth = {
    speaking: false,
    getVoices: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    speak: (u: FakeUtterance) => void utterances.push(u),
    cancel: () => {},
  };

  await withGlobals({
    Capacitor: undefined,
    speechSynthesis: fakeSynth,
    SpeechSynthesisUtterance: FakeUtterance,
  }, async () => {
    const log: string[] = [];
    Speech.speak("old", {
      onStart: () => void log.push("old-start"),
      onDone: () => void log.push("old-done"),
      onBoundary: () => void log.push("old-boundary"),
      onError: () => void log.push("old-error"),
      onStopped: () => void log.push("old-stopped"),
    });
    await settle();
    const oldU = utterances[0];
    await Speech.stop();
    Speech.speak("new", {
      onStart: () => void log.push("new-start"),
      onDone: () => void log.push("new-done"),
    });
    await settle();
    const newU = utterances[1];

    // Stale events on stopped utterance are suppressed (except cancel -> onStopped once).
    oldU.onstart?.();
    oldU.onboundary?.();
    oldU.onend?.();
    oldU.onerror?.({ error: "synthesis-failed" });
    oldU.onerror?.({ error: "canceled" });
    oldU.onerror?.({ error: "canceled" }); // duplicate cancel ignored
    newU.onstart?.();
    newU.onend?.();
    assertEquals(log, ["old-stopped", "new-start", "new-done"]);
  });
});

Deno.test("E5 expo-notifications & common: setNotificationHandler starts native feed without separate listeners", async () => {
  // Verify createEmitter double-subscribe does not double-start, and retain() keeps feed alive.
  let starts = 0;
  let stops = 0;
  const em = createEmitter<number>(() => {
    starts++;
    return () => void stops++;
  });
  const fn = () => {};
  const s1 = em.subscribe(fn);
  const s2 = em.subscribe(fn);
  assertEquals(starts, 1, "re-subscribing same fn must not double-start");
  const hold = em.retain();
  s1.remove();
  s2.remove();
  assertEquals(stops, 0, "retain() keeps feed active with zero listeners");
  hold.remove();
  assertEquals(stops, 1, "feed stops once both listeners and holds release");

  // Verify setNotificationHandler activates native push/local feed even without addNotificationReceivedListener.
  const push = fakePlugin(["register", "requestPermissions", "checkPermissions"]);
  const local = fakePlugin(["schedule", "cancel", "getPending", "registerActionTypes"]);
  await inShell(
    "ios",
    { PushNotifications: push.plugin, LocalNotifications: local.plugin },
    async () => {
      const handled: string[] = [];
      const succeeded: string[] = [];
      Notifications.setNotificationHandler({
        handleNotification: (n) => {
          handled.push(n.request.identifier);
          return Promise.resolve({
            shouldShowBanner: true,
            shouldShowList: true,
            shouldPlaySound: false,
            shouldSetBadge: false,
          });
        },
        handleSuccess: (id) => void succeeded.push(id),
      });

      assertEquals(push.listening(), 1, "push feed must start on setNotificationHandler");
      assertEquals(local.listening(), 1, "local feed must start on setNotificationHandler");

      push.fire("pushNotificationReceived", { id: "p-1", title: "Hello", body: "World", data: {} });
      local.fire("localNotificationReceived", { id: 7, title: "Local", body: "Ping", extra: {} });
      await settle();
      assertEquals(handled, ["p-1", "7"]);
      assertEquals(succeeded, ["p-1", "7"]);

      // Adding and removing a received listener must NOT stop the feed while handler is active.
      const sub = Notifications.addNotificationReceivedListener(() => {});
      sub.remove();
      assertEquals(push.listening(), 1);
      push.fire("pushNotificationReceived", { id: "p-2", title: "Again", body: "", data: {} });
      await settle();
      assertEquals(handled, ["p-1", "7", "p-2"]);

      // Clearing handler tears down the native feeds cleanly.
      Notifications.setNotificationHandler(null);
      assertEquals(push.listening(), 0);
      assertEquals(local.listening(), 0);
    },
  );
});

Deno.test("E5 expo-widgets: ActivityState buffers early push tokens and #refresh() rejects stale snapshots", async () => {
  const listeners = new Map<string, Set<(e: Any) => void>>();
  let listGate:
    | ReturnType<typeof deferred<{ activities: Array<{ id: string; name: string }> }>>
    | null = null;
  let startGate: ReturnType<typeof deferred<{ id: string }>> | null = null;
  const running: Array<{ id: string; name: string }> = [{ id: "existing-1", name: "Track" }];

  const plugin = {
    start: () => {
      startGate = deferred<{ id: string }>();
      return startGate.promise;
    },
    update: () => Promise.resolve(),
    end: ({ id }: { id: string }) => {
      const idx = running.findIndex((a) => a.id === id);
      if (idx >= 0) running.splice(idx, 1);
      return Promise.resolve();
    },
    pushToken: () => Promise.resolve({ token: "tok" }),
    list: () => {
      if (listGate) {
        const g = listGate;
        listGate = null;
        return g.promise;
      }
      return Promise.resolve({ activities: [...running] });
    },
    addListener: (event: string, fn: (e: Any) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return Promise.resolve({ remove: () => void set.delete(fn) });
    },
  };
  const emit = (event: string, data: unknown) => {
    for (const fn of [...listeners.get(event) ?? []]) fn(data);
  };

  await inShell("ios", { DenextLiveActivity: plugin }, async () => {
    // 1. Start refresh before factory.start(); resolve start() while list() is still in flight.
    listGate = deferred();
    const firstList = listGate;
    const factory = Widgets.createLiveActivity<{ step: number }>("Track", () => null);

    const started = factory.start({ step: 1 });
    assertEquals(started.getId(), "");

    // Subscribe for push tokens WHILE starting, and emit tokens BEFORE start resolves.
    const tokens: Widgets.PushTokenEvent[] = [];
    const sub = started.addPushTokenListener((e) => tokens.push(e));
    await settle();
    emit("pushToken", { id: "other-act", token: "ignore-me" });
    emit("pushToken", { id: "new-2", token: "early-tok" });
    assertEquals(tokens, [], "buffered until activity id is known");

    // Resolve start() with "new-2".
    running.push({ id: "new-2", name: "Track" });
    startGate!.resolve({ id: "new-2" });
    await settle();
    assertEquals(started.getId(), "new-2");
    assertEquals(tokens, [{ activityId: "new-2", pushToken: "early-tok" }]);

    // Now resolve the STALE list() snapshot (which predated "new-2"): must NOT drop "new-2",
    // and the automatic follow-up refresh picks up both "existing-1" and "new-2"!
    firstList.resolve({ activities: [{ id: "existing-1", name: "Track" }] });
    await tick();
    assertEquals(
      factory.getInstances().map((a) => a.getId()).sort(),
      ["existing-1", "new-2"],
      "stale #refresh() must not drop newly started activity",
    );

    // 2. #refresh() race with end(): stale list() containing ended activity must NOT resurrect it.
    await tick(); // let the getInstances() refresh finish cleanly first
    listGate = deferred();
    const secondList = listGate;
    factory.getInstances(); // kicks off list() holding secondList
    await started.end("immediate");
    secondList.resolve({
      activities: [{ id: "existing-1", name: "Track" }, { id: "new-2", name: "Track" }],
    });
    await tick();
    assertEquals(
      factory.getInstances().map((a) => a.getId()),
      ["existing-1"],
      "stale #refresh() must not resurrect ended activity",
    );
    await tick();

    sub.remove();
  });
});

// ---- E6: camera, image, auth-session, auth-session-google, web-browser ----------------------

Deno.test("E6 expo-camera: recorder.start() throw cleans up timers and ScannerView resets after scan", async () => {
  // 1. Throwing MediaRecorder.start() must clear both maxDuration timeout and progress interval.
  const activeTimers = new Set<number>();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;

  const track = { stop: () => {}, getSettings: () => ({}), getCapabilities: () => ({}) };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  class ThrowingMediaRecorder {
    state = "inactive";
    mimeType = "video/mp4";
    start() {
      throw new Error("recorder start failed");
    }
    stop() {}
  }

  await withGlobals({
    navigator: { mediaDevices: { getUserMedia: () => Promise.resolve(stream) } },
    MediaRecorder: ThrowingMediaRecorder,
    setTimeout: ((fn: TimerHandler, ms?: number) => {
      const id = origSetTimeout(fn, ms) as unknown as number;
      activeTimers.add(id);
      return id;
    }) as typeof setTimeout,
    clearTimeout: ((id?: number) => {
      if (id !== undefined) activeTimers.delete(id);
      origClearTimeout(id);
    }) as typeof clearTimeout,
    setInterval: ((fn: TimerHandler, ms?: number) => {
      const id = origSetInterval(fn, ms) as unknown as number;
      activeTimers.add(id);
      return id;
    }) as typeof setInterval,
    clearInterval: ((id?: number) => {
      if (id !== undefined) activeTimers.delete(id);
      origClearInterval(id);
    }) as typeof clearInterval,
  }, async () => {
    const ref: { current: CameraViewHandle | null } = { current: null };
    const { root } = mount(() => h(CameraView as Any, { ref, onRecordingProgress: () => {} }));
    await tick();
    const before = activeTimers.size;
    await assertRejects(
      () => ref.current!.recordAsync({ maxDuration: 60, progressUpdateInterval: 0.2 }),
      Error,
      "recorder start failed",
    );
    assertEquals(activeTimers.size, before, "no leaked timeout or progress interval");
    root.unmount();
  });

  // 2. ScannerView resets back to idle ("Scan" button) after a successful scan.
  let scanCount = 0;
  const scanner = fakePlugin(["scanBarcode"]);
  scanner.plugin.scanBarcode = () =>
    Promise.resolve({ ScanResult: `CODE-${++scanCount}`, format: 0 });
  await inShell("ios", { CapacitorBarcodeScanner: scanner.plugin }, async () => {
    const seen: string[] = [];
    const { container, root } = mount(() =>
      h(CameraView as Any, {
        barcodeScannerSettings: { barcodeTypes: ["qr"] },
        onBarcodeScanned: (r: { data: string }) => void seen.push(r.data),
      })
    );
    await tick();
    assertEquals(seen, ["CODE-1"]);
    const btn = container.firstChild.firstChild;
    assertEquals(btn?.tagName, "BUTTON", "Scan button must reappear after a successful scan");
    btn.dispatch("click");
    await tick();
    assertEquals(seen, ["CODE-1", "CODE-2"]);
    root.unmount();
  });
});

Deno.test("E6 expo-image: refcounted blob: URLs prevent premature revocation across consumers", async () => {
  const revoked: string[] = [];
  let seq = 0;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = () => `blob:img-${++seq}`;
  URL.revokeObjectURL = (u: string) => void revoked.push(u);

  const fetch = () =>
    Promise.resolve(
      new Response(new Blob(["pngdata"], { type: "image/png" }), {
        headers: { "Content-Type": "image/png" },
      }),
    );
  const createImageBitmap = () => Promise.resolve({ width: 10, height: 10, close() {} });

  try {
    await withGlobals({ fetch, createImageBitmap, caches: undefined }, async () => {
      await Image.clearMemoryCache();
      revoked.length = 0;

      // loadAsync creates blob:img-1 with 2 refs (memoryCache + returned ImageRef).
      const ref = await Image.loadAsync("https://cdn.test/photo.png");
      const blobUrl = ref.uri!;
      assertMatch(blobUrl, /^blob:img-/);

      // Releasing ImageRef drops refcount 2 -> 1; memoryCache still owns it -> NOT revoked.
      ref.release();
      assertEquals(ref.uri, null);
      assertEquals(revoked, [], "memoryCache still holds blob URL");

      // Mounting <Image cachePolicy="memory"> retains blob URL (refcount 1 -> 2).
      const { container, root } = mount(() =>
        h(Image as Any, { source: { uri: "https://cdn.test/photo.png" }, cachePolicy: "memory" })
      );
      await tick();
      assertEquals(container.firstChild.getAttribute("src"), blobUrl);

      // Clearing memoryCache drops refcount 2 -> 1; mounted <Image> still uses it -> NOT revoked.
      await Image.clearMemoryCache();
      assertEquals(revoked, [], "mounted <Image> still holds blob URL");

      // Unmounting <Image> drops refcount 1 -> 0 -> revoked exactly once!
      root.unmount();
      assertEquals(revoked, [blobUrl]);
    });
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

Deno.test("E6 expo-auth-session: PkceState dedupes concurrent PKCE generation and resets on failure", async () => {
  const origDigest = crypto.subtle.digest.bind(crypto.subtle);
  const gate = deferred<ArrayBuffer>();
  let digestCalls = 0;
  let failNext = false;

  crypto.subtle.digest = (async (algo: AlgorithmIdentifier, data: BufferSource) => {
    digestCalls++;
    if (failNext) {
      failNext = false;
      throw new Error("digest failed");
    }
    await gate.promise;
    return await origDigest(algo, data);
  }) as typeof crypto.subtle.digest;

  try {
    const discovery = { authorizationEndpoint: "https://auth.test/authorize" };
    const req = new AuthSession.AuthRequest({ clientId: "app", redirectUri: "app://cb" });

    // Launch two concurrent makeAuthUrlAsync calls while digest is pending.
    const p1 = req.makeAuthUrlAsync(discovery);
    const p2 = req.makeAuthUrlAsync(discovery);
    gate.resolve(new ArrayBuffer(0));
    const [u1, u2] = await Promise.all([p1, p2]);

    assertEquals(digestCalls, 1, "concurrent PKCE setup must dedupe to one digest call");
    assertEquals(u1, u2);
    const parsed = new URL(u1);
    assert(parsed.searchParams.get("code_challenge"), "both URLs must include code_challenge");
    assert(req.codeVerifier && req.codeChallenge);

    // Failure resets PkceState to idle without half-mutating codeVerifier, allowing retry.
    const req2 = new AuthSession.AuthRequest({ clientId: "app", redirectUri: "app://cb" });
    failNext = true;
    await assertRejects(() => req2.getAuthRequestConfigAsync(), Error, "digest failed");
    assertEquals(req2.codeVerifier, undefined);
    assertEquals(req2.codeChallenge, undefined);
    const cfg = await req2.getAuthRequestConfigAsync();
    assert(cfg.codeChallenge && req2.codeVerifier);
  } finally {
    crypto.subtle.digest = origDigest;
  }
});

Deno.test("E6 expo-auth-session-google: does not re-exchange an already-consumed authorization code", async () => {
  let tokenPosts = 0;
  const fetch = () => {
    tokenPosts++;
    if (tokenPosts > 1) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ access_token: "at-1", id_token: "it-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  const session = fakePlugin(["start"]);

  await inShell("ios", { DenextAuthSession: session.plugin }, async () => {
    let hook!: Google.GoogleAuthRequestHook;
    let extraScope = "profile";
    const { rerender, root } = mount(() => {
      hook = Google.useAuthRequest({
        iosClientId: "ios-client",
        redirectUri: "app:/oauthredirect",
        scopes: [extraScope],
      });
      return null;
    });
    await waitFor(async () => {
      if (hook[0] !== null) return true;
      await tick();
      return hook[0] !== null;
    }, { timeoutMs: 10_000, intervalMs: 0, label: "google request" });

    session.plugin.start = () =>
      Promise.resolve({ url: `app:/oauthredirect?code=ONCE_CODE&state=${hook[0]!.state}` });
    await hook[2]();
    await waitFor(async () => {
      if (hook[1] !== null) return true;
      await tick();
      return hook[1] !== null;
    }, { timeoutMs: 10_000, intervalMs: 0, label: "google token exchange" });

    assertEquals(tokenPosts, 1);
    assertEquals(hook[1]?.type, "success");

    // Change a config prop that triggers a new AuthRequest (new codeVerifier) & effect re-run.
    extraScope = "email";
    rerender();
    await tick();
    await tick();

    assertEquals(tokenPosts, 1, "already-consumed code must NOT be exchanged a second time");
    assertEquals(hook[1]?.type, "success", "successful tokens must not be overwritten with error");
    root.unmount();
  }, { fetch });
});

Deno.test("E6 expo-web-browser: cleans REDIRECT_KEY on cancel, timeout, and error", async () => {
  const REDIRECT_KEY = "denext-auth-session:redirect";
  const store = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };

  // 1. Web popup blocked (error) cleans REDIRECT_KEY.
  await withGlobals({
    Capacitor: undefined,
    localStorage: fakeStorage,
    open: () => null,
  }, async () => {
    await assertRejects(() =>
      WebBrowser.openAuthSessionAsync("https://auth.test/a", "https://app.test/cb")
    );
    assertEquals(store.has(REDIRECT_KEY), false, "REDIRECT_KEY cleaned on error");
  });

  // 2. Web popup closed by user (cancel) cleans REDIRECT_KEY.
  await withGlobals({
    Capacitor: undefined,
    localStorage: fakeStorage,
    open: () => ({ closed: true, close: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: "https://app.test" },
  }, async () => {
    const res = await WebBrowser.openAuthSessionAsync(
      `https://auth.test/a?code_challenge=${"a".repeat(43)}&code_challenge_method=S256`,
      "https://app.test/cb",
    );
    assertEquals(res, { type: WebBrowser.WebBrowserResultType.CANCEL });
    assertEquals(store.has(REDIRECT_KEY), false, "REDIRECT_KEY cleaned on cancel");
  });
});
