import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { config } from "./config";
import { AppError } from "./errors";
import { errorMessage, logWarning } from "./logger";
import {
  stateBackend,
  type StateDocument,
  type StoredAppointment,
  type StoredHandoff,
  type StoredShare,
  type StoredWorkflow,
} from "./state";

export type WorkflowStage =
  | "idle"
  | "collecting"
  | "awaiting_confirmation"
  | "confirmed"
  | "handed_off";

export interface AppointmentDraft {
  startsAt?: string;
  email?: string;
  name?: string;
  phone?: string;
  service?: string;
  notes?: string;
}

export type WorkflowSource = "sse" | "realtime" | "system";

export interface Appointment {
  id: string;
  confirmationCode: string;
  sessionId: string;
  startsAt: string;
  endsAt: string;
  email?: string;
  name?: string;
  phone?: string;
  service?: string;
  notes?: string;
  status: "confirmed" | "cancelled";
  createdAt: string;
  source: WorkflowSource;
  createdBy: WorkflowSource;
  confirmedAt: string;
  cancelledAt?: string;
  cancelledBy?: WorkflowSource;
  reminderAt?: string;
  reminderSentAt?: string;
  reminderClaimedUntil?: string;
  reminderAttempts?: number;
  reminderLastError?: string;
}

export interface WorkflowState {
  sessionId: string;
  stage: WorkflowStage;
  draft: AppointmentDraft;
  appointmentId?: string;
  handoffReason?: string;
  /** Hash of the one-time token returned by prepare_appointment. */
  confirmationTokenHash?: string;
  confirmationExpiresAt?: string;
  updatedAt: string;
}

export interface SharedTranscript {
  token: string;
  sessionId: string;
  summary: string;
  transcript: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
}

export interface HandoffRecord {
  id: string;
  sessionHash: string;
  reason: string;
  source: WorkflowSource;
  status: "open" | "resolved";
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export interface ReminderSummary {
  due: number;
  upcoming: number;
  sent: number;
  failed: number;
  claimed: number;
}

type PersistedState = {
  version: 1;
  appointments: Appointment[];
  workflows: Record<string, WorkflowState>;
  shares: Record<string, SharedTranscript>;
};

export type BookingResult =
  | { ok: true; appointment: Appointment }
  | { ok: false; reason: "slot_taken" };

export type ConfirmationResult =
  | { ok: true; appointment: Appointment }
  | {
      ok: false;
      reason: "no_preparation" | "invalid_token" | "expired_token" | "slot_taken";
    };

function legacyStorePath(): string {
  return resolve(/* turbopackIgnore: true */ process.cwd(), config.workflowStorePath);
}

async function maybeImportLegacy(document: StateDocument): Promise<void> {
  const hasData =
    Object.keys(document.workflows).length > 0 ||
    document.appointments.length > 0 ||
    Object.keys(document.shares).length > 0;
  if (hasData) return;
  let raw: string;
  try {
    raw = await readFile(legacyStorePath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    if (parsed.version !== 1 || !Array.isArray(parsed.appointments) || !parsed.workflows || typeof parsed.workflows !== "object") {
      throw new Error("unsupported workflow store version");
    }
    for (const [key, value] of Object.entries(parsed.workflows as Record<string, WorkflowState>)) {
      document.workflows[key] = value as unknown as StoredWorkflow;
    }
    document.appointments = (parsed.appointments as Appointment[]).map((item) => ({
      ...item,
      source: item.source ?? "system",
      createdBy: item.createdBy ?? item.source ?? "system",
      confirmedAt: item.confirmedAt ?? item.createdAt,
    })) as unknown as StoredAppointment[];
    if (parsed.shares && typeof parsed.shares === "object") {
      document.shares = parsed.shares as unknown as Record<string, StoredShare>;
    }
    logWarning("workflow.legacy_imported", { path: config.workflowStorePath });
  } catch (err) {
    logWarning("workflow.store_corrupt", { message: errorMessage(err) });
    throw new AppError("CONFIG_ERROR", "The persisted workflow store is unreadable.", 500);
  }
}

async function withWorkflowState<T>(
  mutation: (document: StateDocument) => T | Promise<T>,
): Promise<T> {
  return stateBackend().withLock("workflow", async () =>
    stateBackend().write(async (document) => {
      await maybeImportLegacy(document);
      return mutation(document);
    }),
  );
}

async function readWorkflowState<T>(select: (document: StateDocument) => T): Promise<T> {
  return stateBackend().withLock("workflow", async () =>
    stateBackend().write(async (document) => {
      await maybeImportLegacy(document);
      return select(document);
    }),
  );
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Human-readable but high-entropy code. Twelve hex characters give 48 bits,
 * which makes collisions and blind guessing impractical. Uniqueness against
 * the persisted appointments is still checked inside the write lock.
 */
function confirmationCode(): string {
  return `VXN-${randomBytes(6).toString("hex").toUpperCase()}`;
}

function hashConfirmationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Hashes are fixed-length hex strings, so a constant-time compare is safe. */
function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && a.length === 64 && timingSafeEqual(a, b);
}

/** Confirmation secrets and share metadata stay server-side in public payloads. */
function publicWorkflow(workflow: WorkflowState | null): WorkflowState | null {
  if (!workflow) return null;
  const {
    confirmationTokenHash: _hash,
    confirmationExpiresAt: _expiresAt,
    ...safe
  } = workflow;
  return safe;
}

function clearConfirmation(workflow: WorkflowState): void {
  workflow.confirmationTokenHash = undefined;
  workflow.confirmationExpiresAt = undefined;
}

function ensureWorkflow(document: StateDocument, sessionId: string): StoredWorkflow {
  let workflow = document.workflows[sessionId];
  if (!workflow) {
    workflow = {
      sessionId,
      stage: "idle",
      draft: {},
      updatedAt: nowIso(),
    };
    document.workflows[sessionId] = workflow;
  }
  return workflow;
}

export async function getWorkflow(
  sessionId: string,
): Promise<WorkflowState | null> {
  return readWorkflowState((document) =>
    publicWorkflow((document.workflows[sessionId] as unknown as WorkflowState | undefined) ?? null),
  );
}

function ensureOpenHandoff(
  document: StateDocument,
  input: {
    sessionId: string;
    reason: string;
    source: WorkflowSource;
    createdAt: string;
  },
): StoredHandoff {
  const existing = document.handoffs.find(
    (item) =>
      item.sessionId === input.sessionId &&
      item.status === "open" &&
      item.reason === input.reason,
  );
  if (existing) {
    existing.updatedAt = input.createdAt;
    return existing;
  }
  const record: StoredHandoff = {
    id: randomUUID(),
    sessionId: input.sessionId,
    reason: input.reason.slice(0, 500),
    source: input.source,
    status: "open",
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
  document.handoffs.push(record);
  if (document.handoffs.length > 2_000) {
    const resolvedIndex = document.handoffs.findIndex(
      (item) => item.status === "resolved",
    );
    if (resolvedIndex >= 0) document.handoffs.splice(resolvedIndex, 1);
  }
  return record;
}

function publicHandoff(record: StoredHandoff): HandoffRecord {
  return {
    id: record.id,
    sessionHash: createHash("sha256")
      .update(record.sessionId)
      .digest("hex")
      .slice(0, 16),
    reason: record.reason,
    source: record.source,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.resolvedAt ? { resolvedAt: record.resolvedAt } : {}),
  };
}

export async function updateWorkflow(
  sessionId: string,
  patch: {
    stage?: WorkflowStage;
    draft?: AppointmentDraft;
    handoffReason?: string;
    confirmationTokenHash?: string;
    confirmationExpiresAt?: string;
    source?: WorkflowSource;
  },
): Promise<WorkflowState> {
  return withWorkflowState((document) => {
    const workflow = ensureWorkflow(document, sessionId);
    if (patch.stage) workflow.stage = patch.stage;
    if (patch.draft) workflow.draft = { ...workflow.draft, ...patch.draft };
    if (patch.handoffReason !== undefined) {
      workflow.handoffReason = patch.handoffReason;
    }
    if (patch.confirmationTokenHash !== undefined) {
      workflow.confirmationTokenHash = patch.confirmationTokenHash;
    }
    if (patch.confirmationExpiresAt !== undefined) {
      workflow.confirmationExpiresAt = patch.confirmationExpiresAt;
    }
    workflow.updatedAt = nowIso();
    if (patch.stage === "handed_off" || workflow.stage === "handed_off") {
      ensureOpenHandoff(document, {
        sessionId,
        reason: workflow.handoffReason ?? "unspecified",
        source: patch.source ?? "system",
        createdAt: workflow.updatedAt,
      });
    }
    return publicWorkflow(workflow as unknown as WorkflowState)!;
  });
}

function bookInState(
  document: StateDocument,
  input: {
    sessionId: string;
    startsAt: string;
    email?: string;
    name?: string;
    phone?: string;
    service?: string;
    notes?: string;
    source: WorkflowSource;
  },
): BookingResult {
  const startsAt = new Date(input.startsAt).toISOString();
  const endsAt = new Date(
    Date.parse(startsAt) + config.appointmentMinutes * 60_000,
  ).toISOString();

  const taken = document.appointments.some(
    (item) => item.status === "confirmed" && item.startsAt === startsAt,
  );
  if (taken) return { ok: false, reason: "slot_taken" };

  const createdAt = nowIso();
  let confirmationCodeValue = confirmationCode();
  while (
    document.appointments.some(
      (item) => item.confirmationCode === confirmationCodeValue,
    )
  ) {
    confirmationCodeValue = confirmationCode();
  }
  const appointment: StoredAppointment = {
    id: randomUUID(),
    confirmationCode: confirmationCodeValue,
    sessionId: input.sessionId,
    startsAt,
    endsAt,
    ...(input.email ? { email: input.email } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(input.phone ? { phone: input.phone } : {}),
    ...(input.service ? { service: input.service } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
    status: "confirmed",
    createdAt,
    source: input.source,
    createdBy: input.source,
    confirmedAt: createdAt,
    reminderAt: new Date(
      Math.max(Date.parse(createdAt), Date.parse(startsAt) - config.reminderLeadMs),
    ).toISOString(),
  };
  document.appointments.push(appointment);

  const workflow = ensureWorkflow(document, input.sessionId);
  workflow.stage = "confirmed";
  workflow.draft = {
    startsAt,
    ...(input.email ? { email: input.email } : {}),
    ...(input.name ? { name: input.name } : {}),
    ...(input.phone ? { phone: input.phone } : {}),
    ...(input.service ? { service: input.service } : {}),
    ...(input.notes ? { notes: input.notes } : {}),
  };
  workflow.appointmentId = appointment.id;
  workflow.handoffReason = undefined;
  clearConfirmation(workflow);
  workflow.updatedAt = createdAt;

  return { ok: true, appointment: appointment as unknown as Appointment };
}

export async function bookAppointment(input: {
  sessionId: string;
  startsAt: string;
  email?: string;
  name?: string;
  phone?: string;
  service?: string;
  notes?: string;
  source?: WorkflowSource;
}): Promise<BookingResult> {
  const parsed = new Date(input.startsAt);
  if (!Number.isFinite(parsed.getTime())) {
    throw new AppError("INVALID_BODY", "Appointment time must be an ISO date", 400);
  }

  return withWorkflowState((document) =>
    bookInState(document, {
      sessionId: input.sessionId,
      startsAt: parsed.toISOString(),
      email: input.email,
      name: input.name,
      phone: input.phone,
      service: input.service,
      notes: input.notes,
      source: input.source ?? "system",
    }),
  );
}

export async function prepareConfirmation(input: {
  sessionId: string;
  startsAt: string;
  email?: string;
  name?: string;
  phone?: string;
  service?: string;
  notes?: string;
}): Promise<{ token: string; expiresAt: string; startsAt: string; endsAt: string }> {
  const startsAt = new Date(input.startsAt).toISOString();
  const endsAt = new Date(
    Date.parse(startsAt) + config.appointmentMinutes * 60_000,
  ).toISOString();
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(
    Date.now() + Math.max(0, config.confirmationTtlMs),
  ).toISOString();

  await withWorkflowState((document) => {
    const workflow = ensureWorkflow(document, input.sessionId);
    workflow.stage = "awaiting_confirmation";
    workflow.draft = {
      startsAt,
      ...(input.email ? { email: input.email } : {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.phone ? { phone: input.phone } : {}),
      ...(input.service ? { service: input.service } : {}),
      ...(input.notes ? { notes: input.notes } : {}),
    };
    workflow.confirmationTokenHash = hashConfirmationToken(token);
    workflow.confirmationExpiresAt = expiresAt;
    workflow.appointmentId = undefined;
    workflow.handoffReason = undefined;
    workflow.updatedAt = nowIso();
  });

  return { token, expiresAt, startsAt, endsAt };
}

export async function confirmReservation(input: {
  sessionId: string;
  token: string;
  source: WorkflowSource;
}): Promise<ConfirmationResult> {
  return withWorkflowState((document) => {
    const workflow = document.workflows[input.sessionId];
    if (
      !workflow ||
      workflow.stage !== "awaiting_confirmation" ||
      !workflow.draft.startsAt ||
      !workflow.confirmationTokenHash
    ) {
      return { ok: false as const, reason: "no_preparation" };
    }

    const expiresAt = workflow.confirmationExpiresAt
      ? Date.parse(workflow.confirmationExpiresAt)
      : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      clearConfirmation(workflow);
      workflow.stage = "collecting";
      workflow.updatedAt = nowIso();
      return { ok: false as const, reason: "expired_token" };
    }

    if (!sameHash(hashConfirmationToken(input.token), workflow.confirmationTokenHash)) {
      return { ok: false as const, reason: "invalid_token" };
    }

    // The token is single-use; consume it before side effects so a retry needs
    // a fresh prepare step even if the slot was taken in the meantime.
    clearConfirmation(workflow);
    return bookInState(document, {
      sessionId: input.sessionId,
      startsAt: workflow.draft.startsAt,
      email: workflow.draft.email,
      name: workflow.draft.name,
      phone: workflow.draft.phone,
      service: workflow.draft.service,
      notes: workflow.draft.notes,
      source: input.source,
    });
  });
}

export async function cancelAppointment(
  confirmationCode: string,
  sessionId?: string,
  source: WorkflowSource = "system",
): Promise<boolean> {
  return withWorkflowState((document) => {
    const normalized = confirmationCode.toUpperCase().trim();
    // Reject ambiguous matches as well as missing ones. Codes are unique for
    // new bookings, but older stores may contain duplicates; cancelling the
    // wrong appointment is worse than asking the caller to retry.
    const matches = document.appointments.filter(
      (item) =>
        item.confirmationCode === normalized &&
        item.status === "confirmed" &&
        (!sessionId || item.sessionId === sessionId),
    );
    if (matches.length !== 1) return false;
    const appointment = matches[0];

    appointment.status = "cancelled";
    appointment.cancelledAt = nowIso();
    appointment.cancelledBy = source;
    if (appointment.sessionId) {
      const workflow = document.workflows[appointment.sessionId];
      if (workflow?.appointmentId === appointment.id) {
        workflow.stage = "idle";
        workflow.appointmentId = undefined;
        clearConfirmation(workflow);
        workflow.updatedAt = nowIso();
      }
    }
    return true;
  });
}

export async function listAppointments(
  sessionId?: string,
): Promise<Appointment[]> {
  return readWorkflowState((document) =>
    (document.appointments as unknown as Appointment[])
      .filter(
        (item) =>
          item.status === "confirmed" && (!sessionId || item.sessionId === sessionId),
      )
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt)),
  );
}

export async function createShare(input: {
  sessionId: string;
  summary: string;
  transcript: string;
}): Promise<SharedTranscript> {
  return withWorkflowState((document) => {
    let token = randomUUID().replace(/-/g, "");
    while (document.shares[token]) token = randomUUID().replace(/-/g, "");

    const createdAt = nowIso();
    const share: StoredShare = {
      token,
      sessionId: input.sessionId,
      summary: input.summary,
      transcript: input.transcript,
      createdAt,
      expiresAt: new Date(
        Date.parse(createdAt) + Math.max(0, config.shareTtlMs),
      ).toISOString(),
    };
    document.shares[token] = share;
    return share as unknown as SharedTranscript;
  });
}

export async function getShare(token: string): Promise<SharedTranscript | null> {
  return readWorkflowState((document) => {
    const share = document.shares[token] as unknown as SharedTranscript | undefined;
    if (!share || share.revokedAt) return null;
    const expiresAt = share.expiresAt ? Date.parse(share.expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    return share;
  });
}

export async function revokeShare(
  token: string,
  sessionId: string,
): Promise<boolean> {
  return withWorkflowState((document) => {
    const share = document.shares[token];
    if (!share || share.sessionId !== sessionId || share.revokedAt) return false;
    share.revokedAt = nowIso();
    return true;
  });
}

export async function workflowStats(): Promise<{
  appointments: number;
  workflows: number;
}> {
  return readWorkflowState((document) => ({
    appointments: document.appointments.filter((item) => item.status === "confirmed").length,
    workflows: Object.keys(document.workflows).length,
  }));
}

export async function rescheduleAppointment(input: {
  sessionId: string;
  confirmationCode: string;
  startsAt: string;
  source?: WorkflowSource;
}): Promise<BookingResult | { ok: false; reason: "not_found" | "slot_taken" | "invalid_time" }> {
  const parsed = new Date(input.startsAt);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= Date.now()) {
    return { ok: false, reason: "invalid_time" };
  }
  const startsAt = parsed.toISOString();
  const endsAt = new Date(parsed.getTime() + config.appointmentMinutes * 60_000).toISOString();
  return withWorkflowState((document) => {
    const normalized = input.confirmationCode.toUpperCase().trim();
    const appointment = document.appointments.find(
      (item) =>
        item.confirmationCode === normalized &&
        item.status === "confirmed" &&
        item.sessionId === input.sessionId,
    );
    if (!appointment) return { ok: false as const, reason: "not_found" as const };
    const taken = document.appointments.some(
      (item) =>
        item.id !== appointment.id &&
        item.status === "confirmed" &&
        item.startsAt === startsAt,
    );
    if (taken) return { ok: false as const, reason: "slot_taken" as const };
    appointment.startsAt = startsAt;
    appointment.endsAt = endsAt;
    appointment.source = input.source ?? "system";
    appointment.confirmedAt = nowIso();
    appointment.reminderAt = new Date(
      Math.max(Date.parse(appointment.confirmedAt), Date.parse(startsAt) - config.reminderLeadMs),
    ).toISOString();
    appointment.reminderSentAt = undefined;
    appointment.reminderClaimedUntil = undefined;
    appointment.reminderAttempts = 0;
    appointment.reminderLastError = undefined;
    const workflow = ensureWorkflow(document, input.sessionId);
    workflow.stage = "confirmed";
    workflow.draft = {
      ...workflow.draft,
      startsAt,
      email: appointment.email,
      name: appointment.name,
      phone: appointment.phone,
      service: appointment.service,
      notes: appointment.notes,
    };
    workflow.appointmentId = appointment.id;
    clearConfirmation(workflow);
    workflow.updatedAt = nowIso();
    return { ok: true as const, appointment: appointment as unknown as Appointment };
  });
}


/** Queryable handoff records, newest first. */
export async function listHandoffs(
  options: { status?: "open" | "resolved"; limit?: number } = {},
): Promise<HandoffRecord[]> {
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  return readWorkflowState((document) =>
    document.handoffs
      .filter((item) => !options.status || item.status === options.status)
      .slice()
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, limit)
      .map(publicHandoff),
  );
}

export async function resolveHandoff(
  id: string,
): Promise<HandoffRecord | null> {
  return withWorkflowState((document) => {
    const record = document.handoffs.find((item) => item.id === id);
    if (!record) return null;
    if (record.status !== "resolved") {
      record.status = "resolved";
      record.resolvedAt = nowIso();
      record.updatedAt = record.resolvedAt;
    }
    return publicHandoff(record);
  });
}

/**
 * Atomically claims due reminders using a lease so concurrent workers cannot
 * both deliver the same appointment reminder. Failed deliveries clear the
 * lease and are retried on a later pass; successful ones set reminderSentAt.
 */
export async function claimDueReminders(options: {
  now?: Date;
  limit?: number;
} = {}): Promise<Appointment[]> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  const claimedUntil = new Date(nowMs + config.reminderLeaseMs).toISOString();

  return withWorkflowState((document) => {
    const due = (document.appointments as unknown as Appointment[])
      .filter((item) => {
        if (item.status !== "confirmed" || item.reminderSentAt || !item.reminderAt) {
          return false;
        }
        if (Date.parse(item.reminderAt) > nowMs) return false;
        if (item.reminderClaimedUntil && Date.parse(item.reminderClaimedUntil) > nowMs) {
          return false;
        }
        return true;
      })
      .sort((left, right) => left.reminderAt!.localeCompare(right.reminderAt!))
      .slice(0, limit);

    for (const appointment of due) {
      appointment.reminderClaimedUntil = claimedUntil;
      appointment.reminderAttempts = (appointment.reminderAttempts ?? 0) + 1;
    }
    return due.map((item) => ({ ...item }));
  });
}

export async function markReminderSent(
  appointmentId: string,
  sentAt = new Date(),
): Promise<Appointment | null> {
  return withWorkflowState((document) => {
    const appointment = document.appointments.find(
      (item) => item.id === appointmentId,
    );
    if (!appointment) return null;
    appointment.reminderSentAt = sentAt.toISOString();
    appointment.reminderClaimedUntil = undefined;
    appointment.reminderLastError = undefined;
    return appointment as unknown as Appointment;
  });
}

export async function markReminderFailed(
  appointmentId: string,
  message: string,
): Promise<Appointment | null> {
  return withWorkflowState((document) => {
    const appointment = document.appointments.find(
      (item) => item.id === appointmentId,
    );
    if (!appointment) return null;
    appointment.reminderClaimedUntil = undefined;
    appointment.reminderLastError = message.slice(0, 200);
    return appointment as unknown as Appointment;
  });
}

/** Observable reminder counts for operators. */
export async function reminderSummary(
  now = new Date(),
): Promise<ReminderSummary> {
  const nowMs = now.getTime();
  return readWorkflowState((document) => {
    const summary: ReminderSummary = {
      due: 0,
      upcoming: 0,
      sent: 0,
      failed: 0,
      claimed: 0,
    };
    for (const item of document.appointments) {
      if (item.status !== "confirmed") continue;
      if (item.reminderSentAt) {
        summary.sent += 1;
        continue;
      }
      if (item.reminderLastError) summary.failed += 1;
      if (item.reminderClaimedUntil && Date.parse(item.reminderClaimedUntil) > nowMs) {
        summary.claimed += 1;
        continue;
      }
      if (item.reminderAt && Date.parse(item.reminderAt) <= nowMs) {
        summary.due += 1;
      } else {
        summary.upcoming += 1;
      }
    }
    return summary;
  });
}
