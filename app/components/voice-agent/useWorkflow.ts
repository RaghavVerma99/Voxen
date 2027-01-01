"use client";

import { useCallback, useState } from "react";

export interface WorkflowSnapshot {
  stage: string;
  draft?: { startsAt?: string; email?: string; name?: string; phone?: string; service?: string; notes?: string };
  handoffReason?: string;
}

export interface AppointmentRecord {
  confirmationCode: string;
  startsAt: string;
  endsAt: string;
  status: string;
  email?: string;
  name?: string;
  phone?: string;
  service?: string;
  notes?: string;
}

export interface WorkflowPayload {
  workflow?: WorkflowSnapshot | null;
  appointments?: AppointmentRecord[];
}

export interface ShareState {
  headline: string;
  actionItems: string[];
  url: string;
  token: string;
  expiresAt: string;
}

export interface WorkflowOptions {
  getSessionId: () => string;
  authHeaders: () => Record<string, string>;
  handleUnauthorized: (response: Response) => boolean;
  addEntry: (role: "user" | "agent" | "error", text: string) => string;
  fail: (error: unknown) => void;
  errorFromResponse: (response: Response) => Promise<Error>;
}

/**
 * Booking workflow state plus appointment actions, reschedule form state, and
 * transcript sharing. All mutations are server-scoped to the active session.
 */
export function useWorkflow({
  getSessionId,
  authHeaders,
  handleUnauthorized,
  addEntry,
  fail,
  errorFromResponse,
}: WorkflowOptions) {
  const [workflow, setWorkflow] = useState<WorkflowSnapshot | null>(null);
  const [appointments, setAppointments] = useState<AppointmentRecord[]>([]);
  const [share, setShare] = useState<ShareState | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const [rescheduleCode, setRescheduleCode] = useState<string | null>(null);
  const [rescheduleAt, setRescheduleAt] = useState("");
  const [apptBusy, setApptBusy] = useState(false);

  const applyWorkflow = useCallback((payload: WorkflowPayload) => {
    setWorkflow(payload.workflow ?? null);
    setAppointments(payload.appointments ?? []);
  }, []);

  const loadWorkflow = useCallback(
    async (id: string) => {
      try {
        const response = await fetch(
          `/api/workflow?session_id=${encodeURIComponent(id)}`,
          { headers: authHeaders(), cache: "no-store" },
        );
        if (!response.ok) return;
        applyWorkflow((await response.json()) as WorkflowPayload);
      } catch {
        // Scheduling state is optional; the conversation still works.
      }
    },
    [applyWorkflow, authHeaders],
  );

  const cancelAppointmentAction = useCallback(
    async (code: string) => {
      setApptBusy(true);
      try {
        const response = await fetch("/api/appointments", {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeaders() },
          body: JSON.stringify({
            session_id: getSessionId(),
            action: "cancel",
            confirmation_code: code,
          }),
        });
        if (handleUnauthorized(response)) return;
        const data = (await response.json()) as WorkflowPayload & {
          detail?: { message?: string };
        };
        if (!response.ok) {
          throw new Error(data?.detail?.message ?? "Could not cancel appointment.");
        }
        setAppointments(data.appointments ?? []);
        addEntry("agent", `Appointment ${code} cancelled.`);
      } catch (error) {
        fail(error);
      } finally {
        setApptBusy(false);
      }
    },
    [addEntry, authHeaders, fail, getSessionId, handleUnauthorized],
  );

  const rescheduleAppointmentAction = useCallback(
    async (code: string) => {
      if (!rescheduleAt) return;
      setApptBusy(true);
      try {
        const startsAt = new Date(rescheduleAt).toISOString();
        const response = await fetch("/api/appointments", {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeaders() },
          body: JSON.stringify({
            session_id: getSessionId(),
            action: "reschedule",
            confirmation_code: code,
            starts_at: startsAt,
          }),
        });
        if (handleUnauthorized(response)) return;
        const data = (await response.json()) as WorkflowPayload & {
          detail?: { message?: string };
        };
        if (!response.ok) {
          throw new Error(
            data?.detail?.message ?? "Could not reschedule appointment.",
          );
        }
        setAppointments(data.appointments ?? []);
        setRescheduleCode(null);
        setRescheduleAt("");
        addEntry("agent", `Appointment ${code} rescheduled.`);
      } catch (error) {
        fail(error);
      } finally {
        setApptBusy(false);
      }
    },
    [
      addEntry,
      authHeaders,
      fail,
      getSessionId,
      handleUnauthorized,
      rescheduleAt,
    ],
  );

  const shareTranscript = useCallback(async () => {
    setShareBusy(true);
    try {
      const response = await fetch("/api/workflow/summary", {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ session_id: getSessionId() }),
      });
      if (!response.ok) {
        handleUnauthorized(response);
        throw await errorFromResponse(response);
      }

      const data = (await response.json()) as {
        summary?: { headline?: string; action_items?: string[] };
        share_url?: string;
        share_token?: string;
        share_expires_at?: string;
      };
      setShare({
        headline: data.summary?.headline ?? "Session summary",
        actionItems: data.summary?.action_items ?? [],
        url: data.share_url ?? "",
        token: data.share_token ?? "",
        expiresAt: data.share_expires_at ?? "",
      });
    } catch (error) {
      fail(error);
    } finally {
      setShareBusy(false);
    }
  }, [authHeaders, errorFromResponse, fail, getSessionId, handleUnauthorized]);

  const revokeShareLink = useCallback(async () => {
    if (!share?.token) return;
    setShareBusy(true);
    try {
      const response = await fetch("/api/workflow/share/revoke", {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({
          session_id: getSessionId(),
          share_token: share.token,
        }),
      });
      if (!response.ok) {
        handleUnauthorized(response);
        throw await errorFromResponse(response);
      }
      setShare(null);
    } catch (error) {
      fail(error);
    } finally {
      setShareBusy(false);
    }
  }, [
    authHeaders,
    errorFromResponse,
    fail,
    getSessionId,
    handleUnauthorized,
    share?.token,
  ]);

  const resetWorkflow = useCallback(() => {
    setWorkflow(null);
    setAppointments([]);
    setShare(null);
    setRescheduleCode(null);
    setRescheduleAt("");
  }, []);

  return {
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
  };
}
