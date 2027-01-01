import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { meterRealtimeUsage } from "./billing";
import { config } from "./config";
import { AppError } from "./errors";
import type { IdentityContext } from "./identity";
import { logWarning, redactSessionId } from "./logger";
import { stateBackend, type StateDocument, type StoredRealtimeUsage } from "./state";
import { incrementCounter } from "./telemetry";

export interface RealtimeUsage extends StoredRealtimeUsage {}

const MAX_TRACKED_SESSIONS = 1_000;
const MAX_CACHED_TOOL_CALLS = 100;
const MIN_RESERVATION_TTL_MS = 60 * 60 * 1_000;

function reservationTtlMs(): number {
  return Math.max(MIN_RESERVATION_TTL_MS, config.realtimeToolTokenTtlMs * 4);
}

function hashClient(client: string): string {
  return createHash("sha256").update(client).digest("hex");
}

function clientHashFor(client?: string): string {
  return client ? hashClient(client) : "anonymous";
}

/** Best-effort observable signal; never creates an unhandled rejection. */
function logAnomaly(
  kind: string,
  fields: Record<string, unknown> = {},
): void {
  logWarning("realtime.anomaly", { kind, ...fields });
  void incrementCounter(`realtime.anomaly.${kind}`).catch(() => {});
}

function isReservationLive(createdAt: string, now: number): boolean {
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && now - created <= reservationTtlMs();
}

function activeReservationsFor(
  document: StateDocument,
  clientHash: string,
  now: number,
): number {
  let count = 0;
  for (const record of Object.values(document.realtime)) {
    for (const reservation of record.reservations ?? []) {
      if (reservation.clientHash !== clientHash) continue;
      if (isReservationLive(reservation.createdAt, now)) count += 1;
    }
  }
  return count;
}

function setIpCount(
  document: StateDocument,
  clientHash: string,
  sessions: number,
  now: string,
): void {
  if (sessions <= 0) {
    delete document.realtimeIps[clientHash];
    return;
  }
  document.realtimeIps[clientHash] = { sessions, updatedAt: now };
}

function get(document: StateDocument, sessionId: string): StoredRealtimeUsage {
  let record = document.realtime[sessionId];
  if (!record) {
    record = {
      sessions: 0,
      audioSeconds: 0,
      outputTokens: 0,
      updatedAt: new Date().toISOString(),
    };
    document.realtime[sessionId] = record;
    const keys = Object.keys(document.realtime);
    if (keys.length > MAX_TRACKED_SESSIONS) {
      const oldest = keys[0];
      if (oldest !== undefined && oldest !== sessionId) {
        delete document.realtime[oldest];
      }
    }
  }
  return record;
}

/**
 * Reserves one WebRTC session before an ephemeral token is minted. The
 * reservation records a hashed client address so per-network limits and
 * anomalous usage can be attributed without storing raw addresses.
 */
export async function startRealtimeSession(
  sessionId: string,
  client?: string,
): Promise<void> {
  const clientHash = clientHashFor(client);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  try {
    await stateBackend().write((document) => {
      const record = get(document, sessionId);
      if (record.sessions >= config.realtimeMaxSessions) {
        throw new AppError(
          "BUDGET_EXHAUSTED",
          "Realtime session limit reached for this conversation.",
          429,
        );
      }
      if (config.realtimeMaxSessionsPerIp > 0) {
        const active = activeReservationsFor(document, clientHash, nowMs);
        if (active >= config.realtimeMaxSessionsPerIp) {
          throw new AppError(
            "BUDGET_EXHAUSTED",
            "Realtime session limit reached for this network.",
            429,
          );
        }
      }

      record.sessions += 1;
      record.reservations = [
        ...(record.reservations ?? []),
        { clientHash, createdAt: now },
      ];
      record.updatedAt = now;
      setIpCount(
        document,
        clientHash,
        activeReservationsFor(document, clientHash, nowMs),
        now,
      );
    });
  } catch (err) {
    if (err instanceof AppError && err.code === "BUDGET_EXHAUSTED") {
      logAnomaly("session_limit", {
        sessionHash: redactSessionId(sessionId),
        clientHash: clientHash.slice(0, 12),
      });
    }
    throw err;
  }
}

/** Refunds a reservation when upstream token creation fails or a call ends. */
export async function releaseRealtimeSession(sessionId: string): Promise<void> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  await stateBackend().write((document) => {
    const record = document.realtime[sessionId];
    if (!record || record.sessions === 0) return;
    record.sessions = Math.max(0, record.sessions - 1);
    record.updatedAt = now;
    const reservations = record.reservations ?? [];
    const removed = reservations.pop();
    if (reservations.length > 0) record.reservations = reservations;
    else delete record.reservations;
    if (removed) {
      setIpCount(
        document,
        removed.clientHash,
        activeReservationsFor(document, removed.clientHash, nowMs),
        now,
      );
    }
    if (
      record.sessions === 0 &&
      record.audioSeconds === 0 &&
      record.outputTokens === 0
    ) {
      delete document.realtime[sessionId];
    }
  });
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Fixed-length SHA-256 hex hashes can be compared with a constant-time check. */
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sameTokenHash(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function hasActiveReservation(
  record: StoredRealtimeUsage,
  now = Date.now(),
): boolean {
  if (record.sessions <= 0) return false;
  const reservations = record.reservations ?? [];
  // Legacy records created before per-reservation tracking have no entry;
  // their session counter is still the authoritative reservation signal.
  if (reservations.length === 0) return true;
  return reservations.some((item) => isReservationLive(item.createdAt, now));
}

function tokenMatches(
  record: StoredRealtimeUsage,
  token: string,
  now = Date.now(),
): boolean {
  const expiresAt = record.toolTokenExpiresAt
    ? Date.parse(record.toolTokenExpiresAt)
    : Number.NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  return sameTokenHash(hashToken(token), record.toolTokenHash ?? "");
}

/**
 * Mints a one-time, session-scoped token that authorizes tool execution. The
 * hash stays server-side; minting requires a live server-side Realtime
 * reservation, so direct callers cannot obtain a tool token out of band.
 */
export async function mintRealtimeToolToken(
  sessionId: string,
  ttlMs?: number,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  const expiresAt = new Date(
    now + Math.max(0, ttlMs ?? config.realtimeToolTokenTtlMs),
  ).toISOString();
  try {
    await stateBackend().write((document) => {
      const record = document.realtime[sessionId];
      if (!record || !hasActiveReservation(record, now)) {
        throw new AppError(
          "REALTIME_TOKEN_INVALID",
          "A live Realtime reservation is required before minting a tool token.",
          401,
        );
      }
      record.toolTokenHash = hashToken(token);
      record.toolTokenExpiresAt = expiresAt;
      record.updatedAt = new Date(now).toISOString();
      return { ...record };
    });
  } catch (err) {
    if (err instanceof AppError && err.code === "REALTIME_TOKEN_INVALID") {
      logAnomaly("tool_token_without_reservation", {
        sessionHash: redactSessionId(sessionId),
      });
    }
    throw err;
  }
  return token;
}

/**
 * True only for a session with a live reservation, the matching tool token,
 * and an unused budget. Callers must still enforce call_id idempotency.
 */
export async function hasValidRealtimeToolToken(
  sessionId: string,
  token: string,
): Promise<boolean> {
  const record = await stateBackend().read(
    (document) => document.realtime[sessionId] ?? null,
  );
  if (!record) return false;
  const now = Date.now();
  return hasActiveReservation(record, now) && tokenMatches(record, token, now);
}

export interface RealtimeToolAuthorization {
  /** Cached tool output when this call_id was already executed. */
  cached: string | null;
}

/**
 * Verifies a Realtime tool call against the server-side reservation, tool
 * token, and remaining budget, and returns any cached idempotent output for
 * the same provider call_id.
 */
export async function authorizeRealtimeToolCall(
  sessionId: string,
  token: string,
  callId: string,
): Promise<RealtimeToolAuthorization> {
  const result = await stateBackend().read((document) => {
    const record = document.realtime[sessionId];
    const now = Date.now();
    if (
      !record ||
      !hasActiveReservation(record, now) ||
      !tokenMatches(record, token, now)
    ) {
      return { kind: "invalid" as const };
    }
    if (
      record.audioSeconds >= config.realtimeMaxAudioSeconds ||
      record.outputTokens >= config.realtimeMaxOutputTokens
    ) {
      return { kind: "budget" as const };
    }
    const cached = record.toolCalls?.[callId];
    return {
      kind: "ok" as const,
      cached: typeof cached === "string" ? cached : null,
    };
  });
  if (result.kind === "invalid") {
    throw new AppError(
      "REALTIME_TOKEN_INVALID",
      "The realtime token is invalid, expired, or has no live reservation.",
      401,
    );
  }
  if (result.kind === "budget") {
    logAnomaly("tool_budget_exhausted", {
      sessionHash: redactSessionId(sessionId),
    });
    throw new AppError(
      "BUDGET_EXHAUSTED",
      "Realtime audio or token budget exceeded for this conversation.",
      429,
    );
  }
  return { cached: result.cached };
}

/** Stores a tool result so a repeated provider call_id returns the same output. */
export async function storeRealtimeToolCall(
  sessionId: string,
  callId: string,
  output: string,
): Promise<void> {
  await stateBackend().write((document) => {
    const record = document.realtime[sessionId];
    if (!record) return;
    const toolCalls = { ...record.toolCalls };
    toolCalls[callId] = output.slice(0, 32_000);
    const keys = Object.keys(toolCalls);
    while (keys.length > MAX_CACHED_TOOL_CALLS) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete toolCalls[oldest];
    }
    record.toolCalls = toolCalls;
    record.updatedAt = new Date().toISOString();
  });
}

/**
 * Records final usage reported by the browser. These numbers are
 * client-metered: this endpoint enforces caps after the fact and flags
 * anomalies, but the OpenAI Realtime session itself is not proxied or capped
 * provider-side. Deployments needing hard real-time cutoffs must front the
 * WebRTC/SDP exchange or enforce provider billing limits.
 */
export async function recordRealtimeUsage(
  sessionId: string,
  input: { audioSeconds?: unknown; outputTokens?: unknown },
  identity?: IdentityContext | null,
): Promise<RealtimeUsage> {
  const audioSeconds = input.audioSeconds ?? 0;
  const outputTokens = input.outputTokens ?? 0;
  if (!validNumber(audioSeconds) || !validNumber(outputTokens)) {
    logAnomaly("invalid_usage", {
      sessionHash: redactSessionId(sessionId),
    });
    throw new AppError(
      "INVALID_BODY",
      "Usage values must be non-negative numbers.",
      400,
    );
  }

  const before = await stateBackend().read(
    (document) => document.realtime[sessionId] ?? null,
  );
  if (!before || !hasActiveReservation(before)) {
    logAnomaly("usage_without_reservation", {
      sessionHash: redactSessionId(sessionId),
      audioSeconds,
      outputTokens,
    });
  }

  try {
    return await stateBackend().write((document) => {
      const record = get(document, sessionId);
      const nextAudio = record.audioSeconds + audioSeconds;
      const nextTokens = record.outputTokens + outputTokens;
      if (
        nextAudio > config.realtimeMaxAudioSeconds ||
        nextTokens > config.realtimeMaxOutputTokens
      ) {
        throw new AppError(
          "BUDGET_EXHAUSTED",
          "Realtime audio or token budget exceeded for this conversation.",
          429,
        );
      }

      record.audioSeconds = nextAudio;
      record.outputTokens = nextTokens;
      record.updatedAt = new Date().toISOString();
      if (identity) {
        meterRealtimeUsage(document, identity, { audioSeconds, outputTokens });
      }
      return { ...record };
    });
  } catch (err) {
    if (err instanceof AppError && err.code === "BUDGET_EXHAUSTED") {
      logAnomaly("usage_over_budget", {
        sessionHash: redactSessionId(sessionId),
        audioSeconds,
        outputTokens,
      });
    }
    throw err;
  }
}

export async function realtimeUsageSnapshot(
  sessionId: string,
): Promise<RealtimeUsage | null> {
  return stateBackend().read((document) => {
    const record = document.realtime[sessionId];
    return record ? { ...record } : null;
  });
}

export async function resetRealtimeBudget(): Promise<void> {
  await stateBackend().reset("realtime");
  await stateBackend().reset("realtimeIps");
}
