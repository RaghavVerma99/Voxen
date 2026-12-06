import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { meterRealtimeUsage } from "./billing";
import { config } from "./config";
import { AppError } from "./errors";
import type { IdentityContext } from "./identity";
import { stateBackend, type StateDocument, type StoredRealtimeUsage } from "./state";

export interface RealtimeUsage extends StoredRealtimeUsage {}

const MAX_TRACKED_SESSIONS = 1_000;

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

/** Reserves one WebRTC session before an ephemeral token is minted. */
export async function startRealtimeSession(sessionId: string): Promise<void> {
  await stateBackend().write((document) => {
    const record = get(document, sessionId);
    if (record.sessions >= config.realtimeMaxSessions) {
      throw new AppError(
        "BUDGET_EXHAUSTED",
        "Realtime session limit reached for this conversation.",
        429,
      );
    }
    record.sessions += 1;
    record.updatedAt = new Date().toISOString();
  });
}

/** Refunds a reservation when upstream token creation fails. */
export async function releaseRealtimeSession(sessionId: string): Promise<void> {
  await stateBackend().write((document) => {
    const record = document.realtime[sessionId];
    if (!record || record.sessions === 0) return;
    record.sessions -= 1;
    record.updatedAt = new Date().toISOString();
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

/**
 * Mints a one-time, session-scoped token that authorizes tool execution. The
 * hash stays server-side; the raw token is returned once to the browser and can
 * only be used against the session it was minted for.
 */
export async function mintRealtimeToolToken(
  sessionId: string,
  ttlMs?: number,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + Math.max(0, ttlMs ?? config.realtimeToolTokenTtlMs)).toISOString();
  await stateBackend().write((document) => {
    const record = get(document, sessionId);
    record.toolTokenHash = hashToken(token);
    record.toolTokenExpiresAt = expiresAt;
    return { ...record };
  });
  return token;
}

/**
 * True only for the session that minted the token and only before it expires.
 */
export async function hasValidRealtimeToolToken(
  sessionId: string,
  token: string,
): Promise<boolean> {
  const record = await stateBackend().read((document) =>
    document.realtime[sessionId] ?? null,
  );
  if (!record) return false;
  const expiresAt = record.toolTokenExpiresAt
    ? Date.parse(record.toolTokenExpiresAt)
    : Number.NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;
  return sameTokenHash(hashToken(token), record.toolTokenHash ?? "");
}

/**
 * Records final usage reported by the browser. The client's numbers are a
 * best-effort accounting signal; hard limits are also enforced by the session
 * configuration on the provider side.
 */
export async function recordRealtimeUsage(
  sessionId: string,
  input: { audioSeconds?: unknown; outputTokens?: unknown },
  identity?: IdentityContext | null,
): Promise<RealtimeUsage> {
  const audioSeconds = input.audioSeconds ?? 0;
  const outputTokens = input.outputTokens ?? 0;
  if (!validNumber(audioSeconds) || !validNumber(outputTokens)) {
    throw new AppError(
      "INVALID_BODY",
      "Usage values must be non-negative numbers.",
      400,
    );
  }

  const usage = await stateBackend().write((document) => {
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

  return usage;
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
}
