"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import AccessGate from "./AccessGate";
import {
  MicIcon,
  PlayIcon,
  RefreshIcon,
  SendIcon,
  SparkIcon,
  StopIcon,
  WaveIcon,
} from "./Icons";
import {
  MessageRow,
  TypingRow,
  WaveBars,
} from "./voice-agent/Messages";
import { detectRealtimeSupport } from "./voice-agent/realtime";
import { ApiError, consumeSse, errorFromResponse } from "./voice-agent/stream";
import { useAudioQueue } from "./voice-agent/useAudioQueue";
import { useConversation, type Status } from "./voice-agent/useConversation";
import { useLiveVoice } from "./voice-agent/useLiveVoice";
import { useRecorder } from "./voice-agent/useRecorder";
import {
  useWorkflow,
  type WorkflowPayload,
} from "./voice-agent/useWorkflow";

const CODE_KEY = "voxen.access_code";
const MAX_RECORD_SECONDS = 60;
const MAX_MESSAGE_CHARS = 4_000;

const STATUS_LABEL: Record<Status, string> = {
  idle: "Ready",
  recording: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  live: "Live",
};

const SUGGESTIONS = [
  "What changed in AI this week?",
  "Explain HTTPS like I'm new to it.",
  "Help me prep for a system design interview.",
  "Compare Postgres and SQLite for a side project.",
];

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

type AccessResult = "ok" | "denied" | "rate_limited" | "unavailable";

async function verifyAccess(code: string): Promise<AccessResult> {
  try {
    const response = await fetch("/api/health?verify=1", {
      headers: { "x-access-code": code },
      cache: "no-store",
    });
    if (response.ok) return "ok";
    if (response.status === 429) return "rate_limited";
    return "denied";
  } catch {
    return "unavailable";
  }
}

export default function VoiceAgent() {
  const [booting, setBooting] = useState(true);
  const [accessRequired, setAccessRequired] = useState(false);
  const [identityRequired, setIdentityRequired] = useState(false);
  const [authenticated, setAuthenticated] = useState(true);
  const [accessCode, setAccessCode] = useState("");
  const [accessBusy, setAccessBusy] = useState(false);
  const [accessError, setAccessError] = useState("");

  const [realtimeAvailable, setRealtimeAvailable] = useState(false);
  const [realtimeNotice, setRealtimeNotice] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [muted, setMuted] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const mutedRef = useRef(muted);
  const recordingRef = useRef(false);
  const hydrateRef = useRef<(id: string) => void>(() => {});

  mutedRef.current = muted;

  const audio = useAudioQueue();

  const authHeaders = useCallback(
    (): Record<string, string> =>
      accessCode ? { "x-access-code": accessCode } : {},
    [accessCode],
  );

  const clearAccessState = useCallback(() => {
    window.localStorage.removeItem(CODE_KEY);
    setAccessCode("");
    if (identityRequired) {
      setAuthenticated(false);
    } else {
      setAccessRequired(true);
    }
  }, [identityRequired]);

  const handleUnauthorized = useCallback(
    (response: Response): boolean => {
      if (response.status !== 401) return false;
      clearAccessState();
      return true;
    },
    [clearAccessState],
  );

  const gated =
    (accessRequired && !accessCode) || (identityRequired && !authenticated);

  const conversation = useConversation({
    booting,
    gated,
    authHeaders,
    onHydrateSession: useCallback(
      (id: string) => hydrateRef.current(id),
      [],
    ),
  });
  const {
    status,
    setStatus,
    entries,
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
  } = conversation;

  const workflowApi = useWorkflow({
    getSessionId: useCallback(() => sessionRef.current, [sessionRef]),
    authHeaders,
    handleUnauthorized,
    addEntry,
    fail,
    errorFromResponse,
  });
  const {
    workflow,
    appointments,
    share,
    shareBusy,
    rescheduleCode,
    setRescheduleCode,
    rescheduleAt,
    setRescheduleAt,
    apptBusy,
    applyWorkflow,
    loadWorkflow,
    cancelAppointmentAction,
    rescheduleAppointmentAction,
    shareTranscript,
    revokeShareLink,
    resetWorkflow,
  } = workflowApi;
  hydrateRef.current = loadWorkflow;

  const liveApi = useLiveVoice({
    realtimeAvailable,
    busy,
    accessCode,
    getSessionId: useCallback(() => sessionRef.current, [sessionRef]),
    authHeaders,
    handleUnauthorized,
    onLiveUnauthorized: clearAccessState,
    addEntry,
    queueText,
    flushNow,
    replaceEntryText,
    setStatus,
    applyWorkflow,
    abortStream: useCallback(() => streamAbortRef.current?.abort(), []),
    stopAudio: audio.stop,
  });
  const {
    liveMode,
    liveRef,
    toggleLive,
    resetLiveState,
    setLiveMuted,
    sendLiveText,
    interruptLive,
    stopLive,
  } = liveApi;

  const recorder = useRecorder({
    maxSeconds: MAX_RECORD_SECONDS,
    disabled: false,
    onStart: () => {
      streamAbortRef.current?.abort();
      audio.stop();
      setBusy(false);
    },
    onComplete: (blob, mime, duration) => {
      void submitAudio(blob, mime, duration);
    },
    onError: (message) => fail(new Error(message)),
  });

  recordingRef.current = recorder.recording;

  useEffect(() => {
    if (recorder.recording) setStatus("recording");
  }, [recorder.recording, setStatus]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [entries, status]);

  // `audio` is a fresh facade object on every render, so depending on it would
  // tear down an in-flight stream whenever playback state changed.
  const stopAudio = audio.stop;
  useEffect(() => {
    return () => {
      streamAbortRef.current?.abort();
      stopAudio();
    };
  }, [stopAudio]);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const response = await fetch("/api/health", { cache: "no-store" });
        const data = (await response.json()) as {
          access_required?: boolean;
          identity_required?: boolean;
          realtime_enabled?: boolean;
        };

        if (cancelled) return;

        if (data.realtime_enabled === true) {
          const support = detectRealtimeSupport();
          setRealtimeAvailable(support.supported);
          setRealtimeNotice(support.reason ?? "");
        } else {
          setRealtimeAvailable(false);
        }

        if (data.access_required) {
          setAccessRequired(true);
          const stored = window.localStorage.getItem(CODE_KEY) ?? "";
          if (stored) {
            const result = await verifyAccess(stored);
            if (!cancelled && result === "ok") setAccessCode(stored);
          }
        }

        if (data.identity_required) {
          setIdentityRequired(true);
          setAuthenticated(false);
          try {
            const probe = await fetch("/api/auth/session", {
              cache: "no-store",
            });
            if (probe.ok) {
              const body = (await probe.json()) as {
                authenticated?: boolean;
              };
              if (!cancelled && body.authenticated === true) {
                setAuthenticated(true);
              }
            }
          } catch {
            // Stay gated; the login form surfaces connectivity errors.
          }
        }
      } catch {
        // The app still works without the health probe; requests surface errors.
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  async function handleAccessSubmit(code: string) {
    setAccessBusy(true);
    setAccessError("");
    const result = await verifyAccess(code);
    setAccessBusy(false);

    if (result === "rate_limited") {
      setAccessError("Too many attempts. Wait a minute and try again.");
      return;
    }
    if (result !== "ok") {
      setAccessError("That code didn't work. Check it and try again.");
      return;
    }

    window.localStorage.setItem(CODE_KEY, code);
    setAccessCode(code);
  }

  async function handleIdentitySubmit(apiKey: string, code: string) {
    setAccessBusy(true);
    setAccessError("");
    try {
      if (accessRequired && code) {
        const result = await verifyAccess(code);
        if (result === "rate_limited") {
          setAccessError("Too many attempts. Wait a minute and try again.");
          return;
        }
        if (result !== "ok") {
          setAccessError("That access code didn't work. Check it and try again.");
          return;
        }
      }
      const response = await fetch("/api/auth/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(code ? { "x-access-code": code } : {}),
        },
        body: JSON.stringify({ api_key: apiKey }),
        cache: "no-store",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          detail?: { error_code?: string };
        };
        setAccessError(
          body.detail?.error_code === "ACCESS_DENIED"
            ? "That access code didn't work. Check it and try again."
            : "That API key didn't work. Check it and try again.",
        );
        return;
      }
      if (code) {
        window.localStorage.setItem(CODE_KEY, code);
        setAccessCode(code);
      }
      setAuthenticated(true);
    } catch {
      setAccessError("Sign in is unavailable right now. Try again shortly.");
    } finally {
      setAccessBusy(false);
    }
  }

  async function runStream(
    response: Response,
    controller: AbortController,
    userEntryId: string | null,
  ): Promise<void> {
    let completed = false;
    // Keep this turn's entry ids local. Shared refs would let an aborted turn
    // dismiss bubbles that belong to the next one.
    let pendingUserId: string | null = userEntryId;
    let agentEntryId: string | null = null;

    try {
      if (!response.ok) {
        handleUnauthorized(response);
        throw await errorFromResponse(response);
      }

      await consumeSse(response, {
        onSession: adoptSession,
        onTranscript: (transcript) => {
          pendingUserId = addEntry("user", transcript);
        },
        onDelta: (text) => {
          if (!agentEntryId) agentEntryId = addEntry("agent", "");
          queueText(agentEntryId, text);
          setStatus("speaking");
        },
        onAudio: (index, chunk) => {
          if (!mutedRef.current) audio.enqueue(index, chunk);
        },
        onWorkflow: (payload) => {
          applyWorkflow(payload as WorkflowPayload);
        },
        onDone: () => {
          completed = true;
        },
      });

      flushNow();

      if (!completed) {
        throw new ApiError(502, "The response stream ended unexpectedly.");
      }

      await audio.waitForIdle();
      if (!recordingRef.current) setStatus("idle");
    } catch (error) {
      flushNow();

      if (completed) return;

      audio.stop();
      if (pendingUserId) dismissEntry(pendingUserId);
      if (agentEntryId) dismissEntry(agentEntryId);

      if (!controller.signal.aborted) fail(error);
    } finally {
      flushNow();
    }
  }

  async function submitText(raw: string) {
    const message = raw.trim();
    if (!message || busy || recorder.recording) return;
    if (message.length > MAX_MESSAGE_CHARS) {
      fail(
        new Error(`Messages are limited to ${MAX_MESSAGE_CHARS} characters.`),
      );
      return;
    }

    setDraft("");

    if (liveMode && liveRef.current) {
      addEntry("user", message);
      setStatus("thinking");
      try {
        sendLiveText(message);
      } catch (error) {
        fail(error);
      }
      return;
    }

    audio.begin();
    setBusy(true);
    setStatus("thinking");
    const userEntryId = addEntry("user", message);

    const controller = new AbortController();
    streamAbortRef.current = controller;

    try {
      const response = await fetch("/api/chat/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders(),
        },
        body: JSON.stringify({
          session_id: sessionRef.current,
          message,
          speak: !muted,
        }),
        signal: controller.signal,
      });

      await runStream(response, controller, userEntryId);
    } catch (error) {
      if (!controller.signal.aborted) fail(error);
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        setBusy(false);
      }
    }
  }

  async function submitAudio(
    blob: Blob,
    mime: string,
    durationSeconds: number,
  ) {
    audio.begin();
    setBusy(true);
    setStatus("thinking");

    const extension = mime.includes("mp4")
      ? "m4a"
      : mime.includes("ogg")
        ? "ogg"
        : "webm";
    const form = new FormData();
    form.append("audio", blob, `recording.${extension}`);
    form.append("session_id", sessionRef.current);
    form.append("audio_duration", durationSeconds.toFixed(2));
    form.append("speak", String(!muted));

    const controller = new AbortController();
    streamAbortRef.current = controller;

    try {
      const response = await fetch("/api/voice/stream", {
        method: "POST",
        body: form,
        headers: authHeaders(),
        signal: controller.signal,
      });

      await runStream(response, controller, null);
    } catch (error) {
      if (!controller.signal.aborted) fail(error);
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        setBusy(false);
      }
    }
  }

  function toggleRecording() {
    if (liveMode) return;
    if (recorder.recording) recorder.stop();
    else void recorder.start();
  }

  function cancelRecording() {
    recorder.cancel();
    setStatus("idle");
  }

  function stopSpeaking() {
    if (liveMode) {
      interruptLive();
      return;
    }
    streamAbortRef.current?.abort();
    audio.stop();
    setStatus("idle");
  }

  function toggleMute() {
    setMuted((previous) => {
      const next = !previous;
      if (next) audio.stop();
      setLiveMuted(next);
      return next;
    });
  }

  async function playLastReply() {
    setStatus("speaking");
    await audio.resume();
    if (!recordingRef.current) setStatus("idle");
  }

  async function resetConversation() {
    await resetLiveState();

    streamAbortRef.current?.abort();
    audio.stop();
    flushNow();
    setDraft("");
    resetWorkflow();
    setStatus("idle");
    setBusy(false);

    const { previous } = startFreshSession();

    try {
      await fetch("/api/reset", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders(),
        },
        body: JSON.stringify({ session_id: previous }),
      });
    } catch {
      // The new client-side session is still clean; the old one expires by TTL.
    }
  }

  const confirmedAppointment = appointments.find(
    (appointment) => appointment.status === "confirmed",
  );
  const workflowLabel = confirmedAppointment
    ? "Booked"
    : workflow?.stage === "awaiting_confirmation"
      ? "Confirm"
      : workflow?.stage === "handed_off"
        ? "Handed off"
        : "Open";
  const workflowCopy = confirmedAppointment
    ? `${new Date(confirmedAppointment.startsAt).toLocaleString()} · ${confirmedAppointment.confirmationCode}`
    : workflow?.stage === "awaiting_confirmation" && workflow.draft?.startsAt
      ? `Proposed ${new Date(workflow.draft.startsAt).toLocaleString()}. Say yes to confirm.`
      : workflow?.stage === "handed_off"
        ? `A human has been asked to follow up${workflow.handoffReason ? `: ${workflow.handoffReason}` : "."}`
        : "Ask to schedule a time, or escalate to a person at any point.";

  const turns = entries.filter((entry) => entry.role !== "error").length;
  const statusLabel =
    muted && status === "speaking" ? "Responding" : STATUS_LABEL[status];

  if (booting) {
    return (
      <main className="boot" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>Loading Voxen…</span>
      </main>
    );
  }

  if (gated) {
    return (
      <AccessGate
        onSubmit={(code) => void handleAccessSubmit(code)}
        busy={accessBusy}
        error={accessError}
        identityRequired={identityRequired}
        accessRequired={accessRequired}
        onIdentitySubmit={(apiKey, code) => void handleIdentitySubmit(apiKey, code)}
      />
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <WaveIcon size={22} />
          </span>
          <div className="brand-text">
            <strong>Voxen</strong>
            <span>AI voice agent</span>
          </div>
        </div>

        <div className="topbar-actions">
          {realtimeAvailable ? (
            <button
              type="button"
              className={`btn${liveMode ? " is-live" : ""}`}
              onClick={toggleLive}
              disabled={busy && !liveMode}
              aria-pressed={liveMode}
            >
              {liveMode ? "End live" : "Live voice"}
            </button>
          ) : null}
          <span
            className={`status status-${status}`}
            role="status"
            aria-live="polite"
          >
            <i aria-hidden="true" />
            {statusLabel}
          </span>
          <button
            type="button"
            className="btn"
            onClick={() => void resetConversation()}
            disabled={entries.length === 0 && !busy}
          >
            <RefreshIcon size={16} />
            <span>New session</span>
          </button>
        </div>
      </header>

      <div className="workspace">
        <main className="chat">
          <div
            className={`chat-scroll${
              entries.length === 0 && status !== "thinking" ? " is-empty" : ""
            }`}
            ref={scrollRef}
          >
            {entries.length === 0 && status !== "thinking" ? (
              <section className="hero">
                <span className="hero-eyebrow">
                  <SparkIcon size={14} />
                  Voice-first assistant
                </span>
                <h1>Talk through anything, out loud.</h1>
                <p>
                  Ask a question, search the web, or think through a problem.
                  Voxen listens, reasons, and answers as it speaks.
                </p>
                <div className="suggestions">
                  {SUGGESTIONS.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      className="chip"
                      onClick={() => void submitText(suggestion)}
                      disabled={busy}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
              </section>
            ) : (
              <div className="thread" aria-live="polite">
                {entries.map((entry) => (
                  <MessageRow
                    key={entry.id}
                    entry={entry}
                    onDismiss={dismissEntry}
                  />
                ))}
                {status === "thinking" ? <TypingRow /> : null}
              </div>
            )}
          </div>

          <div className="composer">
            {audio.isPlaying ? (
              <div className="now-playing">
                <WaveBars active />
                <span>Speaking the reply…</span>
                <button
                  type="button"
                  className="link"
                  onClick={stopSpeaking}
                >
                  Stop
                </button>
              </div>
            ) : audio.playbackBlocked && audio.lastAudio ? (
              <div className="now-playing blocked">
                <PlayIcon size={14} />
                <span>Your browser blocked autoplay.</span>
                <button
                  type="button"
                  className="link"
                  onClick={() => void playLastReply()}
                >
                  Play reply
                </button>
              </div>
            ) : null}

            <form
              className="composer-inner"
              onSubmit={(event) => {
                event.preventDefault();
                void submitText(draft);
              }}
            >
              <button
                type="button"
                className={`mic${recorder.recording ? " is-recording" : ""}`}
                onClick={toggleRecording}
                disabled={!recorder.micSupported || liveMode}
                aria-label={
                  liveMode
                    ? "Live voice uses the microphone continuously"
                    : recorder.recording
                      ? "Stop recording"
                      : "Start recording"
                }
                title={
                  liveMode
                    ? "Live voice uses the microphone continuously"
                    : recorder.micSupported
                      ? recorder.recording
                        ? "Stop and send"
                        : "Start recording"
                      : "Microphone is not supported in this browser"
                }
              >
                {recorder.recording ? (
                  <StopIcon size={18} />
                ) : (
                  <MicIcon size={20} />
                )}
              </button>

              <input
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={
                  liveMode
                    ? "Type into the live conversation…"
                    : recorder.recording
                      ? `Listening… ${formatTime(recorder.elapsed)}`
                      : "Type a message, or tap the mic to speak"
                }
                aria-label="Message"
                maxLength={MAX_MESSAGE_CHARS}
                disabled={recorder.recording}
                enterKeyHint="send"
                autoComplete="off"
              />

              <button
                type="submit"
                className="send"
                disabled={!draft.trim() || busy || recorder.recording}
                aria-label="Send message"
              >
                <SendIcon size={18} />
              </button>
            </form>

            <div className="composer-meta">
              {liveMode ? (
                <>
                  <span className="hint">
                    Full-duplex live voice · interrupt by speaking · usage is capped per session
                  </span>
                  <button
                    type="button"
                    className="link danger"
                    onClick={() => void stopLive()}
                  >
                    End live
                  </button>
                </>
              ) : recorder.recording ? (
                <div className="recording-meta">
                  <span className="rec-dot" aria-hidden="true" />
                  <span>
                    {formatTime(recorder.elapsed)}{" "}
                    <span className="muted">
                      / {formatTime(MAX_RECORD_SECONDS)}
                    </span>
                  </span>
                  <WaveBars active />
                  <button
                    type="button"
                    className="link danger"
                    onClick={cancelRecording}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <>
                  <span className="hint">
                    Tap the mic to talk · Enter to send · Replies play
                    automatically
                    {realtimeNotice ? ` · ${realtimeNotice}` : ""}
                  </span>
                  <button
                    type="button"
                    className="link"
                    onClick={toggleMute}
                    aria-pressed={muted}
                  >
                    {muted ? "Sound off" : "Sound on"}
                  </button>
                </>
              )}
            </div>
          </div>
        </main>

        <aside className="rail" aria-label="Session details">
          <section className="card">
            <div className="card-head">
              <h2>Session</h2>
              <span className={`pill pill-${status}`}>{statusLabel}</span>
            </div>
            <dl className="stats">
              <div>
                <dt>Messages</dt>
                <dd>{turns}</dd>
              </div>
              <div>
                <dt>Input</dt>
                <dd>
                  {liveMode
                    ? "Live voice + text"
                    : recorder.micSupported
                      ? "Voice + text"
                      : "Text only"}
                </dd>
              </div>
              <div>
                <dt>ID</dt>
                <dd className="mono">{sessionId.slice(0, 8) || "—"}</dd>
              </div>
            </dl>
          </section>

          <section className="card workflow-card">
            <div className="card-head">
              <h2>Scheduling</h2>
              <span className="pill">{workflowLabel}</span>
            </div>
            <p className="workflow-copy">{workflowCopy}</p>
            {share ? (
              <div className="summary-box">
                <strong>{share.headline}</strong>
                {share.actionItems.length > 0 ? (
                  <ul>
                    {share.actionItems.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : null}
                <a href={share.url} target="_blank" rel="noreferrer">
                  Open shareable transcript
                </a>
                <div className="share-meta">
                  <span>
                    {share.expiresAt
                      ? `Expires ${new Date(share.expiresAt).toLocaleString()}`
                      : "Limited-time link"}
                  </span>
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => void revokeShareLink()}
                    disabled={shareBusy}
                  >
                    Revoke
                  </button>
                </div>
              </div>
            ) : null}
            {appointments.length > 0 ? (
              <div className="appointments">
                <div className="appointments-head">
                  <strong>Appointments</strong>
                  <span className="muted">{appointments.length}</span>
                </div>
                <ul className="appointment-list">
                  {appointments.map((appt) => (
                    <li key={appt.confirmationCode} className="appointment-item">
                      <div className="appointment-main">
                        <span className="appointment-code">{appt.confirmationCode}</span>
                        <span className="appointment-time">{new Date(appt.startsAt).toLocaleString()}</span>
                      </div>
                      <div className="appointment-meta">
                        {[appt.service, appt.name, appt.email, appt.phone].filter(Boolean).join(" · ") || "No contact details"}
                      </div>
                      {appt.notes ? <div className="appointment-meta">{appt.notes}</div> : null}
                      <div className="appointment-actions">
                        <button type="button" className="link-button" disabled={apptBusy} onClick={() => { setRescheduleCode(appt.confirmationCode); setRescheduleAt(appt.startsAt.slice(0, 16)); }}>Reschedule</button>
                        <button type="button" className="link-button danger" disabled={apptBusy} onClick={() => void cancelAppointmentAction(appt.confirmationCode)}>Cancel</button>
                      </div>
                      {rescheduleCode === appt.confirmationCode ? (
                        <div className="reschedule-row">
                          <input
                            type="datetime-local"
                            aria-label={`New time for ${appt.confirmationCode}`}
                            value={rescheduleAt}
                            onChange={(e) => setRescheduleAt(e.target.value)}
                          />
                          <button type="button" className="btn" disabled={apptBusy || !rescheduleAt} onClick={() => void rescheduleAppointmentAction(appt.confirmationCode)}>Save</button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="workflow-actions">
              <button
                type="button"
                className="btn"
                onClick={() => void submitText("I'd like to schedule an appointment.")}
                disabled={busy}
              >
                Schedule
              </button>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void submitText("I need to speak with a human about this.")
                }
                disabled={busy}
              >
                Human
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void shareTranscript()}
                disabled={busy || shareBusy}
              >
                Share
              </button>
            </div>
          </section>

          <section className="card">
            <h2>How it works</h2>
            <ol className="steps">
              <li>
                <span>1</span>
                <div>
                  <strong>Speak or type</strong>
                  <p>Ask anything in natural language.</p>
                </div>
              </li>
              <li>
                <span>2</span>
                <div>
                  <strong>Voxen reasons</strong>
                  <p>It searches the web when freshness matters.</p>
                </div>
              </li>
              <li>
                <span>3</span>
                <div>
                  <strong>Listen</strong>
                  <p>The answer streams in text and audio.</p>
                </div>
              </li>
            </ol>
          </section>

          <section className="card subtle">
            <h2>Tip</h2>
            <p>
              Follow-up questions keep the same context. Start a new session for
              a clean slate.
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}
