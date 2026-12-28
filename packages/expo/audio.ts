/**
 * `expo-audio` for denext: playback over an `HTMLAudioElement` and recording over
 * `MediaRecorder` (with metering from a Web Audio analyser), both of which Capacitor's web
 * views have.
 *
 * Provided: `useAudioPlayer` / `createAudioPlayer` / `useAudioPlayerStatus`,
 * `useAudioRecorder` / `useAudioRecorderState`, the recording presets and the permission
 * calls. Background playback and the lock-screen controls run on `denext/mobile`'s now-playing
 * API: `setAudioModeAsync({ shouldPlayInBackground, interruptionMode })` sets the shell's audio
 * session ({@linkcode setAudioSession}), and `player.setActiveForLockScreen(true, metadata,
 * options)` shows the player on the lock screen / in the media notification with its controls
 * routed back to it ({@linkcode setNowPlaying}; `denext mobile add background-audio` in the
 * shell, the Media Session API on the web). `setIsAudioActiveAsync` resolves without effect.
 * Playlists, streams, sample listeners and preloading are not provided (see the manifest). A
 * recording's `uri` is a `blob:` URL of a WebM (or MP4, on Safari) file.
 *
 * @example
 * ```ts
 * import { useAudioPlayer, useAudioPlayerStatus } from "denext/expo/audio";
 *
 * const player = useAudioPlayer({ uri: url });
 * const status = useAudioPlayerStatus(player);
 * // status.playing ? player.pause() : player.play();
 * ```
 *
 * @module
 */

import { useEffect, useMemo, useRef, useState } from "@denext/runtime/hooks";
import {
  createEmitter,
  type Emitter,
  nativeOnly,
  type PermissionExpiration,
  type PermissionResponse,
  permissionResponse,
  PermissionStatus,
  requestMediaPermission,
  type Subscription,
  webPermission,
} from "./internal/common.ts";
import { backing, displayUrl } from "./internal/fs.ts";
import {
  clearNowPlaying,
  type MediaControlAction,
  type MediaControlEvent,
  onMediaControl,
  setAudioSession,
  setNowPlaying,
} from "@denext/mobile/now-playing";

export { PermissionStatus };
export type { PermissionExpiration, PermissionResponse, Subscription };

/** An audio source: a URL, `{ uri }`, or null. */
export type AudioSource = string | { uri?: string; headers?: Record<string, string> } | null;

/** Options for a player. */
export interface AudioPlayerOptions {
  /** How often `playbackStatusUpdate` fires while playing, in ms (default 500). */
  updateInterval?: number;
}

/** A player's status. */
export interface AudioStatus {
  /** The player's id. */
  id: string;
  /** The position in seconds. */
  currentTime: number;
  /** `"playing"`, `"paused"`, `"ready"`, `"loading"` or `"ended"`. */
  playbackState: string;
  /** `"playing"`, `"paused"` or `"waitingToPlayAtSpecifiedRate"`. */
  timeControlStatus: string;
  /** Why it is waiting (empty here). */
  reasonForWaitingToPlay: string;
  /** Whether it is muted. */
  mute: boolean;
  /** The duration in seconds (0 until known). */
  duration: number;
  /** Whether it is playing. */
  playing: boolean;
  /** Whether it loops. */
  loop: boolean;
  /** Whether it just reached the end. */
  didJustFinish: boolean;
  /** Whether it is buffering. */
  isBuffering: boolean;
  /** Whether the source is loaded. */
  isLoaded: boolean;
  /** The playback rate. */
  playbackRate: number;
  /** Whether pitch is corrected at other rates. */
  shouldCorrectPitch: boolean;
}

/** What the lock screen shows for a player (expo-audio's shape). */
export type AudioMetadata = {
  /** The title. */
  title?: string;
  /** The artist. */
  artist?: string;
  /** The album. */
  albumTitle?: string;
  /** The artwork's URL. */
  artworkUrl?: string;
};

/** Which lock-screen controls to show (expo-audio's shape). */
export type AudioLockScreenOptions = {
  /** Show the skip-forward button. */
  showSeekForward?: boolean;
  /** Show the skip-backward button. */
  showSeekBackward?: boolean;
  /** Show the next-track button (a player has no next track, as in expo-audio's web build). */
  showNextTrack?: boolean;
  /** Show the previous-track button (as `showNextTrack`). */
  showPreviousTrack?: boolean;
  /** A live stream: no duration, scrub bar or seeking. */
  isLiveStream?: boolean;
};

/** How the app's audio meets other apps' audio. */
export type InterruptionMode = "mixWithOthers" | "doNotMix" | "doNotMixPersistent" | "duckOthers";

/** The audio mode (only `shouldPlayInBackground` and `interruptionMode` change anything here). */
export type AudioMode = {
  /** Play with the silent switch on (accepted). */
  playsInSilentMode: boolean;
  /** How the app's audio meets other apps' audio. */
  interruptionMode: InterruptionMode;
  /** The Android interruption mode (deprecated: `interruptionMode`). */
  interruptionModeAndroid?: InterruptionMode;
  /** Allow recording (accepted). */
  allowsRecording: boolean;
  /** Keep playing in the background and with the phone locked. */
  shouldPlayInBackground: boolean;
  /** Route through the earpiece (accepted). */
  shouldRouteThroughEarpiece: boolean;
  /** Keep recording in the background (accepted). */
  allowsBackgroundRecording?: boolean;
};

/** The skip interval of the lock screen's seek buttons, in seconds (expo-audio's). */
const LOCK_SCREEN_SKIP = 10;

/** The player on the lock screen, with its metadata, options and subscriptions. */
let lockScreen: {
  player: AudioPlayer;
  metadata: AudioMetadata | null;
  options: AudioLockScreenOptions;
  release: () => void;
} | null = null;

/** The controls the lock screen offers for `options`. */
function lockScreenControls(options: AudioLockScreenOptions): MediaControlAction[] {
  const live = options.isLiveStream === true;
  return [
    "play",
    "pause",
    ...(live ? [] : ["seek" as const]),
    ...(!live && options.showSeekForward === true ? ["seekForward" as const] : []),
    ...(!live && options.showSeekBackward === true ? ["seekBackward" as const] : []),
  ];
}

/** Describe the lock-screen player's state to the OS (unchanged clock ticks are not sent on). */
function pushLockScreen(): void {
  if (!lockScreen) return;
  const { player, metadata, options } = lockScreen;
  const live = options.isLiveStream === true;
  setNowPlaying({
    title: metadata?.title,
    artist: metadata?.artist,
    album: metadata?.albumTitle,
    artwork: metadata?.artworkUrl,
    duration: live || player.duration <= 0 ? undefined : player.duration,
    position: player.currentTime,
    playbackRate: player.playbackRate,
    playing: player.playing,
    controls: lockScreenControls(options),
    seekOffset: LOCK_SCREEN_SKIP,
  }).catch(() => {});
}

/** Run a lock-screen command on `player`. */
function controlPlayer(player: AudioPlayer, event: MediaControlEvent): void {
  const offset = event.offset ?? LOCK_SCREEN_SKIP;
  if (event.action === "play") player.play();
  else if (event.action === "pause" || event.action === "stop") player.pause();
  else if (event.action === "seek" && event.position !== undefined) player.seekTo(event.position);
  else if (event.action === "seekForward") {
    player.seekTo(Math.min(player.currentTime + offset, player.duration || Infinity));
  } else if (event.action === "seekBackward") {
    player.seekTo(Math.max(player.currentTime - offset, 0));
  }
  pushLockScreen();
}

/** Put `player` on the lock screen (taking it from any other player). */
function activateLockScreen(
  player: AudioPlayer,
  metadata: AudioMetadata | null,
  options: AudioLockScreenOptions,
): void {
  if (lockScreen?.player !== player) {
    lockScreen?.release();
    const status = player.addListener("playbackStatusUpdate", pushLockScreen);
    const stopControls = onMediaControl((event) => controlPlayer(player, event));
    lockScreen = {
      player,
      metadata,
      options,
      release: () => {
        status.remove();
        stopControls();
      },
    };
  } else lockScreen = { ...lockScreen, metadata, options };
  pushLockScreen();
}

/** Take `player` off the lock screen, if it is there. */
function releaseLockScreen(player: AudioPlayer): void {
  if (lockScreen?.player !== player) return;
  lockScreen.release();
  lockScreen = null;
  clearNowPlaying().catch(() => {});
}

let nextId = 0;

/** The explicit lifecycle phase of an {@linkcode AudioPlayer}. */
type PlayerPhase = "idle" | "loading" | "ready" | "playing" | "paused" | "ended" | "removed";

/** An audio player over an `HTMLAudioElement` (created on first use). */
export class AudioPlayer {
  /** The player's id. */
  readonly id: string = `audio-${++nextId}`;
  #phase: PlayerPhase = "idle";
  #element?: HTMLAudioElement;
  #source: AudioSource = null;
  #objectUrl?: string;
  #loadGen = 0;
  #status?: Emitter<AudioStatus>;

  /**
   * Create it.
   *
   * @param source The source.
   * @param options The update interval (accepted; updates follow the media events).
   */
  constructor(source: AudioSource = null, _options: AudioPlayerOptions = {}) {
    this.#source = source;
  }

  /** Revoke and forget the current `blob:` URL, if any. */
  #revokeObjectUrl(): void {
    if (!this.#objectUrl) return;
    URL.revokeObjectURL(this.#objectUrl);
    this.#objectUrl = undefined;
  }

  /** The element, created with its event wiring on first use. */
  #audio(): HTMLAudioElement {
    if (this.#element) return this.#element;
    const audio = new Audio();
    audio.preload = "metadata";
    const report = () => this.#status?.emit(this.currentStatus);
    for (
      const type of [
        "play",
        "pause",
        "timeupdate",
        "loadedmetadata",
        "waiting",
        "playing",
        "ratechange",
        "volumechange",
      ]
    ) {
      audio.addEventListener(type, () => {
        if (this.#element !== audio || this.#phase === "removed") return;
        if (type === "play" || type === "playing") this.#phase = "playing";
        else if (type === "pause" && this.#phase !== "ended") this.#phase = "paused";
        else if (
          type === "loadedmetadata" && (this.#phase === "idle" || this.#phase === "loading")
        ) {
          this.#phase = "ready";
        }
        report();
      });
    }
    audio.addEventListener("ended", () => {
      if (this.#element !== audio || this.#phase === "removed") return;
      this.#phase = "ended";
      report();
    });
    this.#element = audio;
    this.#load(this.#source);
    return audio;
  }

  /** Point the element at `source` (an app file is loaded through a `blob:` URL). */
  #load(source: AudioSource): void {
    const gen = ++this.#loadGen;
    this.#revokeObjectUrl();
    const audio = this.#element;
    if (!audio || this.#phase === "removed") return;
    const uri = typeof source === "string" ? source : source?.uri;
    if (!uri) {
      audio.removeAttribute("src");
      this.#phase = "idle";
      return;
    }
    if (!backing(uri)) {
      this.#phase = "loading";
      audio.src = uri;
      if (this.isLoaded) this.#phase = "ready";
      return;
    }
    this.#phase = "loading";
    displayUrl(uri).then((url) => {
      if (gen !== this.#loadGen || this.#phase === "removed" || this.#element !== audio) {
        URL.revokeObjectURL(url);
        return;
      }
      this.#objectUrl = url;
      audio.src = url;
      if (this.isLoaded && this.#phase === "loading") this.#phase = "ready";
    }, () => {});
  }

  /** Whether it is playing. */
  get playing(): boolean {
    return this.#element ? !this.#element.paused && !this.#element.ended : false;
  }

  /** Whether the source is loaded. */
  get isLoaded(): boolean {
    return (this.#element?.readyState ?? 0) >= 1;
  }

  /** Whether it is buffering. */
  get isBuffering(): boolean {
    return (this.#element?.readyState ?? 4) < 3 && this.playing;
  }

  /** The position in seconds. */
  get currentTime(): number {
    return this.#element?.currentTime ?? 0;
  }

  /** The duration in seconds (0 until known). */
  get duration(): number {
    const d = this.#element?.duration ?? 0;
    return Number.isFinite(d) ? d : 0;
  }

  /** Whether it is muted. */
  get muted(): boolean {
    return this.#element?.muted ?? false;
  }
  set muted(value: boolean) {
    this.#audio().muted = value;
  }

  /** Whether it loops. */
  get loop(): boolean {
    return this.#element?.loop ?? false;
  }
  set loop(value: boolean) {
    this.#audio().loop = value;
  }

  /** The volume, 0–1. */
  get volume(): number {
    return this.#element?.volume ?? 1;
  }
  set volume(value: number) {
    this.#audio().volume = value;
  }

  /** The playback rate. */
  get playbackRate(): number {
    return this.#element?.playbackRate ?? 1;
  }
  set playbackRate(value: number) {
    this.#audio().playbackRate = value;
  }

  /** The status now. */
  get currentStatus(): AudioStatus {
    const playing = this.playing;
    const finished = this.#phase === "ended";
    return {
      id: this.id,
      currentTime: this.currentTime,
      playbackState: finished ? "ended" : playing ? "playing" : this.isLoaded ? "ready" : "loading",
      timeControlStatus: playing ? "playing" : "paused",
      reasonForWaitingToPlay: "",
      mute: this.muted,
      duration: this.duration,
      playing,
      loop: this.loop,
      didJustFinish: finished,
      isBuffering: this.isBuffering,
      isLoaded: this.isLoaded,
      playbackRate: this.playbackRate,
      shouldCorrectPitch: true,
    };
  }

  /** Start or resume playback. */
  play(): void {
    if (this.#phase === "removed") return;
    this.#audio().play().catch(() => {});
  }

  /** Pause playback. */
  pause(): void {
    this.#element?.pause();
  }

  /** Seek to `seconds`. */
  seekTo(seconds: number): Promise<void> {
    if (this.#phase === "removed") return Promise.resolve();
    const audio = this.#audio();
    const wasEnded = this.#phase === "ended";
    if (wasEnded) this.#phase = this.isLoaded ? "ready" : "paused";
    audio.currentTime = seconds;
    if (wasEnded) this.#status?.emit(this.currentStatus);
    return Promise.resolve();
  }

  /** Play `source` instead. */
  replace(source: AudioSource): void {
    this.#source = source;
    if (this.#phase === "removed") return;
    if (this.#phase === "ended") this.#phase = "idle";
    this.#load(source);
  }

  /**
   * Show this player on the lock screen, in Control Center and in the media notification (or
   * take it off with `false`), with play / pause / seek routed back to it. One player holds the
   * lock screen at a time. In the shell this needs `denext mobile add background-audio`; on the
   * web it uses the Media Session API.
   *
   * @param active Whether this player holds the lock-screen controls.
   * @param metadata The title, artist, album and artwork to show.
   * @param options Which extra controls to show, and whether it is a live stream.
   */
  setActiveForLockScreen(
    active: boolean,
    metadata?: AudioMetadata,
    options?: AudioLockScreenOptions,
  ): void {
    if (active) activateLockScreen(this, metadata ?? null, options ?? {});
    else releaseLockScreen(this);
  }

  /**
   * Update what the lock screen shows, while this player holds it.
   *
   * @param metadata The title, artist, album and artwork.
   */
  updateLockScreenMetadata(metadata: AudioMetadata): void {
    if (lockScreen?.player !== this) return;
    lockScreen = { ...lockScreen, metadata };
    pushLockScreen();
  }

  /** Take this player off the lock screen, if it holds it. */
  clearLockScreenControls(): void {
    releaseLockScreen(this);
  }

  /** Listen for status updates. */
  addListener(
    _event: "playbackStatusUpdate",
    listener: (status: AudioStatus) => void,
  ): Subscription {
    this.#audio();
    return (this.#status ??= createEmitter()).subscribe(listener);
  }

  /** Stop and release the element (and the lock screen, if this player holds it). */
  remove(): void {
    releaseLockScreen(this);
    this.#loadGen++;
    this.#phase = "removed";
    this.#element?.pause();
    this.#element?.removeAttribute("src");
    this.#revokeObjectUrl();
    this.#element = undefined;
  }
}

/**
 * A player not tied to a component (call `remove()` when done).
 *
 * @param source The source.
 * @param options The update interval.
 * @returns The player.
 */
export function createAudioPlayer(
  source: AudioSource = null,
  options?: AudioPlayerOptions,
): AudioPlayer {
  return new AudioPlayer(source, options);
}

/** A stable key for a source. */
function sourceKey(source: AudioSource): string {
  return typeof source === "string" ? source : source?.uri ?? "";
}

/**
 * A player for the component's lifetime (released on unmount; a new `source` replaces the
 * current one).
 *
 * @param source The source.
 * @param options The update interval.
 * @returns The player.
 */
export function useAudioPlayer(
  source: AudioSource = null,
  options?: AudioPlayerOptions,
): AudioPlayer {
  const player = useMemo(() => new AudioPlayer(source, options), []);
  const key = sourceKey(source);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else player.replace(source);
  }, [key]);
  useEffect(() => () => player.remove(), [player]);
  return player;
}

/**
 * The player's status, updated as it plays.
 *
 * @param player The player.
 * @returns The latest status.
 */
export function useAudioPlayerStatus(player: AudioPlayer): AudioStatus {
  const [status, setStatus] = useState<AudioStatus>(player.currentStatus);
  useEffect(() => {
    const sub = player.addListener("playbackStatusUpdate", setStatus);
    return () => sub.remove();
  }, [player]);
  return status;
}

/** Recording options (only `web` and `isMeteringEnabled` apply here). */
export interface RecordingOptions {
  /** The file extension. */
  extension?: string;
  /**
   * The recording's file name (ignored: the recording is a `blob:` URL, named by the browser
   * when saved).
   */
  fileName?: string;
  /** The sample rate. */
  sampleRate?: number;
  /** The channel count. */
  numberOfChannels?: number;
  /** The bit rate. */
  bitRate?: number;
  /** Report `metering` in the recorder state. */
  isMeteringEnabled?: boolean;
  /** Android options (ignored). */
  android?: Record<string, unknown>;
  /** iOS options (ignored). */
  ios?: Record<string, unknown>;
  /** Web options: the MIME type and bit rate `MediaRecorder` uses. */
  web?: { mimeType?: string; bitsPerSecond?: number };
}

/** iOS audio quality (accepted, ignored). */
export enum AudioQuality {
  /** Min. */
  MIN = 0,
  /** Low. */
  LOW = 32,
  /** Medium. */
  MEDIUM = 64,
  /** High. */
  HIGH = 96,
  /** Max. */
  MAX = 127,
}

/** Expo's recording presets. */
export const RecordingPresets: {
  readonly HIGH_QUALITY: RecordingOptions;
  readonly LOW_QUALITY: RecordingOptions;
} = {
  HIGH_QUALITY: {
    extension: ".m4a",
    sampleRate: 44100,
    numberOfChannels: 2,
    bitRate: 128000,
    android: { outputFormat: "mpeg4", audioEncoder: "aac" },
    ios: { outputFormat: "aac ", audioQuality: AudioQuality.MAX },
    web: { mimeType: "audio/webm", bitsPerSecond: 128000 },
  },
  LOW_QUALITY: {
    extension: ".m4a",
    sampleRate: 44100,
    numberOfChannels: 2,
    bitRate: 64000,
    android: { extension: ".3gp", outputFormat: "3gp", audioEncoder: "amr_nb" },
    ios: { audioQuality: AudioQuality.MIN, outputFormat: "aac " },
    web: { mimeType: "audio/webm", bitsPerSecond: 128000 },
  },
};

/** A recorder's state. */
export interface RecorderState {
  /** Whether it is prepared. */
  canRecord: boolean;
  /** Whether it is recording. */
  isRecording: boolean;
  /** How long it has recorded, in ms. */
  durationMillis: number;
  /**
   * The bytes recorded so far: what `MediaRecorder` has delivered (all of it once stopped;
   * while recording, it grows as the browser hands over data, as in Expo's web build).
   */
  fileSize: number;
  /** Whether the media services reset (never here). */
  mediaServicesDidReset: boolean;
  /** The input level in dBFS (-160 silent to 0), with `isMeteringEnabled`. */
  metering?: number;
  /** The recording's URL once stopped. */
  url: string | null;
}

/** A recording outcome, for the status listener. */
export interface RecordingStatus {
  /** The recorder's id. */
  id: string;
  /** Whether the recording finished. */
  isFinished: boolean;
  /** Whether it failed. */
  hasError: boolean;
  /** The error message. */
  error: string | null;
  /** The recording's URL. */
  url: string | null;
  /** Whether the media services reset (never here). */
  mediaServicesDidReset?: boolean;
}

/** The explicit lifecycle phase of an {@linkcode AudioRecorder}. */
type RecorderPhase =
  | { kind: "idle" }
  | { kind: "preparing"; gen: number }
  | {
    kind: "prepared";
    gen: number;
    stream: MediaStream;
    recorder: MediaRecorder;
    context?: AudioContext;
    analyser?: AnalyserNode;
  }
  | {
    kind: "recording";
    gen: number;
    stream: MediaStream;
    recorder: MediaRecorder;
    context?: AudioContext;
    analyser?: AnalyserNode;
    startedAt: number;
  }
  | {
    kind: "paused";
    gen: number;
    stream: MediaStream;
    recorder: MediaRecorder;
    context?: AudioContext;
    analyser?: AnalyserNode;
  }
  | {
    kind: "stopping";
    gen: number;
    stream: MediaStream;
    recorder: MediaRecorder;
    context?: AudioContext;
    analyser?: AnalyserNode;
    resolveStop: () => void;
  }
  | { kind: "released" };

/** An audio recorder over `MediaRecorder`. */
export class AudioRecorder {
  /** The recorder's id. */
  readonly id: string = `recorder-${++nextId}`;
  /** The recording's `blob:` URL once stopped, else null. */
  uri: string | null = null;
  #options: RecordingOptions;
  #onStatus?: (status: RecordingStatus) => void;
  #phase: RecorderPhase = { kind: "idle" };
  #gen = 0;
  #chunks: Blob[] = [];
  #elapsed = 0;

  /**
   * Create it.
   *
   * @param options The recording options.
   * @param onStatus Called when a recording finishes or fails.
   */
  constructor(options: RecordingOptions, onStatus?: (status: RecordingStatus) => void) {
    this.#options = options;
    this.#onStatus = onStatus;
  }

  /** Whether it is recording. */
  get isRecording(): boolean {
    return this.#phase.kind === "recording";
  }

  /** How long it has recorded, in seconds. */
  get currentTime(): number {
    return this.#duration() / 1000;
  }

  /** The recorded time in ms. */
  #duration(): number {
    return this.#elapsed +
      (this.#phase.kind === "recording" ? Date.now() - this.#phase.startedAt : 0);
  }

  /** Report an outcome to the status listener. */
  #report(error: string | null): void {
    this.#onStatus?.({
      id: this.id,
      isFinished: error === null,
      hasError: error !== null,
      error,
      url: this.uri,
    });
  }

  /** Stop the microphone tracks and close the analyser's audio context. */
  #stopMedia(stream?: MediaStream, context?: AudioContext): void {
    for (const track of stream?.getTracks() ?? []) track.stop();
    context?.close().catch(() => {});
  }

  /** Detach handlers, stop any running recorder, and release its media resources. */
  #teardownActive(): void {
    const phase = this.#phase;
    if (
      phase.kind !== "prepared" && phase.kind !== "recording" && phase.kind !== "paused" &&
      phase.kind !== "stopping"
    ) {
      return;
    }
    phase.recorder.ondataavailable = null;
    phase.recorder.onerror = null;
    phase.recorder.onstop = null;
    if (phase.recorder.state !== "inactive") {
      try {
        phase.recorder.stop();
      } catch { /* ignore stop errors during teardown */ }
    }
    if (phase.kind === "stopping") phase.resolveStop();
    this.#stopMedia(phase.stream, phase.context);
  }

  /** Reset `#phase` to idle when this preparation `gen` is still current. */
  #resetPreparing(gen: number): void {
    if (this.#phase.kind === "preparing" && this.#phase.gen === gen) {
      this.#phase = { kind: "idle" };
    }
  }

  /** Construct the `MediaRecorder` for `stream` using this recorder's web options. */
  #createRecorder(stream: MediaStream): MediaRecorder {
    const web = this.#options.web ?? {};
    const mimeType = web.mimeType && MediaRecorder.isTypeSupported?.(web.mimeType)
      ? web.mimeType
      : undefined;
    return new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      ...(web.bitsPerSecond ? { audioBitsPerSecond: web.bitsPerSecond } : {}),
    });
  }

  /** Wire chunk collection and error cleanup handlers for generation `gen`. */
  #attachRecorderHandlers(
    recorder: MediaRecorder,
    gen: number,
    stream: MediaStream,
    context?: AudioContext,
  ): void {
    recorder.ondataavailable = (e) => {
      if (this.#gen === gen && e.data.size > 0) this.#chunks.push(e.data);
    };
    recorder.onerror = () => {
      if (this.#gen !== gen) return;
      if (recorder.state === "inactive") {
        const resolveStop = this.#phase.kind === "stopping" ? this.#phase.resolveStop : undefined;
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.onstop = null;
        this.#stopMedia(stream, context);
        this.#phase = { kind: "idle" };
        resolveStop?.();
      }
      this.#report("recording failed");
    };
  }

  /** Open the microphone and get ready to record. */
  async prepareToRecordAsync(options?: RecordingOptions): Promise<void> {
    if (options) this.#options = options;
    this.#teardownActive();
    const gen = ++this.#gen;
    this.#phase = { kind: "preparing", gen };
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      this.#resetPreparing(gen);
      throw err;
    }
    if (this.#phase.kind !== "preparing" || this.#phase.gen !== gen) {
      this.#stopMedia(stream);
      return;
    }
    let context: AudioContext | undefined;
    let analyser: AnalyserNode | undefined;
    let recorder: MediaRecorder;
    try {
      recorder = this.#createRecorder(stream);
      if (this.#options.isMeteringEnabled) {
        const meter = this.#meter(stream);
        context = meter?.context;
        analyser = meter?.analyser;
      }
    } catch (err) {
      this.#stopMedia(stream, context);
      this.#resetPreparing(gen);
      throw err;
    }
    this.#chunks = [];
    this.#elapsed = 0;
    this.uri = null;
    this.#attachRecorderHandlers(recorder, gen, stream, context);
    this.#phase = { kind: "prepared", gen, stream, recorder, context, analyser };
  }

  /** Measure the input level through a Web Audio analyser. */
  #meter(stream: MediaStream): { context: AudioContext; analyser: AnalyserNode } | undefined {
    const Context = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    if (!Context) return undefined;
    const context = new Context();
    try {
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(stream).connect(analyser);
      return { context, analyser };
    } catch (err) {
      context.close().catch(() => {});
      throw err;
    }
  }

  /** The input level in dBFS, when metering. */
  #level(): number | undefined {
    const phase = this.#phase;
    const analyser = phase.kind === "prepared" || phase.kind === "recording" ||
        phase.kind === "paused" || phase.kind === "stopping"
      ? phase.analyser
      : undefined;
    if (!analyser) return undefined;
    const samples = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);
    return rms > 0 ? Math.max(-160, 20 * Math.log10(rms)) : -160;
  }

  /** Start (or resume) recording. */
  record(): void {
    if (this.#phase.kind === "recording") return;
    if (this.#phase.kind === "paused") {
      this.#phase.recorder.resume();
      this.#phase = { ...this.#phase, kind: "recording", startedAt: Date.now() };
      return;
    }
    if (this.#phase.kind === "prepared") {
      this.#phase.recorder.start();
      this.#phase = { ...this.#phase, kind: "recording", startedAt: Date.now() };
      return;
    }
    throw new Error("record: call prepareToRecordAsync() first");
  }

  /** Pause recording. */
  pause(): void {
    if (this.#phase.kind !== "recording") return;
    this.#elapsed = this.#duration();
    this.#phase.recorder.pause();
    const { startedAt: _startedAt, ...rest } = this.#phase;
    this.#phase = { ...rest, kind: "paused" };
  }

  /** Stop recording; `uri` then holds the recording. */
  async stop(): Promise<void> {
    if (this.#phase.kind !== "recording" && this.#phase.kind !== "paused") return;
    const { gen, stream, recorder, context, analyser } = this.#phase;
    this.#elapsed = this.#duration();
    let resolveStop!: () => void;
    const stopped = new Promise<void>((resolve) => (resolveStop = resolve));
    this.#phase = { kind: "stopping", gen, stream, recorder, context, analyser, resolveStop };
    recorder.onstop = () => resolveStop();
    try {
      recorder.stop();
    } catch (err) {
      if (this.#phase.kind === "stopping" && this.#phase.gen === gen) {
        recorder.ondataavailable = null;
        recorder.onerror = null;
        recorder.onstop = null;
        this.#stopMedia(stream, context);
        this.#phase = { kind: "idle" };
      }
      throw err;
    }
    await stopped;
    if (this.#phase.kind !== "stopping" || this.#phase.gen !== gen) return;
    const blob = new Blob(this.#chunks, { type: recorder.mimeType || "audio/webm" });
    this.uri = URL.createObjectURL(blob);
    recorder.ondataavailable = null;
    recorder.onerror = null;
    recorder.onstop = null;
    this.#stopMedia(stream, context);
    this.#phase = { kind: "idle" };
    this.#report(null);
  }

  /** The state now. */
  getStatus(): RecorderState {
    const metering = this.#level();
    const canRecord = this.#phase.kind === "prepared" || this.#phase.kind === "recording" ||
      this.#phase.kind === "paused";
    return {
      canRecord,
      isRecording: this.isRecording,
      durationMillis: this.#duration(),
      fileSize: this.#chunks.reduce((total, chunk) => total + chunk.size, 0),
      mediaServicesDidReset: false,
      ...(metering === undefined ? {} : { metering }),
      url: this.uri,
    };
  }

  /** Stop and release everything (the hook calls it on unmount). */
  release(): void {
    this.#gen++;
    this.#teardownActive();
    this.#phase = { kind: "released" };
  }
}

/**
 * A recorder for the component's lifetime.
 *
 * @param options The recording options.
 * @param statusListener Called when a recording finishes or fails.
 * @returns The recorder.
 */
export function useAudioRecorder(
  options: RecordingOptions,
  statusListener?: (status: RecordingStatus) => void,
): AudioRecorder {
  const listener = useRef(statusListener);
  listener.current = statusListener;
  const recorder = useMemo(() => new AudioRecorder(options, (s) => listener.current?.(s)), []);
  useEffect(() => () => recorder.release(), [recorder]);
  return recorder;
}

/**
 * The recorder's state, polled every `interval` ms.
 *
 * @param recorder The recorder.
 * @param interval The poll interval (default 500).
 * @returns The latest state.
 */
export function useAudioRecorderState(recorder: AudioRecorder, interval = 500): RecorderState {
  const [state, setState] = useState<RecorderState>(() => recorder.getStatus());
  useEffect(() => {
    const timer = setInterval(() => setState(recorder.getStatus()), interval);
    return () => clearInterval(timer);
  }, [recorder, interval]);
  return state;
}

/** The mode set so far: expo-audio's defaults, then what `setAudioModeAsync` changed. */
const audioMode: { background: boolean; interruption: InterruptionMode } = {
  background: false,
  interruption: "mixWithOthers",
};

/**
 * Set the audio mode. `shouldPlayInBackground` and `interruptionMode` set the shell's audio
 * session through `denext/mobile`'s {@linkcode setAudioSession} (`denext mobile add
 * background-audio`; the iOS `.playback` category keeps audio playing in the background and with
 * the phone locked); the other fields are accepted. On the web, a browser decides itself, so
 * nothing changes. Lock-screen controls on iOS need a `doNotMix` mode, as in expo-audio.
 *
 * @param mode The fields to change.
 * @returns A promise that settles once the session is set.
 */
export async function setAudioModeAsync(mode: Partial<AudioMode>): Promise<void> {
  const interruption = mode.interruptionMode ?? mode.interruptionModeAndroid;
  if (mode.shouldPlayInBackground === undefined && interruption === undefined) return;
  if (mode.shouldPlayInBackground !== undefined) {
    audioMode.background = mode.shouldPlayInBackground;
  }
  if (interruption !== undefined) audioMode.interruption = interruption;
  await setAudioSession({
    background: audioMode.background,
    interruption: audioMode.interruption === "mixWithOthers"
      ? "mix"
      : audioMode.interruption === "duckOthers"
      ? "duck"
      : "exclusive",
  });
}

/**
 * Activate or deactivate the audio session: there is none on the web.
 *
 * @param _active Whether active.
 * @returns A promise that settles at once.
 */
export function setIsAudioActiveAsync(_active: boolean): Promise<void> {
  return Promise.resolve();
}

/**
 * The microphone permission (the browser's).
 *
 * @returns The permission.
 */
export async function getRecordingPermissionsAsync(): Promise<PermissionResponse> {
  return permissionResponse(await webPermission("microphone"));
}

/**
 * Ask for the microphone (a `getUserMedia` call, stopped at once).
 *
 * @returns The permission.
 */
export async function requestRecordingPermissionsAsync(): Promise<PermissionResponse> {
  return permissionResponse(await requestMediaPermission({ audio: true }));
}

/** How a playlist repeats: not at all, the current track, or the whole list. */
export type AudioPlaylistLoopMode = "none" | "single" | "all";

/**
 * The type of expo-audio's playlist. Playlists are not provided here (`useAudioPlaylist` and
 * `createAudioPlaylist` are not exported): constructing this stand-in throws. Queue
 * {@linkcode AudioPlayer}s instead.
 */
export class AudioPlaylist {
  /** The playlist's id. */
  declare id: string;
  /** The current track's index. */
  declare readonly currentIndex: number;
  /** How many tracks there are. */
  declare readonly trackCount: number;
  /** The tracks. */
  declare readonly sources: unknown[];
  /** Whether it is playing. */
  declare playing: boolean;
  /** Whether it is muted. */
  declare muted: boolean;
  /** Whether the current track is loaded. */
  declare isLoaded: boolean;
  /** Whether it is buffering. */
  declare isBuffering: boolean;
  /** The position in the current track, in seconds. */
  declare currentTime: number;
  /** The current track's length, in seconds. */
  declare duration: number;
  /** The volume, 0 to 1. */
  declare volume: number;
  /** The playback rate. */
  declare playbackRate: number;
  /** How it repeats. */
  declare loop: AudioPlaylistLoopMode;
  /** The current status. */
  declare currentStatus: Record<string, unknown>;
  /** Play. */
  declare play: () => void;
  /** Pause. */
  declare pause: () => void;
  /** Go to the next track. */
  declare next: () => void;
  /** Go to the previous track. */
  declare previous: () => void;
  /** Go to a track. */
  declare skipTo: (index: number) => void;
  /** Seek in the current track. */
  declare seekTo: (seconds: number) => Promise<void>;
  /** Append a track. */
  declare add: (source: AudioSource) => void;
  /** Insert a track. */
  declare insert: (source: AudioSource, index: number) => void;
  /** Remove a track. */
  declare remove: (index: number) => void;
  /** Remove every track. */
  declare clear: () => void;
  /** Release it. */
  declare destroy: () => void;

  /**
   * Always throws: playlists are not provided on the web.
   *
   * @param _sources The tracks.
   * @param _updateInterval The status interval.
   * @param _loop How it repeats.
   */
  constructor(_sources: AudioSource[], _updateInterval: number, _loop: AudioPlaylistLoopMode) {
    throw nativeOnly("expo-audio", "AudioPlaylist");
  }
}

/**
 * The type of expo-audio's raw PCM input stream. Streams are not provided here
 * (`useAudioStream` is not exported): constructing this stand-in throws. Record with
 * {@linkcode AudioRecorder}, or read the microphone through Web Audio.
 */
export class AudioStream {
  /** The stream's id. */
  declare id: string;
  /** The sample rate, in Hz. */
  declare readonly sampleRate: number;
  /** The channel count. */
  declare readonly channels: number;
  /** Whether it is streaming. */
  declare readonly isStreaming: boolean;
  /** Start streaming. */
  declare start: () => Promise<void>;
  /** Stop streaming. */
  declare stop: () => void;

  /**
   * Always throws: audio streams are not provided on the web.
   *
   * @param _options The sample rate, channel count and encoding.
   */
  constructor(_options: { sampleRate: number; channels: number; encoding: string }) {
    throw nativeOnly("expo-audio", "AudioStream");
  }
}

/**
 * The type of expo-audio's native module (what `requireNativeModule("ExpoAudio")` returns).
 * There is no native module on the web: constructing this stand-in throws. Use the package's
 * functions and {@linkcode AudioPlayer} / {@linkcode AudioRecorder} instead.
 */
export class NativeAudioModule {
  /** Activate or deactivate the audio session. */
  declare setIsAudioActiveAsync: (active: boolean) => Promise<void>;
  /** Set the audio mode. */
  declare setAudioModeAsync: (mode: Partial<AudioMode>) => Promise<void>;
  /** Request the recording permission. */
  declare requestRecordingPermissionsAsync: () => Promise<PermissionResponse>;
  /** Request the notification permission (lock-screen controls). */
  declare requestNotificationPermissionsAsync: () => Promise<PermissionResponse>;
  /** The recording permission. */
  declare getRecordingPermissionsAsync: () => Promise<PermissionResponse>;
  /** Preload a source. */
  declare preload: (source: AudioSource, preferredForwardBufferDuration: number) => Promise<void>;
  /** Drop a preloaded source. */
  declare clearPreloadedSource: (source: AudioSource) => Promise<void>;
  /** Drop every preloaded source. */
  declare clearAllPreloadedSources: () => Promise<void>;
  /** The preloaded sources. */
  declare getPreloadedSources: () => Promise<string[]>;
  /** The player class. */
  declare readonly AudioPlayer: typeof AudioPlayer;
  /** The recorder class. */
  declare readonly AudioRecorder: typeof AudioRecorder;
  /** The playlist class. */
  declare readonly AudioPlaylist: typeof AudioPlaylist;
  /** The stream class. */
  declare readonly AudioStream: typeof AudioStream;

  /** Always throws: there is no native audio module on the web. */
  constructor() {
    throw nativeOnly("expo-audio", "NativeAudioModule");
  }
}

/**
 * expo-audio's native module object (`AudioModule`), for code that constructs the classes
 * through it (`new AudioModule.AudioRecorder(options)`) or calls its functions. The classes and
 * the session and permission calls are the ones this module exports; preloading and the
 * notification permission are not provided and reject with a `nativeOnly` error.
 */
export const AudioModule: NativeAudioModule = {
  setIsAudioActiveAsync,
  setAudioModeAsync,
  requestRecordingPermissionsAsync,
  getRecordingPermissionsAsync,
  requestNotificationPermissionsAsync: () =>
    Promise.reject(nativeOnly("expo-audio", "requestNotificationPermissionsAsync")),
  preload: () => Promise.reject(nativeOnly("expo-audio", "preload")),
  clearPreloadedSource: () => Promise.reject(nativeOnly("expo-audio", "clearPreloadedSource")),
  clearAllPreloadedSources: () =>
    Promise.reject(nativeOnly("expo-audio", "clearAllPreloadedSources")),
  getPreloadedSources: () => Promise.reject(nativeOnly("expo-audio", "getPreloadedSources")),
  AudioPlayer,
  AudioRecorder,
  AudioPlaylist,
  AudioStream,
};
