import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config } from "@/lib/config";
import {
  buildOtlpTracePayload,
  dispatchAlerts,
  evaluateAlerts,
  evaluateAlertsFromSnapshot,
  evaluateAndDispatchAlerts,
  exportTurnTrace,
  otlpTracesUrl,
  resetAlertStateForTests,
  type Alert,
} from "@/lib/observability";
import {
  createMemoryStateBackend,
  type StateBackend,
  resetStateBackend,
  useStateBackendForTests,
} from "@/lib/state";
import {
  incrementCounter,
  recordTiming,
  resetTelemetry,
  startTurnTrace,
  type TurnSnapshot,
} from "@/lib/telemetry";

const snapshot: TurnSnapshot = {
  requestId: "trace-export-1",
  transport: "sse",
  status: "ok",
  totalMs: 742.5,
  milestonesMs: { transcript: 120.4, first_delta: 320.2, done: 700.1 },
  stagesMs: { stt: 120.4, llm: 180.2, tts: 260.1 },
};

describe("OTLP/HTTP trace export", () => {
  beforeEach(async () => {
    useStateBackendForTests(createMemoryStateBackend());
    await resetTelemetry();
    config.otelExporterEndpoint = "";
    config.otelServiceName = "voxen";
    config.otelExporterTimeoutMs = 2_000;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    config.otelExporterEndpoint = "";
  });

  it("normalizes collector URLs to the traces endpoint", () => {
    expect(otlpTracesUrl("http://collector:4318/")).toBe(
      "http://collector:4318/v1/traces",
    );
    expect(otlpTracesUrl("http://collector:4318/v1/traces")).toBe(
      "http://collector:4318/v1/traces",
    );
    expect(otlpTracesUrl("   ")).toBe("");
  });

  it("builds a valid ExportTraceServiceRequest without transcript content", () => {
    const payload = buildOtlpTracePayload(snapshot, {
      nowMs: 1_800_000_000_000,
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      serviceName: "voxen-test",
      serviceVersion: "9.9.9",
    });
    const resourceSpan = payload.resourceSpans[0];
    expect(resourceSpan.resource.attributes).toEqual(
      expect.arrayContaining([
        { key: "service.name", value: { stringValue: "voxen-test" } },
        { key: "service.version", value: { stringValue: "9.9.9" } },
      ]),
    );
    const span = resourceSpan.scopeSpans[0].spans[0];
    expect(span).toMatchObject({
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      name: "turn",
      kind: 1,
      status: { code: 1 },
    });
    expect(span.endTimeUnixNano).toBe("1800000000000000000");
    expect(span.startTimeUnixNano).toBe(String(
      Math.round((1_800_000_000_000 - 742.5) * 1_000_000),
    ));
    expect(span.attributes).toEqual(
      expect.arrayContaining([
        { key: "voxen.status", value: { stringValue: "ok" } },
        { key: "voxen.transport", value: { stringValue: "sse" } },
        { key: "voxen.milestone.transcript_ms", value: { intValue: "120" } },
        { key: "voxen.stage.tts_ms", value: { intValue: "260" } },
      ]),
    );
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain("transcript text");
    expect(serialized).not.toContain("session");
  });

  it("marks error spans with the error code", () => {
    const payload = buildOtlpTracePayload({
      ...snapshot,
      status: "error",
      errorCode: "PROVIDER_ERROR",
    });
    const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.status).toEqual({ code: 2, message: "PROVIDER_ERROR" });
    expect(span.attributes).toEqual(
      expect.arrayContaining([
        { key: "voxen.error_code", value: { stringValue: "PROVIDER_ERROR" } },
      ]),
    );
  });

  it("posts JSON to the collector and reports failures without throwing", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response("nope", { status: 503 }))
      .mockRejectedValueOnce(new Error("collector unreachable"));
    vi.stubGlobal("fetch", fetchMock);
    config.otelExporterEndpoint = "http://collector:4318";

    await expect(exportTurnTrace(snapshot)).resolves.toMatchObject({
      exported: true,
      status: 200,
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://collector:4318/v1/traces");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["content-type"]).toBe(
      "application/json",
    );
    expect(JSON.parse(String(init.body)).resourceSpans).toHaveLength(1);

    await expect(exportTurnTrace(snapshot)).resolves.toMatchObject({
      exported: false,
      status: 503,
    });
    await expect(exportTurnTrace(snapshot)).resolves.toMatchObject({
      exported: false,
      error: "collector unreachable",
    });
  });

  it("exports a finished turn asynchronously when configured", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    config.otelExporterEndpoint = "http://collector:4318";
    config.otelServiceName = "voxen-test";

    const trace = startTurnTrace({ requestId: "trace-finish", transport: "sse" });
    trace.milestone("transcript");
    trace.finish();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
      }>;
    };
    expect(
      body.resourceSpans[0].resource.attributes.find(
        (item) => item.key === "service.name",
      )?.value.stringValue,
    ).toBe("voxen-test");
  });

  it("does not export when no endpoint is configured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(exportTurnTrace(snapshot)).resolves.toEqual({ exported: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("operational alerts", () => {
  const defaults = {
    alertWebhookUrl: config.alertWebhookUrl,
    alertErrorRateThreshold: config.alertErrorRateThreshold,
    alertP95Ms: config.alertP95Ms,
    alertMinTurns: config.alertMinTurns,
    alertWebhookTimeoutMs: config.alertWebhookTimeoutMs,
  };

  beforeEach(async () => {
    useStateBackendForTests(createMemoryStateBackend());
    await resetTelemetry();
    resetAlertStateForTests();
    config.alertWebhookUrl = "";
    config.alertErrorRateThreshold = 0.05;
    config.alertP95Ms = 1_500;
    config.alertMinTurns = 3;
    config.alertWebhookTimeoutMs = 1_000;
  });

  afterEach(() => {
    Object.assign(config, defaults);
    vi.unstubAllGlobals();
  });

  it("evaluates error rate, p95 latency, and backend health thresholds", () => {
    const healthy = evaluateAlertsFromSnapshot(
      {
        counters: { "turn.ok": 29, "turn.error.PROVIDER_ERROR": 1 },
        timings: { "turn.total": { count: 30, p50: 800, p95: 1_200, max: 1_300 } },
      },
      { ok: true },
    );
    expect(healthy.alerts).toEqual([]);
    expect(healthy.turns).toBe(30);

    const metrics = {
      counters: {
        "turn.ok": 3,
        "turn.error.PROVIDER_ERROR": 1,
      },
      timings: { "turn.total": { count: 4, p50: 1_600, p95: 1_700, max: 1_700 } },
    };
    const breach = evaluateAlertsFromSnapshot(metrics, { ok: false, error: "redis down" });
    expect(breach).toMatchObject({ turns: 4, errorRate: 0.25, p95Ms: 1_700 });
    expect(breach.alerts.map((alert) => alert.code)).toEqual([
      "error_rate",
      "p95_latency",
      "state_backend",
    ]);
    expect(breach.alerts[2].message).toContain("redis down");
  });

  it("requires the minimum turn count before firing rate and latency alerts", async () => {
    await incrementCounter("turn.error.PROVIDER_ERROR", 1);
    await recordTiming("turn.total", 5_000);
    const evaluation = await evaluateAlerts();
    expect(evaluation.turns).toBe(1);
    expect(evaluation.alerts).toEqual([]);

    await incrementCounter("turn.ok", 1);
    await incrementCounter("turn.error.PROVIDER_ERROR", 1);
    await recordTiming("turn.total", 5_000);
    await recordTiming("turn.total", 5_000);
    expect((await evaluateAlerts()).alerts.map((alert) => alert.code)).toEqual([
      "error_rate",
      "p95_latency",
    ]);
  });

  it("reports an unhealthy backend even when telemetry reads fail", async () => {
    const failed: StateBackend = {
      name: "memory",
      read: async () => {
        throw new Error("state offline");
      },
      write: async () => {
        throw new Error("state offline");
      },
      reset: async () => {},
      health: async () => {
        throw new Error("state offline");
      },
      withLock: async <T>(_key: string, _task: () => Promise<T>) => {
        throw new Error("state offline");
      },
    };
    useStateBackendForTests(failed);
    try {
      const evaluation = await evaluateAlerts();
      expect(evaluation.backend.ok).toBe(false);
      expect(evaluation.alerts.map((alert) => alert.code)).toEqual(["state_backend"]);
    } finally {
      useStateBackendForTests(createMemoryStateBackend());
    }
  });

  it("dispatches alerts to the webhook with payload and honors cooldown", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    config.alertWebhookUrl = "https://alerts.example.com/hook";
    config.alertErrorRateThreshold = 0.01;
    config.alertP95Ms = 100;
    config.alertMinTurns = 1;
    await incrementCounter("turn.ok", 1);
    await recordTiming("turn.total", 250);
    // Rate below threshold but p95 above: one alert.
    await incrementCounter("turn.error.PROVIDER_ERROR", 0);

    const first = await evaluateAndDispatchAlerts();
    expect(first.dispatched).toBe(true);
    expect(first.alerts.map((alert) => alert.code)).toEqual(["p95_latency"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://alerts.example.com/hook");
    const body = JSON.parse(String(init.body)) as {
      event: string;
      generated_at: string;
      alerts: Alert[];
    };
    expect(body.event).toBe("voxen.alert");
    expect(Date.parse(body.generated_at)).not.toBeNaN();
    expect(body.alerts[0]).toMatchObject({
      code: "p95_latency",
      observed: 250,
      threshold: 100,
    });

    const cooled = await evaluateAndDispatchAlerts();
    expect(cooled.dispatched).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const forced = await evaluateAndDispatchAlerts({ force: true });
    expect(forced.dispatched).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch when nothing is configured, no alerts fire, or the webhook fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const alert: Alert = {
      code: "state_backend",
      severity: "critical",
      message: "backend down",
      observed: "unhealthy",
      threshold: "healthy",
    };
    await expect(dispatchAlerts([alert])).resolves.toMatchObject({ delivered: false });

    config.alertWebhookUrl = "https://alerts.example.com/hook";
    await expect(
      dispatchAlerts([alert], { fetchImpl: fetchMock as unknown as typeof fetch }),
    ).resolves.toMatchObject({ delivered: false, error: "HTTP 503" });

    const callsBefore = fetchMock.mock.calls.length;
    await expect(evaluateAndDispatchAlerts()).resolves.toMatchObject({ dispatched: false });
    expect(fetchMock).toHaveBeenCalledTimes(callsBefore);
  });
});

// Keep state reset helper referenced so tests that install fakes restore cleanly.
afterEach(() => {
  resetStateBackend();
});
