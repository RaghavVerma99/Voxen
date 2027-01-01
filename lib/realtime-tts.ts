import { performance } from "node:perf_hooks";
import WebSocket from "ws";
import { config } from "./config";
import { AppError } from "./errors";
import { errorMessage } from "./logger";

const REALTIME_ENDPOINT = "wss://api.openai.com/v1/realtime";
const REALTIME_OUTPUT_FORMAT = { type: "audio/pcm", rate: 24000 };
const MAX_USES_PER_CONNECTION = 20;
const IDLE_CLOSE_MS = 10_000;

interface RealtimeEvent {
  type?: string;
  delta?: string;
  response?: { status?: string } & Record<string, unknown>;
}

function toAbortError(): Error {
  const err = new Error("The speech request was cancelled.");
  err.name = "AbortError";
  return err;
}

function pcmToWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(24000 * 2, 28);
  header.writeUInt16LE(16, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

interface PendingRequest {
  text: string;
  resolve: (audioBase64: string) => void;
  reject: (err: Error) => void;
  sent: boolean;
  audioBase64: string;
  firstAudioRecorded: boolean;
  startedAt: number;
  cleanup: () => void;
}

interface TurnPool {
  idle: RealtimeTtsConnection[];
  closing: boolean;
}

const turnPools = new Map<string, TurnPool>();

function recordFirstAudio(durationMs: number): void {
  void import("./telemetry")
    .then(({ recordTiming }) => recordTiming("tts.first_audio", durationMs))
    .catch(() => {});
}

/**
 * One persistent Realtime WebSocket. A connection is configured once, then
 * serial responses reuse the same session, avoiding a fresh TLS/WebSocket
 * handshake and `session.update` for every spoken sentence in a turn.
 */
class RealtimeTtsConnection {
  readonly socket: WebSocket;
  private ready = false;
  private configured = false;
  private closed = false;
  private busy = false;
  private uses = 0;
  private pending: PendingRequest | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.socket = new WebSocket(
      `${REALTIME_ENDPOINT}?model=${encodeURIComponent(config.realtimeTtsModel)}`,
      { headers: { Authorization: `Bearer ${config.openaiApiKey}` } },
    );
    this.socket.on("message", (data: unknown) => this.onMessage(data));
    this.socket.on("error", (err: Error) => this.fail(err));
    this.socket.on("close", (code: number) => {
      this.fail(
        new AppError(
          "TTS_FAILED",
          `Realtime session closed before speech finished (code ${code}).`,
          502,
        ),
      );
    });
  }

  isUsable(): boolean {
    return !this.closed && !this.busy && this.uses < MAX_USES_PER_CONNECTION;
  }

  clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  setIdleTimer(callback: () => void): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      callback();
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private send(payload: Record<string, unknown>): void {
    this.socket.send(JSON.stringify(payload));
  }

  private startPending(): void {
    const pending = this.pending;
    if (!pending || pending.sent || this.closed) return;
    pending.sent = true;
    if (!this.configured) {
      this.configured = true;
      this.send({
        type: "session.update",
        session: {
          type: "realtime",
          instructions: config.realtimeTtsInstructions,
          output_modalities: ["audio"],
          audio: {
            input: { format: REALTIME_OUTPUT_FORMAT, turn_detection: null },
            output: { format: REALTIME_OUTPUT_FORMAT, voice: config.realtimeTtsVoice },
          },
        },
      });
    }
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: pending.text }],
      },
    });
    this.send({
      type: "response.create",
      response: { output_modalities: ["audio"] },
    });
  }

  request(
    text: string,
    signal?: AbortSignal,
    timeoutMs = config.openaiTimeoutMs,
  ): Promise<string> {
    if (this.busy || this.closed) {
      return Promise.reject(new AppError("TTS_FAILED", "TTS connection is busy.", 502));
    }
    if (signal?.aborted) return Promise.reject(toAbortError());

    this.busy = true;
    this.uses += 1;
    this.clearIdleTimer();

    return new Promise<string>((resolve, reject) => {
      const abort = (): void => this.fail(toAbortError(), true);
      const timer = setTimeout(() => {
        this.fail(new AppError("TTS_FAILED", "Realtime speech timed out.", 502), true);
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      const onAbort = (): void => abort();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const cleanup = (): void => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      this.pending = {
        text,
        resolve,
        reject,
        sent: false,
        audioBase64: "",
        firstAudioRecorded: false,
        startedAt: performance.now(),
        cleanup,
      };
      if (this.ready) this.startPending();
    });
  }

  private onMessage(data: unknown): void {
    let event: RealtimeEvent;
    try {
      const payload =
        typeof data === "string"
          ? data
          : Buffer.from(data as Buffer).toString("utf8");
      event = JSON.parse(payload) as RealtimeEvent;
    } catch {
      return;
    }

    if (event.type === "session.created") {
      if (this.ready) return;
      this.ready = true;
      this.startPending();
      return;
    }

    if (event.type === "response.output_audio.delta" && typeof event.delta === "string") {
      const pending = this.pending;
      if (!pending) return;
      pending.audioBase64 += event.delta;
      if (!pending.firstAudioRecorded) {
        pending.firstAudioRecorded = true;
        recordFirstAudio(performance.now() - pending.startedAt);
      }
      return;
    }

    if (event.type === "response.done") {
      const status = event.response?.status;
      if (status && status !== "completed") {
        this.fail(new AppError("TTS_FAILED", `Realtime response ${status}`, 502), true);
        return;
      }
      const pending = this.pending;
      if (!pending) return;
      this.pending = null;
      pending.cleanup();
      this.busy = false;
      try {
        const wav = pcmToWav(Buffer.from(pending.audioBase64, "base64"));
        pending.resolve(wav.toString("base64"));
      } catch (err) {
        pending.reject(new AppError("TTS_FAILED", errorMessage(err), 502));
      }
    }
  }

  private fail(err: Error, destroy = false): void {
    const pending = this.pending;
    this.pending = null;
    this.busy = false;
    if (pending) {
      pending.cleanup();
      pending.reject(
        err.name === "AbortError" ? err : new AppError("TTS_FAILED", errorMessage(err), 502),
      );
    }
    if (destroy || err.name === "AbortError") this.destroy();
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    try {
      this.socket.close();
    } catch {
      // The socket may already be closed during teardown.
    }
  }
}

function poolFor(turnId: string): TurnPool {
  let pool = turnPools.get(turnId);
  if (!pool) {
    pool = { idle: [], closing: false };
    turnPools.set(turnId, pool);
  }
  return pool;
}

function removeIdle(pool: TurnPool, connection: RealtimeTtsConnection): void {
  const index = pool.idle.indexOf(connection);
  if (index >= 0) pool.idle.splice(index, 1);
}

function acquire(turnId?: string): RealtimeTtsConnection {
  if (turnId) {
    const pool = poolFor(turnId);
    while (pool.idle.length > 0) {
      const candidate = pool.idle.pop()!;
      candidate.clearIdleTimer();
      if (candidate.isUsable()) return candidate;
      candidate.destroy();
    }
  }
  return new RealtimeTtsConnection();
}

function release(connection: RealtimeTtsConnection, turnId?: string): void {
  if (!turnId) {
    connection.destroy();
    return;
  }
  const pool = turnPools.get(turnId);
  if (!pool || pool.closing || !connection.isUsable()) {
    connection.destroy();
    return;
  }
  pool.idle.push(connection);
  connection.setIdleTimer(() => {
    removeIdle(pool, connection);
    connection.destroy();
  });
}

/** Closes idle pooled sockets for one streamed turn. */
export function releaseRealtimeSpeechTurn(turnId: string): void {
  const pool = turnPools.get(turnId);
  if (!pool) return;
  pool.closing = true;
  for (const connection of pool.idle.splice(0)) {
    connection.clearIdleTimer();
    connection.destroy();
  }
  if (pool.idle.length === 0) turnPools.delete(turnId);
}

/** Test/teardown helper: closes every pooled connection. */
export function closeAllRealtimeTtsConnections(): void {
  for (const turnId of turnPools.keys()) {
    releaseRealtimeSpeechTurn(turnId);
  }
}

export interface RealtimeSpeechOptions {
  /** Shared by all sentences in one streamed turn so the socket is reused. */
  turnId?: string;
}

/**
 * Narration through the Realtime API (`gpt-realtime-2.1-mini`). The deprecated
 * Speech API shuts down on January 6, 2027, so sentence-level TTS runs as a
 * Realtime response: the text becomes an input message and the model streams
 * base64 PCM audio back, which is wrapped in a WAV container for playback.
 *
 * When `options.turnId` is supplied, sentences in that turn reuse one WebSocket
 * session; without it, a single request gets its own short-lived connection.
 */
export async function synthesizeSpeechRealtime(
  text: string,
  signal?: AbortSignal,
  options: RealtimeSpeechOptions = {},
): Promise<string> {
  const connection = acquire(options.turnId);
  try {
    const audio = await connection.request(text, signal);
    release(connection, options.turnId);
    return audio;
  } catch (err) {
    connection.destroy();
    if (err instanceof AppError) throw err;
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw err;
    }
    throw new AppError("TTS_FAILED", errorMessage(err), 502);
  }
}
