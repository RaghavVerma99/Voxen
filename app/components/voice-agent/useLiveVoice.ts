"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Entry } from "./Messages";
import {
  RealtimeVoiceSession,
  type RealtimeFunctionCallPayload,
  type RealtimeTurnMetrics,
} from "./realtime";
import { ApiError, errorFromResponse } from "./stream";
import type { Status } from "./useConversation";
import type { WorkflowPayload } from "./useWorkflow";

export interface LiveVoiceOptions {
  realtimeAvailable: boolean;
  busy: boolean;
  accessCode: string;
  getSessionId: () => string;
  authHeaders: () => Record<string, string>;
  handleUnauthorized: (response: Response) => boolean;
  onLiveUnauthorized: () => void;
  addEntry: (role: Entry["role"], text: string) => string;
  queueText: (id: string, delta: string) => void;
  flushNow: () => void;
  replaceEntryText: (id: string, text: string) => void;
  setStatus: (status: Status) => void;
  applyWorkflow: (payload: WorkflowPayload) => void;
  abortStream: () => void;
  stopAudio: () => void;
}

/**
 * Optional WebRTC "Live voice" transport. Owns the Realtime session, streamed
 * transcript entries, tool call proxying, and turn persistence while the rest
 * of the app continues to work over SSE.
 */
export function useLiveVoice({
  realtimeAvailable,
  busy,
  accessCode,
  getSessionId,
  authHeaders,
  handleUnauthorized,
  onLiveUnauthorized,
  addEntry,
  queueText,
  flushNow,
  replaceEntryText,
  setStatus,
  applyWorkflow,
  abortStream,
  stopAudio,
}: LiveVoiceOptions) {
  const [liveMode, setLiveMode] = useState(false);
  const liveRef = useRef<RealtimeVoiceSession | null>(null);
  const liveUserEntryRef = useRef<string | null>(null);
  const liveAgentEntryRef = useRef<string | null>(null);
  const liveUserTextRef = useRef("");
  const liveAssistantTextRef = useRef("");

  const executeLiveTool = useCallback(
    async (call: RealtimeFunctionCallPayload): Promise<string> => {
      setStatus("thinking");
      try {
        const response = await fetch("/api/realtime/tool", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...authHeaders(),
          },
          body: JSON.stringify({
            session_id: getSessionId(),
            call_id: call.callId,
            realtime_token: liveRef.current?.getToolToken() ?? "",
            name: call.name,
            arguments: call.argumentsJson,
          }),
          cache: "no-store",
        });
        if (!response.ok) {
          handleUnauthorized(response);
          throw await errorFromResponse(response);
        }
        const data = (await response.json()) as { output?: unknown };
        return typeof data.output === "string"
          ? data.output
          : JSON.stringify({ ok: false, reason: "The tool returned no output." });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        addEntry("error", `Live tool failed: ${message}`);
        return JSON.stringify({ ok: false, reason: message });
      }
    },
    [addEntry, authHeaders, getSessionId, handleUnauthorized, setStatus],
  );

  const commitLiveTurn = useCallback(
    async (metrics: RealtimeTurnMetrics): Promise<void> => {
      const userText = liveUserTextRef.current.trim();
      const assistantText = liveAssistantTextRef.current.trim();
      liveUserTextRef.current = "";
      liveAssistantTextRef.current = "";
      flushNow();
      setStatus("live");

      if (!userText && !assistantText) return;

      try {
        const response = await fetch("/api/realtime/turn", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...authHeaders(),
          },
          body: JSON.stringify({
            session_id: getSessionId(),
            user_text: userText,
            assistant_text: assistantText,
            interrupted: metrics.interrupted,
            elapsed_ms: metrics.elapsedMs,
            milestones_ms: metrics.milestonesMs,
            stages_ms: metrics.stagesMs,
            tool_calls: metrics.toolCalls,
          }),
          cache: "no-store",
        });
        if (!response.ok) {
          handleUnauthorized(response);
          throw await errorFromResponse(response);
        }
        applyWorkflow((await response.json()) as WorkflowPayload);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        addEntry("error", `Could not save the live turn: ${message}`);
      }
    },
    [
      addEntry,
      applyWorkflow,
      authHeaders,
      flushNow,
      getSessionId,
      handleUnauthorized,
      setStatus,
    ],
  );

  const startLive = useCallback(async () => {
    if (!realtimeAvailable || liveRef.current || busy) return;

    abortStream();
    stopAudio();
    flushNow();
    liveUserEntryRef.current = null;
    liveAgentEntryRef.current = null;
    liveUserTextRef.current = "";
    liveAssistantTextRef.current = "";

    const session = new RealtimeVoiceSession({
      onUserDelta: (delta) => {
        if (!liveUserEntryRef.current) {
          liveUserEntryRef.current = addEntry("user", "");
        }
        queueText(liveUserEntryRef.current, delta);
        setStatus("recording");
      },
      onUserTranscript: (transcript) => {
        flushNow();
        liveUserTextRef.current = transcript;
        if (liveUserEntryRef.current) {
          replaceEntryText(liveUserEntryRef.current, transcript);
        } else {
          addEntry("user", transcript);
        }
        liveUserEntryRef.current = null;
        setStatus("thinking");
      },
      onAssistantDelta: (delta) => {
        liveAssistantTextRef.current += delta;
        if (!liveAgentEntryRef.current) {
          flushNow();
          liveAgentEntryRef.current = addEntry("agent", "");
        }
        queueText(liveAgentEntryRef.current, delta);
        setStatus("speaking");
      },
      onSpeechStarted: () => {
        flushNow();
        liveAgentEntryRef.current = null;
        setStatus("recording");
      },
      onInterrupted: () => {
        flushNow();
        liveAgentEntryRef.current = null;
        setStatus("live");
      },
      onResponseDone: (metrics) => {
        void commitLiveTurn(metrics);
      },
      onToolCall: (call) => executeLiveTool(call),
      onError: (message) => addEntry("error", message),
      onAudioBlocked: () =>
        addEntry(
          "error",
          "Your browser blocked live audio. Tap Sound on to listen.",
        ),
      onClosed: () => {
        setLiveMode(false);
        setStatus("idle");
        addEntry(
          "error",
          "The live session ended. Standard voice mode is still available.",
        );
      },
    });

    liveRef.current = session;
    setStatus("thinking");

    try {
      await session.start({
        sessionId: getSessionId(),
        accessCode,
      });
      setLiveMode(true);
      setStatus("live");
    } catch (error) {
      // A user-initiated stop clears the ref while setup is still in flight.
      if (liveRef.current !== session) return;

      liveRef.current = null;
      await session.stop();

      if (error instanceof ApiError && error.status === 401) {
        onLiveUnauthorized();
      }

      const message =
        error instanceof Error ? error.message : "Live voice could not start.";
      addEntry("error", `${message} Standard voice mode is still available.`);
      setLiveMode(false);
      setStatus("idle");
    }
  }, [
    abortStream,
    accessCode,
    addEntry,
    busy,
    commitLiveTurn,
    executeLiveTool,
    flushNow,
    getSessionId,
    onLiveUnauthorized,
    queueText,
    realtimeAvailable,
    replaceEntryText,
    setStatus,
    stopAudio,
  ]);

  const stopLive = useCallback(async () => {
    const session = liveRef.current;
    liveRef.current = null;
    setLiveMode(false);
    setStatus("idle");
    if (session) await session.stop();
  }, [setStatus]);

  const toggleLive = useCallback(() => {
    if (liveMode) void stopLive();
    else void startLive();
  }, [liveMode, startLive, stopLive]);

  const resetLiveState = useCallback(async () => {
    const live = liveRef.current;
    liveRef.current = null;
    if (live) await live.stop();
    setLiveMode(false);
    liveUserEntryRef.current = null;
    liveAgentEntryRef.current = null;
    liveUserTextRef.current = "";
    liveAssistantTextRef.current = "";
  }, []);

  const setLiveMuted = useCallback((muted: boolean) => {
    liveRef.current?.setMuted(muted);
  }, []);

  const sendLiveText = useCallback((message: string) => {
    if (!liveRef.current) throw new Error("The live session is not active.");
    liveUserTextRef.current = message;
    liveAssistantTextRef.current = "";
    liveRef.current.sendText(message);
  }, []);

  const interruptLive = useCallback(() => {
    liveRef.current?.interrupt();
  }, []);

  useEffect(() => {
    return () => {
      const live = liveRef.current;
      liveRef.current = null;
      void live?.stop();
    };
  }, []);

  return {
    liveMode,
    liveRef,
    startLive,
    stopLive,
    toggleLive,
    resetLiveState,
    setLiveMuted,
    sendLiveText,
    interruptLive,
  };
}
