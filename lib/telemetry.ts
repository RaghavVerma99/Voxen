import { performance } from "node:perf_hooks";
import { config } from "./config";
import { errorMessage, logWarning, redactSessionId } from "./logger";
import { stateBackend } from "./state";

/**
 * Persists a best-effort metric without ever creating an unhandled rejection.
 * Telemetry must not be able to crash a turn (or the process) when the shared
 * state backend is briefly unavailable.
 */
function bestEffort(promise: Promise<unknown>, label: string): void {
  void promise.catch((err) => {
    logWarning("telemetry.write_failed", {
      label,
      message: errorMessage(err),
    });
  });
}

export const MILESTONES = [
  "transcript",
  "first_delta",
  "done",
  "first_audio",
  "complete",
] as const;

export const STAGES = ["stt", "llm", "tts"] as const;

export type Milestone = (typeof MILESTONES)[number];
export type Stage = (typeof STAGES)[number];
export type TurnTransport = "http" | "sse" | "realtime";

/** Browser-measured markers for a live turn, replayed into the shared registry. */
export interface TurnReplay {
  totalMs?: number;
  milestonesMs?: Partial<Record<Milestone, number>>;
  stagesMs?: Partial<Record<Stage, number>>;
}

export interface TurnSnapshot {
  requestId: string;
  sessionHash?: string;
  transport?: TurnTransport;
  status: "ok" | "error";
  errorCode?: string;
  totalMs: number;
  milestonesMs: Partial<Record<Milestone, number>>;
  stagesMs: Partial<Record<Stage, number>>;
}

interface TimingStats {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export interface MetricsSnapshot {
  counters: Record<string, number>;
  timings: Record<string, TimingStats>;
}

const MAX_SAMPLES = 500;

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * ratio) - 1),
  );
  return round(sorted[index]);
}

export async function recordTiming(name: string, durationMs: number): Promise<void> {
  await stateBackend().write((document) => {
    const values = document.samples[name] ?? [];
    values.push(Math.max(0, durationMs));
    if (values.length > MAX_SAMPLES) values.shift();
    document.samples[name] = values;
  });
}

export async function incrementCounter(name: string, by = 1): Promise<void> {
  await stateBackend().write((document) => {
    document.counters[name] = (document.counters[name] ?? 0) + by;
  });
}

export async function telemetrySnapshot(): Promise<MetricsSnapshot> {
  return stateBackend().read((document) => {
    const timings: Record<string, TimingStats> = {};
    for (const [name, values] of Object.entries(document.samples)) {
      timings[name] = {
        count: values.length,
        p50: percentile(values, 0.5),
        p95: percentile(values, 0.95),
        max: round(Math.max(...values)),
      };
    }
    return {
      counters: Object.fromEntries(
        Object.entries(document.counters).sort(([a], [b]) => a.localeCompare(b)),
      ),
      timings: Object.fromEntries(
        Object.entries(timings).sort(([a], [b]) => a.localeCompare(b)),
      ),
    };
  });
}

export async function resetTelemetry(): Promise<void> {
  const backend = stateBackend();
  await backend.reset("counters");
  await backend.reset("samples");
}

/** Stable error label for trace counters, without importing the HTTP layer. */
export function errorCodeOf(err: unknown): string {
  if (
    err instanceof Error &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    return (err as { code: string }).code;
  }
  return "INTERNAL";
}

export interface TurnTelemetry {
  milestone(name: Milestone): void;
  stage(name: Stage): () => void;
  finish(errorCode?: string): TurnSnapshot;
  snapshot(): TurnSnapshot;
}

/**
 * One trace per streamed turn. `requestId` correlates the structured logs;
 * the session is pre-hashed because ids are bearer tokens for conversations.
 */
export function startTurnTrace(options: {
  requestId: string;
  sessionId?: string;
  sessionHash?: string;
  transport?: TurnTransport;
  replay?: TurnReplay;
}): TurnTelemetry {
  const sessionHash =
    options.sessionHash ??
    (options.sessionId ? redactSessionId(options.sessionId) : undefined);
  const startedAt = performance.now();
  const milestonesMs: Partial<Record<Milestone, number>> = {};
  const stagesMs: Partial<Record<Stage, number>> = {};
  for (const name of MILESTONES) {
    const value = options.replay?.milestonesMs?.[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      milestonesMs[name] = round(value);
    }
  }
  for (const name of STAGES) {
    const value = options.replay?.stagesMs?.[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      stagesMs[name] = round(value);
      bestEffort(recordTiming(`stage.${name}`, value), `stage.${name}`);
    }
  }
  const replayTotal = options.replay?.totalMs;
  const replayedTotal =
    typeof replayTotal === "number" && Number.isFinite(replayTotal) && replayTotal >= 0
      ? round(replayTotal)
      : undefined;
  let errorCode: string | undefined;
  let finalTotal = replayedTotal ?? 0;
  let finished = false;

  const base = (): Omit<TurnSnapshot, "status" | "totalMs"> => ({
    requestId: options.requestId,
    ...(sessionHash ? { sessionHash } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(errorCode ? { errorCode } : {}),
    milestonesMs: { ...milestonesMs },
    stagesMs: { ...stagesMs },
  });

  return {
    milestone(name) {
      if (milestonesMs[name] !== undefined) return;
      milestonesMs[name] = round(performance.now() - startedAt);
    },
    stage(name) {
      const start = performance.now();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        const duration = performance.now() - start;
        stagesMs[name] = round((stagesMs[name] ?? 0) + duration);
        bestEffort(recordTiming(`stage.${name}`, duration), `stage.${name}`);
      };
    },
    finish(code) {
      if (finished) return this.snapshot();
      finished = true;
      errorCode = code;
      finalTotal = replayedTotal ?? performance.now() - startedAt;
      // Telemetry persistence is best-effort; the trace snapshot is returned
      // synchronously so streaming code never blocks on the state backend.
      bestEffort(recordTiming("turn.total", finalTotal), "turn.total");
      bestEffort(
        incrementCounter(code ? `turn.error.${code}` : "turn.ok"),
        "turn.status",
      );
      if (options.transport) {
        bestEffort(
          incrementCounter(`turn.transport.${options.transport}`),
          "turn.transport",
        );
      }
      if (config.otelExporterEndpoint) {
        const finished = this.snapshot();
        void import("./observability")
          .then(({ exportTurnTrace }) => exportTurnTrace(finished))
          .catch((err) => {
            logWarning("otel.export_failed", { message: errorMessage(err) });
          });
      }
      return this.snapshot();
    },
    snapshot() {
      return {
        ...base(),
        status: errorCode ? "error" : "ok",
        totalMs: round(
          finished
            ? finalTotal
            : (replayedTotal ?? performance.now() - startedAt),
        ),
      };
    },
  };
}
