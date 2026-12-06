import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { GET as getAppointments, POST as postAppointments } from "@/app/api/appointments/route";
import { config } from "@/lib/config";
import { resetStateBackend } from "@/lib/state";
import { confirmReservation, prepareConfirmation } from "@/lib/workflow-store";

let directory = "";
let counter = 0;

function session(): string {
  counter += 1;
  return `appt-route-${counter}-000000000000`;
}

beforeEach(async () => {
  resetStateBackend();
  directory = await mkdtemp(join(tmpdir(), "voxen-appt-routes-"));
  config.workflowStorePath = join(directory, "workflow.json");
  config.stateStorePath = join(directory, "state.json");
  config.stateBackend = "file";
  config.workflowEnabled = true;
  config.accessCode = "";
  config.rateLimitRequests = 1_000;
  config.appointmentMinutes = 30;
});

afterAll(async () => {
  resetStateBackend();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("appointments routes", () => {
  it("lists and cancels appointments for the session", async () => {
    const id = session();
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    start.setUTCHours(10, 0, 0, 0);
    const prep = await prepareConfirmation({
      sessionId: id,
      startsAt: start.toISOString(),
      email: "a@example.com",
      name: "Alex",
      service: "demo",
    });
    const confirmed = await confirmReservation({ sessionId: id, token: prep.token, source: "sse" });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const list = await getAppointments(new NextRequest(`http://localhost/api/appointments?session_id=${id}`));
    const listBody = (await list.json()) as { appointments?: Array<{ confirmationCode: string; service?: string }> };
    expect(list.status).toBe(200);
    expect(listBody.appointments?.[0]?.confirmationCode).toBe(confirmed.appointment.confirmationCode);
    expect(listBody.appointments?.[0]?.service).toBe("demo");

    const cancel = await postAppointments(new NextRequest("http://localhost/api/appointments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: id, action: "cancel", confirmation_code: confirmed.appointment.confirmationCode }),
    }));
    expect(cancel.status).toBe(200);
  });

  it("reschedules an appointment for the session", async () => {
    const id = session();
    const start = new Date(Date.now() + 48 * 60 * 60 * 1000);
    start.setUTCHours(10, 0, 0, 0);
    const prep = await prepareConfirmation({ sessionId: id, startsAt: start.toISOString(), email: "a@example.com" });
    const confirmed = await confirmReservation({ sessionId: id, token: prep.token, source: "sse" });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;
    const next = new Date(start);
    next.setUTCHours(11, 0, 0, 0);

    const res = await postAppointments(new NextRequest("http://localhost/api/appointments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: id, action: "reschedule", confirmation_code: confirmed.appointment.confirmationCode, starts_at: next.toISOString() }),
    }));
    const body = (await res.json()) as { ok?: boolean; appointments?: Array<{ startsAt: string }> };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.appointments?.[0]?.startsAt).toBe(next.toISOString());
  });
});
