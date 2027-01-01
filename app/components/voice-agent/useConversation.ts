"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Entry } from "./Messages";

export type Status = "idle" | "recording" | "thinking" | "speaking" | "live";

interface HistoryPayload {
  history?: Array<{ role: string; content: string }>;
}

const SESSION_KEY = "voxen.session_id";

function randomUUIDFallback(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function createSessionId(): string {
  const id = randomUUIDFallback();
  window.localStorage.setItem(SESSION_KEY, id);
  return id;
}

export interface ConversationOptions {
  booting: boolean;
  gated: boolean;
  authHeaders: () => Record<string, string>;
  /** Loads workflow state for the active session (called once per session). */
  onHydrateSession: (sessionId: string) => void;
}

/**
 * Conversation state and session lifecycle: transcript entries with batched
 * text flushing, server session bootstrap, history hydration, and the shared
 * status/error helpers used by streaming and live voice.
 */
export function useConversation({
  booting,
  gated,
  authHeaders,
  onHydrateSession,
}: ConversationOptions) {
  const [status, setStatus] = useState<Status>("idle");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [sessionId, setSessionId] = useState("");

  const sessionRef = useRef("");
  const counterRef = useRef(0);
  const textBufferRef = useRef<Map<string, string>>(new Map());
  const flushFrameRef = useRef<number | null>(null);
  const hydratedRef = useRef("");
  const activityRef = useRef(false);

  const addEntry = useCallback((role: Entry["role"], text: string): string => {
    counterRef.current += 1;
    const id = `entry-${counterRef.current}`;
    setEntries((previous) => [
      ...previous,
      { id, role, text, at: Date.now() },
    ]);
    activityRef.current = true;
    return id;
  }, []);

  const dismissEntry = useCallback((id: string) => {
    setEntries((previous) => previous.filter((entry) => entry.id !== id));
  }, []);

  const flushText = useCallback(() => {
    flushFrameRef.current = null;
    if (textBufferRef.current.size === 0) return;

    const updates = new Map(textBufferRef.current);
    textBufferRef.current.clear();
    setEntries((previous) =>
      previous.map((entry) => {
        const delta = updates.get(entry.id);
        return delta ? { ...entry, text: entry.text + delta } : entry;
      }),
    );
  }, []);

  const queueText = useCallback(
    (id: string, delta: string) => {
      textBufferRef.current.set(
        id,
        (textBufferRef.current.get(id) ?? "") + delta,
      );
      if (flushFrameRef.current === null) {
        flushFrameRef.current = window.requestAnimationFrame(flushText);
      }
    },
    [flushText],
  );

  const flushNow = useCallback(() => {
    if (flushFrameRef.current !== null) {
      window.cancelAnimationFrame(flushFrameRef.current);
      flushFrameRef.current = null;
    }
    flushText();
  }, [flushText]);

  const replaceEntryText = useCallback((id: string, text: string) => {
    setEntries((previous) =>
      previous.map((entry) => (entry.id === id ? { ...entry, text } : entry)),
    );
  }, []);

  const fail = useCallback(
    (error: unknown) => {
      const message =
        error instanceof Error ? error.message : "Something went wrong.";
      addEntry("error", message);
      setStatus("idle");
    },
    [addEntry],
  );

  const adoptSession = useCallback((id: string) => {
    if (!id || id === sessionRef.current) return;
    sessionRef.current = id;
    hydratedRef.current = id;
    window.localStorage.setItem(SESSION_KEY, id);
    setSessionId(id);
  }, []);

  const startFreshSession = useCallback((): {
    previous: string;
    next: string;
  } => {
    const previous = sessionRef.current;
    const next = createSessionId();
    sessionRef.current = next;
    hydratedRef.current = next;
    activityRef.current = false;
    setEntries([]);
    setSessionId(next);
    return { previous, next };
  }, []);

  // Restore an existing client session id, or create a local fallback before
  // the server bootstrap attempt below.
  useEffect(() => {
    const existing = window.localStorage.getItem(SESSION_KEY);
    if (existing) {
      sessionRef.current = existing;
      setSessionId(existing);
      return;
    }
    const fallback = randomUUIDFallback();
    sessionRef.current = fallback;
    setSessionId(fallback);
  }, []);

  useEffect(() => {
    if (booting || gated) return;
    if (window.localStorage.getItem(SESSION_KEY)) return;
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/session", {
          method: "POST",
          headers: authHeaders(),
          cache: "no-store",
        });
        if (cancelled) return;
        if (response.ok) {
          const data = (await response.json()) as { session_id?: unknown };
          if (typeof data.session_id === "string" && data.session_id) {
            window.localStorage.setItem(SESSION_KEY, data.session_id);
            sessionRef.current = data.session_id;
            setSessionId(data.session_id);
            return;
          }
        }
      } catch {
        // Fall through to local fallback.
      }
      if (!cancelled && !window.localStorage.getItem(SESSION_KEY)) {
        const fallback = randomUUIDFallback();
        window.localStorage.setItem(SESSION_KEY, fallback);
        sessionRef.current = fallback;
        setSessionId(fallback);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authHeaders, booting, gated]);

  useEffect(() => {
    if (!sessionId || booting || gated) return;
    if (hydratedRef.current === sessionId) return;
    hydratedRef.current = sessionId;
    onHydrateSession(sessionId);

    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/history", {
          headers: { ...authHeaders(), "x-session-id": sessionId },
          cache: "no-store",
        });
        if (!response.ok) return;

        const data = (await response.json()) as HistoryPayload;
        if (cancelled || activityRef.current || !data.history?.length) return;

        setEntries(
          data.history.map((message, index) => ({
            id: `history-${index}`,
            role: message.role === "user" ? "user" : "agent",
            text: message.content,
            at: 0,
          })),
        );
      } catch {
        // History is a convenience; a fresh session still works.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [authHeaders, booting, gated, onHydrateSession, sessionId]);

  useEffect(() => {
    return () => {
      if (flushFrameRef.current !== null) {
        window.cancelAnimationFrame(flushFrameRef.current);
      }
    };
  }, []);

  return {
    status,
    setStatus,
    entries,
    setEntries,
    addEntry,
    dismissEntry,
    flushNow,
    queueText,
    replaceEntryText,
    fail,
    sessionId,
    sessionRef,
    adoptSession,
    startFreshSession,
    activityRef,
  };
}
