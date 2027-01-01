import { createHmac } from "node:crypto";
import { config } from "./config";
import { errorMessage, logEvent, logWarning } from "./logger";
import {
  claimDueReminders,
  markReminderFailed,
  markReminderSent,
  type Appointment,
} from "./workflow-store";

export type ReminderDelivery = (appointment: Appointment) => Promise<void>;

export interface ReminderProcessResult {
  claimed: number;
  sent: number;
  failed: number;
  results: Array<{
    id: string;
    confirmationCode: string;
    status: "sent" | "failed";
    error?: string;
  }>;
}

function signPayload(body: string): string {
  return `sha256=${createHmac("sha256", config.reminderWebhookSecret)
    .update(body)
    .digest("hex")}`;
}

async function deliverWebhook(appointment: Appointment): Promise<void> {
  const body = JSON.stringify({
    event: "appointment.reminder",
    appointment: {
      id: appointment.id,
      confirmation_code: appointment.confirmationCode,
      starts_at: appointment.startsAt,
      ends_at: appointment.endsAt,
      ...(appointment.name ? { name: appointment.name } : {}),
      ...(appointment.email ? { email: appointment.email } : {}),
      ...(appointment.phone ? { phone: appointment.phone } : {}),
      ...(appointment.service ? { service: appointment.service } : {}),
    },
    reminder_at: appointment.reminderAt,
    attempt: appointment.reminderAttempts ?? 0,
  });
  const response = await fetch(config.reminderWebhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-voxen-event": "appointment.reminder",
      "x-voxen-idempotency-key": `reminder:${appointment.id}`,
      ...(config.reminderWebhookSecret
        ? { "x-voxen-signature": signPayload(body) }
        : {}),
    },
    body,
    signal: AbortSignal.timeout(5_000),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`reminder webhook returned HTTP ${response.status}`);
  }
}

async function defaultDeliver(appointment: Appointment): Promise<void> {
  if (config.reminderWebhookUrl) {
    await deliverWebhook(appointment);
    return;
  }
  // Local/self-hosted mode has no outbound channel; logging the dispatch and
  // recording reminderSentAt keeps delivery idempotent and observable.
  logEvent("reminder.dispatched", {
    appointmentId: appointment.id,
    confirmationCode: appointment.confirmationCode,
    startsAt: appointment.startsAt,
    reminderAt: appointment.reminderAt,
  });
}

/**
 * Claims and delivers due appointment reminders. Safe to run concurrently:
 * claims are leased in the shared store and reminderSentAt makes success
 * terminal, so repeated runs never send the same reminder twice.
 */
export async function processDueReminders(options: {
  now?: Date;
  limit?: number;
  deliver?: ReminderDelivery;
} = {}): Promise<ReminderProcessResult> {
  const now = options.now ?? new Date();
  const claimed = await claimDueReminders({ now, limit: options.limit });
  const deliver = options.deliver ?? defaultDeliver;
  const result: ReminderProcessResult = {
    claimed: claimed.length,
    sent: 0,
    failed: 0,
    results: [],
  };

  for (const appointment of claimed) {
    try {
      await deliver(appointment);
      await markReminderSent(appointment.id, now);
      result.sent += 1;
      result.results.push({
        id: appointment.id,
        confirmationCode: appointment.confirmationCode,
        status: "sent",
      });
      if (!config.reminderWebhookUrl && !options.deliver) {
        // defaultDeliver already logged; keep result observable without noise.
      } else {
        logEvent("reminder.sent", {
          appointmentId: appointment.id,
          confirmationCode: appointment.confirmationCode,
          attempt: appointment.reminderAttempts ?? 0,
        });
      }
    } catch (err) {
      const message = errorMessage(err);
      await markReminderFailed(appointment.id, message);
      result.failed += 1;
      result.results.push({
        id: appointment.id,
        confirmationCode: appointment.confirmationCode,
        status: "failed",
        error: message,
      });
      logWarning("reminder.failed", {
        appointmentId: appointment.id,
        confirmationCode: appointment.confirmationCode,
        attempt: appointment.reminderAttempts ?? 0,
        message,
      });
    }
  }

  return result;
}
