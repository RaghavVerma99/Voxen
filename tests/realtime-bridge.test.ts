import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { POST as postTool } from "@/app/api/realtime/tool/route";
import { POST as postTurn } from "@/app/api/realtime/turn/route";
import { config } from "@/lib/config";
import { reset } from "@/lib/conversation";
import {
  authorizeRealtimeToolCall,
  mintRealtimeToolToken,
  startRealtimeSession,
  storeRealtimeToolCall,
} from "@/lib/realtime-budget";
import { resetTelemetry, telemetrySnapshot } from "@/lib/telemetry";
import { getWorkflow } from "@/lib/workflow-store";

let directory = "";
let counter = 0;

function session(): string {
  counter += 1;
  return `bridge-session-${counter}-00000000`;
}

function request(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "voxen-realtime-bridge-"));
  config.workflowStorePath = join(directory, "workflow.json");
  config.workflowEnabled = true;
  config.realtimeEnabled = true;
  config.accessCode = "";
  config.rateLimitRequests = 10_000;
  config.dailyRequestBudget = 100_000;
  await resetTelemetry();
});

afterAll(async () => {
  config.workflowEnabled = true;
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("realtime tool route", () => {
  it("executes allowed tools against the server-owned session", async () => {
    const id = session();
    await startRealtimeSession(id, "203.0.113.10");
    const toolToken = await mintRealtimeToolToken(id);
    const response = await postTool(
      request("/api/realtime/tool", {
        session_id: id,
        call_id: "call-1",
        realtime_token: toolToken,
        name: "handoff_to_human",
        arguments: '{"reason":"Live caller requested a person"}',
      }),
    );
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      session_id: id,
      call_id: "call-1",
      name: "handoff_to_human",
    });
    expect(JSON.parse(String(body.output))).toEqual({
      ok: true,
      handoff: true,
      reason: "Live caller requested a person",
    });
    expect((await getWorkflow(id))?.stage).toBe("handed_off");
  });

  it("rejects unknown tools and disabled Realtime", async () => {
    const unknownSession = session();
    await startRealtimeSession(unknownSession, "203.0.113.11");
    const unknownToken = await mintRealtimeToolToken(unknownSession);
    const unknown = await postTool(
      request("/api/realtime/tool", {
        session_id: unknownSession,
        call_id: "call-1",
        realtime_token: unknownToken,
        name: "drop_database",
        arguments: "{}",
      }),
    );
    expect(unknown.status).toBe(400);
    expect(await bodyOf(unknown)).toMatchObject({
      detail: { error_code: "INVALID_BODY" },
    });

    config.realtimeEnabled = false;
    const disabled = await postTool(
      request("/api/realtime/tool", {
        session_id: session(),
        call_id: "call-2",
        name: "handoff_to_human",
        arguments: "{}",
      }),
    );
    expect(disabled.status).toBe(503);
  });

  it("requires a valid session-scoped tool token", async () => {
    const missing = await postTool(
      request("/api/realtime/tool", {
        session_id: session(),
        call_id: "call-3",
        name: "handoff_to_human",
        arguments: "{}",
      }),
    );
    expect(missing.status).toBe(401);
    expect(await bodyOf(missing)).toMatchObject({
      detail: { error_code: "REALTIME_TOKEN_REQUIRED" },
    });

    const wrong = await postTool(
      request("/api/realtime/tool", {
        session_id: session(),
        call_id: "call-4",
        realtime_token: "not-a-real-token",
        name: "handoff_to_human",
        arguments: "{}",
      }),
    );
    expect(wrong.status).toBe(401);
    expect(await bodyOf(wrong)).toMatchObject({
      detail: { error_code: "REALTIME_TOKEN_INVALID" },
    });
  });
});

describe("realtime reservation and tool idempotency", () => {
  it("rejects tool token minting without a live reservation", async () => {
    const id = session();
    await expect(mintRealtimeToolToken(id)).rejects.toMatchObject({
      code: "REALTIME_TOKEN_INVALID",
    });
    const snapshot = await telemetrySnapshot();
    expect(snapshot.counters["realtime.anomaly.tool_token_without_reservation"]).toBe(1);
  });

  it("enforces per-IP session reservations and released capacity", async () => {
    const original = config.realtimeMaxSessionsPerIp;
    config.realtimeMaxSessionsPerIp = 1;
    try {
      await resetTelemetry();
      const first = session();
      const second = session();
      await startRealtimeSession(first, "198.51.100.7");
      await expect(startRealtimeSession(second, "198.51.100.7")).rejects.toMatchObject({
        code: "BUDGET_EXHAUSTED",
        status: 429,
      });
      const snapshot = await telemetrySnapshot();
      expect(snapshot.counters["realtime.anomaly.session_limit"]).toBe(1);

      // Another network still has capacity.
      await startRealtimeSession(second, "198.51.100.8");

      // Releasing the first reservation restores capacity for its network.
      const { releaseRealtimeSession } = await import("@/lib/realtime-budget");
      await releaseRealtimeSession(first);
      const third = session();
      await startRealtimeSession(third, "198.51.100.7");
    } finally {
      config.realtimeMaxSessionsPerIp = original;
    }
  });

  it("returns an idempotent replay through the tool route without rerunning side effects", async () => {
    const id = session();
    await startRealtimeSession(id, "203.0.113.13");
    const token = await mintRealtimeToolToken(id);
    const payload = {
      session_id: id,
      call_id: "call-route-idem",
      realtime_token: token,
      name: "handoff_to_human",
      arguments: '{"reason":"route idempotency"}',
    };
    const first = await postTool(request("/api/realtime/tool", payload));
    expect(first.status).toBe(200);
    const firstBody = await bodyOf(first);
    expect(firstBody.idempotent_replay).toBeUndefined();

    const second = await postTool(request("/api/realtime/tool", payload));
    expect(second.status).toBe(200);
    const secondBody = await bodyOf(second);
    expect(secondBody).toMatchObject({
      call_id: "call-route-idem",
      output: firstBody.output,
      idempotent_replay: true,
    });
  });

  it("rejects tool execution once the realtime budget is exhausted", async () => {
    const id = session();
    const originalAudio = config.realtimeMaxAudioSeconds;
    config.realtimeMaxAudioSeconds = 5;
    try {
      await startRealtimeSession(id, "203.0.113.14");
      const token = await mintRealtimeToolToken(id);
      const { recordRealtimeUsage } = await import("@/lib/realtime-budget");
      await recordRealtimeUsage(id, { audioSeconds: 5, outputTokens: 0 });
      const blocked = await postTool(
        request("/api/realtime/tool", {
          session_id: id,
          call_id: "call-budget",
          realtime_token: token,
          name: "handoff_to_human",
          arguments: "{}",
        }),
      );
      expect(blocked.status).toBe(429);
      expect(await bodyOf(blocked)).toMatchObject({
        detail: { error_code: "BUDGET_EXHAUSTED" },
      });
    } finally {
      config.realtimeMaxAudioSeconds = originalAudio;
    }
  });

  it("caches tool results by call_id so retries return the same output", async () => {
    const id = session();
    await startRealtimeSession(id, "203.0.113.12");
    const token = await mintRealtimeToolToken(id);

    const first = await authorizeRealtimeToolCall(id, token, "call-idem");
    expect(first.cached).toBeNull();
    await storeRealtimeToolCall(id, "call-idem", '{"ok":true,"cached":true}');
    const second = await authorizeRealtimeToolCall(id, token, "call-idem");
    expect(second.cached).toBe('{"ok":true,"cached":true}');

    // Expired/wrong tokens are still rejected and release checks require a live reservation.
    await expect(
      authorizeRealtimeToolCall(id, "wrong-token", "call-idem"),
    ).rejects.toMatchObject({ code: "REALTIME_TOKEN_INVALID" });
  });
});

describe("realtime turn route", () => {
  it("commits live text, refreshes workflow, and records transport telemetry", async () => {
    const id = session();
    const response = await postTurn(
      request("/api/realtime/turn", {
        session_id: id,
        user_text: "Book a live appointment.",
        assistant_text: "I have prepared a slot for you.",
        elapsed_ms: 820,
        milestones_ms: {
          transcript: 120,
          first_delta: 480,
          done: 790,
          complete: 815,
        },
        stages_ms: { stt: 120, llm: 360, tts: 210 },
      }),
    );
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(body.history).toEqual([
      { role: "user", content: "Book a live appointment." },
      { role: "assistant", content: "I have prepared a slot for you." },
    ]);
    expect(body.workflow).toBeNull();
    expect(body.appointments).toEqual([]);

    const metrics = await telemetrySnapshot();
    expect(metrics.counters["turn.transport.realtime"]).toBe(1);
    expect(metrics.timings["turn.total"].p50).toBe(820);
    expect(metrics.timings["stage.llm"].p50).toBe(360);
  });

  it("records interrupted turns and appends to existing history", async () => {
    const id = session();
    await postTurn(
      request("/api/realtime/turn", {
        session_id: id,
        user_text: "First live question.",
        assistant_text: "First live answer.",
      }),
    );
    const response = await postTurn(
      request("/api/realtime/turn", {
        session_id: id,
        user_text: "Wait,",
        assistant_text: "",
        interrupted: true,
      }),
    );
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(body.history).toHaveLength(3);
    expect((await telemetrySnapshot()).counters["realtime.interrupted"]).toBe(1);
    reset(id);
  });

  it("rejects empty turns and disabled Realtime", async () => {
    const empty = await postTurn(
      request("/api/realtime/turn", { session_id: session(), user_text: "  " }),
    );
    expect(empty.status).toBe(400);

    config.realtimeEnabled = false;
    const disabled = await postTurn(
      request("/api/realtime/turn", {
        session_id: session(),
        user_text: "Hello",
        assistant_text: "Hi",
      }),
    );
    expect(disabled.status).toBe(503);
  });
});
