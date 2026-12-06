import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const provider = vi.hoisted(() => ({
  ensureAiConfigured: vi.fn(),
  transcribeAudio: vi.fn(),
  streamResponse: vi.fn(),
  synthesizeSpeech: vi.fn(),
}));

vi.mock("@/lib/ai", () => provider);

import { POST as postChatStream } from "@/app/api/chat/stream/route";
import { POST as postVoiceStream } from "@/app/api/voice/stream/route";
import { config } from "@/lib/config";
import { getHistory } from "@/lib/conversation";
import { AppError } from "@/lib/errors";
import { budgetSnapshot } from "@/lib/ratelimit";
import { sseResponse } from "@/lib/sse-response";
import { streamTurn } from "@/lib/streaming";
import { startTurnTrace } from "@/lib/telemetry";
import type { StreamHandlers } from "@/lib/ai";

const mockTranscribe = vi.mocked(provider.transcribeAudio);
const mockStream = vi.mocked(provider.streamResponse);
const mockSynthesize = vi.mocked(provider.synthesizeSpeech);

let sessionCounter = 0;
function nextSession(): string {
  sessionCounter += 1;
  return `stream-session-${sessionCounter}-00000000`;
}

function chatStreamRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function voiceStreamRequest(
  sessionId: string,
  speak: boolean,
  bytes = 64,
): NextRequest {
  const form = new FormData();
  form.append(
    "audio",
    new File([new Uint8Array(bytes)], "rec.webm", { type: "audio/webm" }),
  );
  form.append("session_id", sessionId);
  form.append("audio_duration", "1.5");
  form.append("speak", String(speak));
  return new NextRequest("http://localhost/api/voice/stream", {
    method: "POST",
    body: form,
  });
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseEvents(raw: string): SseEvent[] {
  return raw
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter(Boolean)
    .map((frame) => {
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      return { event, data: JSON.parse(data.join("\n")) };
    });
}

function deltaStream(...chunks: string[]) {
  return async (_messages: unknown, handlers: StreamHandlers) => {
    for (const chunk of chunks) handlers.onDelta(chunk);
    return chunks.join("");
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  config.accessCode = "";
  config.rateLimitRequests = 1_000;
  config.dailyRequestBudget = 100_000;
  provider.ensureAiConfigured.mockReturnValue(undefined);
  mockSynthesize.mockResolvedValue("QUJD");
});

describe("chat stream", () => {
  it("streams text, audio and a final history snapshot", async () => {
    const sessionId = nextSession();
    mockStream.mockImplementation(deltaStream("Hello ", "world."));

    const response = await postChatStream(
      chatStreamRequest({
        session_id: sessionId,
        message: "hi",
        speak: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const events = parseEvents(await response.text());
    const coreEvents = events.filter((event) => event.event !== "workflow");
    expect(coreEvents.map((event) => event.event)).toEqual([
      "session",
      "delta",
      "delta",
      "done",
      "audio",
    ]);
    expect(events.find((event) => event.event === "workflow")?.data).toMatchObject(
      { workflow: null, appointments: [] },
    );
    expect(coreEvents[0].data).toEqual({ session_id: sessionId });
    expect(coreEvents[1].data).toEqual({ text: "Hello " });
    expect(coreEvents[3].data).toMatchObject({
      session_id: sessionId,
      reply: "Hello world.",
      spoken: true,
    });
    expect(coreEvents[3].data.history).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello world." },
    ]);
    expect(coreEvents[4].data).toMatchObject({ index: 0, audio: "QUJD" });
    expect(await getHistory(sessionId)).toHaveLength(2);
  });

  it("suppresses speech when speak is false", async () => {
    mockStream.mockImplementation(deltaStream("Text only."));

    const response = await postChatStream(
      chatStreamRequest({
        session_id: nextSession(),
        message: "hi",
        speak: false,
      }),
    );

    const events = parseEvents(await response.text());
    expect(events.some((event) => event.event === "audio")).toBe(false);
    expect(mockSynthesize).not.toHaveBeenCalled();
    expect(
      events.find((event) => event.event === "done")?.data,
    ).toMatchObject({ spoken: false });
  });

  it("emits an error event and keeps history clean when the model fails", async () => {
    const sessionId = nextSession();
    const before = (await budgetSnapshot()).used;
    mockStream.mockRejectedValue(
      new AppError("LLM_FAILED", "upstream down", 502),
    );

    const response = await postChatStream(
      chatStreamRequest({ session_id: sessionId, message: "hi" }),
    );

    expect(response.status).toBe(200);
    const events = parseEvents(await response.text());
    expect(events.map((event) => event.event)).toEqual(["session", "error"]);
    expect(events[1].data).toMatchObject({
      error_code: "LLM_FAILED",
      message: "upstream down",
    });
    expect(await getHistory(sessionId)).toEqual([]);
    expect((await budgetSnapshot()).used).toBe(before);
  });

  it("releases queued speech when the model fails mid-turn", async () => {
    const sessionId = nextSession();
    mockStream.mockImplementation(
      async (_messages: unknown, handlers: StreamHandlers) => {
        handlers.onDelta("Hello there. ");
        throw new AppError("LLM_FAILED", "down", 502);
      },
    );

    const events: string[] = [];
    await expect(
      streamTurn({
        sessionId,
        userContent: "hi",
        requestId: "failed-turn",
        signal: new AbortController().signal,
        send: (event) => events.push(event),
      }),
    ).rejects.toThrow();

    // The gate is released on failure; give the queued TTS task a tick to
    // settle, then assert it deliberately emits nothing.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).not.toContain("audio");
    expect(await getHistory(sessionId)).toEqual([]);
  });

  it("commits and sends done without waiting for speech", async () => {
    const sessionId = nextSession();
    mockStream.mockImplementation(deltaStream("Hello there."));

    let releaseAudio: (() => void) | undefined;
    mockSynthesize.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releaseAudio = () => resolve("QUJD");
        }),
    );

    const events: string[] = [];
    const turn = streamTurn({
      sessionId,
      userContent: "hi",
      requestId: "ordering-test",
      signal: new AbortController().signal,
      send: (event) => {
        events.push(event);
        // Release on the next macrotask so the queued TTS call has started.
        if (event === "done") {
          setTimeout(() => releaseAudio?.(), 0);
        }
      },
    });

    await expect(turn).resolves.toBe("Hello there.");
    expect(events.filter((event) => event !== "workflow")).toEqual([
      "delta",
      "done",
      "audio",
    ]);
    expect((await getHistory(sessionId)).map((message) => message.content)).toEqual([
      "hi",
      "Hello there.",
    ]);
  });

  it("records trace milestones and stage timings", async () => {
    const trace = startTurnTrace({ requestId: "direct-trace" });
    mockStream.mockImplementation(deltaStream("Hello ", "trace."));

    await streamTurn({
      sessionId: nextSession(),
      userContent: "hi",
      requestId: "direct-trace",
      signal: new AbortController().signal,
      send: () => undefined,
      trace,
    });

    const snapshot = trace.snapshot();
    expect(snapshot.status).toBe("ok");
    expect(snapshot.milestonesMs.first_delta).toBeDefined();
    expect(snapshot.milestonesMs.done).toBeDefined();
    expect(snapshot.milestonesMs.first_audio).toBeDefined();
    expect(snapshot.milestonesMs.complete).toBeDefined();
    expect(snapshot.stagesMs.llm).toBeDefined();
    expect(snapshot.stagesMs.tts).toBeDefined();
  });

  it("rejects invalid requests before starting the stream", async () => {
    const response = await postChatStream(
      chatStreamRequest({ session_id: nextSession(), message: "  " }),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { detail: { error_code: string } };
    expect(body.detail.error_code).toBe("EMPTY_MESSAGE");
    expect(mockStream).not.toHaveBeenCalled();
  });
});

describe("voice stream", () => {
  it("streams the transcript, reply and audio", async () => {
    const sessionId = nextSession();
    mockTranscribe.mockResolvedValue("what time is it");
    mockStream.mockImplementation(deltaStream("It is noon."));

    const response = await postVoiceStream(
      voiceStreamRequest(sessionId, true),
    );

    expect(response.status).toBe(200);
    const events = parseEvents(await response.text());
    const coreEvents = events.filter((event) => event.event !== "workflow");
    expect(coreEvents.map((event) => event.event)).toEqual([
      "session",
      "transcript",
      "delta",
      "done",
      "audio",
    ]);
    expect(coreEvents[1].data).toEqual({ transcript: "what time is it" });
    expect(events.find((event) => event.event === "done")?.data).toMatchObject({
      reply: "It is noon.",
      spoken: true,
    });
  });

  it("returns a JSON error when transcription finds no speech", async () => {
    const before = (await budgetSnapshot()).used;
    mockTranscribe.mockResolvedValue("   ");

    const response = await postVoiceStream(
      voiceStreamRequest(nextSession(), true),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { detail: { error_code: string } };
    expect(body.detail.error_code).toBe("NOTHING_HEARD");
    expect(mockStream).not.toHaveBeenCalled();
    expect((await budgetSnapshot()).used).toBe(before);
  });

  it("requires audio_duration before reserving budget or calling STT", async () => {
    const before = (await budgetSnapshot()).used;
    const form = new FormData();
    form.append(
      "audio",
      new File([new Uint8Array(64)], "rec.webm", { type: "audio/webm" }),
    );
    form.append("session_id", nextSession());

    const response = await postVoiceStream(
      new NextRequest("http://localhost/api/voice/stream", {
        method: "POST",
        body: form,
      }),
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { detail: { error_code: string } };
    expect(body.detail.error_code).toBe("INVALID_AUDIO_DURATION");
    expect(mockTranscribe).not.toHaveBeenCalled();
    expect((await budgetSnapshot()).used).toBe(before);
  });
});

describe("stream lifecycle", () => {
  it("sends keep-alive comments while work is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const response = sseResponse(
      new NextRequest("http://localhost/api/chat/stream"),
      {
        requestId: "heartbeat-test",
        heartbeatMs: 5,
        timeoutMs: 2_000,
        run: async (send) => {
          await gate;
          send("done", { ok: true });
        },
      },
    );

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let raw = "";

    while (!raw.includes(": ping")) {
      const { done, value } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
    }

    expect(raw).toContain(": ping");
    release();

    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
    reader.releaseLock();
  });

  it("ends a stalled turn with TURN_TIMEOUT", async () => {
    const response = sseResponse(
      new NextRequest("http://localhost/api/chat/stream"),
      {
        requestId: "timeout-test",
        heartbeatMs: 1_000,
        timeoutMs: 10,
        run: async (_send, signal) => {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
        },
      },
    );

    const events = parseEvents(await response.text());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "error",
      data: { error_code: "TURN_TIMEOUT", request_id: "timeout-test" },
    });
  });
});
