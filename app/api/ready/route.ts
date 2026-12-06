import { randomUUID } from "node:crypto";
import {
  config,
  configErrors,
  isAiConfigured,
  isProductionAccessMisconfigured,
  ttsProviderChain,
} from "@/lib/config";
import { stateBackend } from "@/lib/state";
import { jsonOk } from "@/lib/http";

// Env is read at request time; never bake a build-time readiness result.
export const dynamic = "force-dynamic";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("state_health_timeout")), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Readiness probe for orchestrators. Liveness stays at /api/health; this
 * endpoint fails when the process is up but cannot safely serve requests, so a
 * dead or degraded shared state backend must not receive paid traffic.
 * The TTS chain is reported so a deployment can confirm its migration state.
 */
export async function GET() {
  const requestId = randomUUID();

  if (!isAiConfigured()) {
    return jsonOk({ status: "not_ready", reason: "ai_not_configured" }, requestId, 503);
  }

  if (isProductionAccessMisconfigured()) {
    return jsonOk(
      { status: "not_ready", reason: "access_code_not_configured" },
      requestId,
      503,
    );
  }

  const problems = configErrors();
  if (problems.length > 0) {
    return jsonOk(
      { status: "not_ready", reason: "invalid_config", details: problems },
      requestId,
      503,
    );
  }

  const timeoutMs = Math.max(100, Math.floor(config.stateHealthCheckTimeoutMs) || 2000);
  let stateHealthy = true;
  try {
    await withTimeout(stateBackend().health(), timeoutMs);
  } catch {
    stateHealthy = false;
  }

  if (!stateHealthy) {
    return jsonOk(
      { status: "not_ready", reason: "state_backend_unavailable" },
      requestId,
      503,
    );
  }

  return jsonOk(
    {
      status: "ready",
      tts: {
        primary: ttsProviderChain()[0],
        fallback: ttsProviderChain()[1] ?? "none",
        chain: ttsProviderChain(),
      },
    },
    requestId,
    200,
  );
}
