import { randomBytes, randomUUID } from "node:crypto";

import { config } from "./config";
import { errorMessage, logEvent, logWarning } from "./logger";
import { stateBackend } from "./state";
import {
  telemetrySnapshot,
  type MetricsSnapshot,
  type TurnSnapshot,
} from "./telemetry";

export interface Alert {
  code: "error_rate" | "p95_latency" | "state_backend";
  severity: "warning" | "critical";
  message: string;
  observed: number | string;
  threshold: number | string;
}

export interface AlertEvaluation {
  alerts: Alert[];
  backend: { ok: boolean; error?: string };
  turns: number;
  errorRate: number;
  p95Ms: number;
}

function attribute(key: string, value: string | number | boolean) {
  if (typeof value === "number") {
    return { key, value: { intValue: String(Math.round(value)) } };
  }
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  return { key, value: { stringValue: value } };
}

export function otlpTracesUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/v1/traces") ? trimmed : `${trimmed}/v1/traces`;
}

/**
 * Builds an OTLP/HTTP JSON trace payload (ExportTraceServiceRequest) for one
 * completed turn. Attaches only timing/status metadata, never transcript text.
 */
export function buildOtlpTracePayload(
  snapshot: TurnSnapshot,
  options: {
    nowMs?: number;
    traceId?: string;
    spanId?: string;
    serviceName?: string;
    serviceVersion?: string;
  } = {},
) {
  const nowMs = options.nowMs ?? Date.now();
  const endMs = nowMs;
  const startMs = Math.max(0, endMs - Math.max(0, snapshot.totalMs));
  const traceId =
    options.traceId ?? randomBytes(16).toString("hex");
  const spanId = options.spanId ?? randomBytes(8).toString("hex");
  const attributes = [
    attribute("voxen.status", snapshot.status),
    attribute("voxen.total_ms", snapshot.totalMs),
    ...(snapshot.transport
      ? [attribute("voxen.transport", snapshot.transport)]
      : []),
    ...(snapshot.errorCode
      ? [attribute("voxen.error_code", snapshot.errorCode)]
      : []),
    ...Object.entries(snapshot.milestonesMs).flatMap(([name, value]) =>
      typeof value === "number" ? [attribute(`voxen.milestone.${name}_ms`, value)] : [],
    ),
    ...Object.entries(snapshot.stagesMs).flatMap(([name, value]) =>
      typeof value === "number" ? [attribute(`voxen.stage.${name}_ms`, value)] : [],
    ),
  ];
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            attribute(
              "service.name",
              options.serviceName ?? config.otelServiceName,
            ),
            attribute(
              "service.version",
              options.serviceVersion ?? config.appVersion,
            ),
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: "voxen.telemetry",
              version: options.serviceVersion ?? config.appVersion,
            },
            spans: [
              {
                traceId,
                spanId,
                name: "turn",
                kind: 1,
                startTimeUnixNano: String(Math.round(startMs * 1_000_000)),
                endTimeUnixNano: String(Math.round(endMs * 1_000_000)),
                attributes,
                status: {
                  code: snapshot.status === "ok" ? 1 : 2,
                  ...(snapshot.errorCode
                    ? { message: snapshot.errorCode }
                    : {}),
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

export interface TraceExportResult {
  exported: boolean;
  status?: number;
  error?: string;
}

/** Best-effort OTLP/HTTP JSON export. Never throws into a request path. */
export async function exportTurnTrace(
  snapshot: TurnSnapshot,
): Promise<TraceExportResult> {
  const url = otlpTracesUrl(config.otelExporterEndpoint);
  if (!url) return { exported: false };
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildOtlpTracePayload(snapshot)),
      signal: AbortSignal.timeout(config.otelExporterTimeoutMs),
      cache: "no-store",
    });
    if (!response.ok) {
      logWarning("otel.export_failed", {
        status: response.status,
        url,
      });
      return {
        exported: false,
        status: response.status,
        error: `HTTP ${response.status}`,
      };
    }
    logEvent("otel.trace_exported", {
      requestId: snapshot.requestId,
      status: snapshot.status,
      transport: snapshot.transport,
    });
    return { exported: true, status: response.status };
  } catch (err) {
    const message = errorMessage(err);
    logWarning("otel.export_failed", { url, message });
    return { exported: false, error: message };
  }
}

export function evaluateAlertsFromSnapshot(
  snapshot: MetricsSnapshot,
  backend: { ok: boolean; error?: string },
): AlertEvaluation {
  const ok = snapshot.counters["turn.ok"] ?? 0;
  const errors = Object.entries(snapshot.counters)
    .filter(([key]) => key.startsWith("turn.error."))
    .reduce((total, [, value]) => total + value, 0);
  const turns = ok + errors;
  const errorRate = turns > 0 ? errors / turns : 0;
  const p95 = snapshot.timings["turn.total"];
  const p95Ms = p95?.p95 ?? 0;
  const alerts: Alert[] = [];

  if (turns >= config.alertMinTurns && errorRate >= config.alertErrorRateThreshold) {
    alerts.push({
      code: "error_rate",
      severity: "critical",
      message: `Turn error rate ${(errorRate * 100).toFixed(1)}% reached threshold ${(config.alertErrorRateThreshold * 100).toFixed(1)}%.`,
      observed: Number(errorRate.toFixed(4)),
      threshold: config.alertErrorRateThreshold,
    });
  }
  if (
    p95 &&
    p95.count >= config.alertMinTurns &&
    p95Ms >= config.alertP95Ms
  ) {
    alerts.push({
      code: "p95_latency",
      severity: "warning",
      message: `p95 turn latency ${p95Ms}ms reached threshold ${config.alertP95Ms}ms.`,
      observed: p95Ms,
      threshold: config.alertP95Ms,
    });
  }
  if (!backend.ok) {
    alerts.push({
      code: "state_backend",
      severity: "critical",
      message: `Shared state backend health check failed${backend.error ? `: ${backend.error}` : "."}`,
      observed: "unhealthy",
      threshold: "healthy",
    });
  }

  return { alerts, backend, turns, errorRate, p95Ms };
}

export async function evaluateAlerts(): Promise<AlertEvaluation> {
  let backend: { ok: boolean; error?: string } = { ok: true };
  let snapshot: MetricsSnapshot = { counters: {}, timings: {} };
  try {
    await stateBackend().health();
  } catch (err) {
    backend = { ok: false, error: errorMessage(err) };
  }
  try {
    snapshot = await telemetrySnapshot();
  } catch (err) {
    if (backend.ok) {
      backend = { ok: false, error: errorMessage(err) };
    }
  }
  return evaluateAlertsFromSnapshot(snapshot, backend);
}

/** Sends alerts to the configured webhook as a JSON envelope. */
export async function dispatchAlerts(
  alerts: Alert[],
  options: { fetchImpl?: typeof fetch; url?: string } = {},
): Promise<{ delivered: boolean; error?: string }> {
  const url = options.url ?? config.alertWebhookUrl;
  if (!url) return { delivered: false, error: "alert webhook not configured" };
  if (alerts.length === 0) return { delivered: false };
  const fetcher = options.fetchImpl ?? fetch;
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "voxen.alert",
        generated_at: new Date().toISOString(),
        alerts,
      }),
      signal: AbortSignal.timeout(config.alertWebhookTimeoutMs),
      cache: "no-store",
    });
    if (!response.ok) {
      logWarning("alert.dispatch_failed", { status: response.status });
      return { delivered: false, error: `HTTP ${response.status}` };
    }
    logEvent("alert.dispatched", {
      codes: alerts.map((alert) => alert.code),
    });
    return { delivered: true };
  } catch (err) {
    const message = errorMessage(err);
    logWarning("alert.dispatch_failed", { message });
    return { delivered: false, error: message };
  }
}

const alertCooldowns = new Map<string, number>();
const ALERT_COOLDOWN_MS = 5 * 60 * 1_000;

export function resetAlertStateForTests(): void {
  alertCooldowns.clear();
}

/**
 * Periodically called by instrumentation (and the admin alerts endpoint).
 * Deduplicates alerts per code for five minutes so a failing dependency does
 * not page on every interval. Force bypasses the cooldown, e.g. on a test.
 */
export async function evaluateAndDispatchAlerts(
  options: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<AlertEvaluation & { dispatched: boolean }> {
  const evaluation = await evaluateAlerts();
  const now = Date.now();
  const due = options.force
    ? evaluation.alerts
    : evaluation.alerts.filter(
        (alert) => now - (alertCooldowns.get(alert.code) ?? 0) >= ALERT_COOLDOWN_MS,
      );
  if (due.length === 0 || !config.alertWebhookUrl) {
    return { ...evaluation, dispatched: false };
  }
  const result = await dispatchAlerts(
    due,
    options.fetchImpl ? { fetchImpl: options.fetchImpl } : {},
  );
  if (result.delivered) {
    for (const alert of due) alertCooldowns.set(alert.code, now);
  }
  return { ...evaluation, dispatched: result.delivered };
}

export function newAlertId(): string {
  return randomUUID();
}
