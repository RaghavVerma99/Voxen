import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GET as getHandoffs,
  PATCH as patchHandoff,
} from "@/app/api/admin/handoffs/route";
import {
  GET as getReminders,
  POST as postReminders,
} from "@/app/api/admin/reminders/route";
import { config } from "@/lib/config";
import { processDueReminders } from "@/lib/reminders";
import {
  createMemoryStateBackend,
  useStateBackendForTests,
} from "@/lib/state";
import {
  bookAppointment,
  listHandoffs,
  reminderSummary,
  resolveHandoff,
  updateWorkflow,
} from "@/lib/workflow-store";

let directory = "";

beforeEach(async () => {
  useStateBackendForTests(createMemoryStateBackend());
  directory = await mkdtemp(join(tmpdir(), "voxen-reminders-"));
  config.workflowStorePath = join(directory, "workflow.json");
  config.workflowEnabled = true;
  config.reminderLeadMs = 24 * 60 * 60 * 1_000;
  config.reminderLeaseMs = 60_000;
  config.reminderWebhookUrl = "";
  config.reminderWebhookSecret = "";
  config.adminApiKey = "a-very-long-admin-key-123456";
  config.accessCode = "";
  config.rateLimitRequests = 1_000;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  config.reminderWebhookUrl = "";
  config.reminderWebhookSecret = "";
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("idempotent observable reminders", () => {
  it("creates reminder times and processes each due appointment once", async () => {
    const now = new Date("2027-01-10T12:00:00.000Z");
    const booked = await bookAppointment({
      sessionId: "reminder-session-0000000001",
      startsAt: "2027-01-11T10:00:00.000Z",
    });
    if (!booked.ok) throw new Error("expected booking");
    expect(booked.appointment.reminderAt).toBe("2027-01-10T10:00:00.000Z");
    expect(await reminderSummary(new Date("2027-01-10T09:00:00.000Z"))).toMatchObject({
      upcoming: 1,
      due: 0,
    });
    expect(await reminderSummary(now)).toMatchObject({ due: 1, upcoming: 0 });

    const deliveries: string[] = [];
    const deliver = async (appointment: { id: string }) => {
      deliveries.push(appointment.id);
    };
    const [first, second] = await Promise.all([
      processDueReminders({ now, deliver }),
      processDueReminders({ now, deliver }),
    ]);
    expect(first.claimed + second.claimed).toBe(1);
    expect(deliveries).toEqual([booked.appointment.id]);
    expect(await reminderSummary(now)).toMatchObject({ sent: 1, due: 0 });
    expect((await processDueReminders({ now, deliver })).claimed).toBe(0);
  });

  it("records failures and retries after the lease clears", async () => {
    const booked = await bookAppointment({
      sessionId: "reminder-session-0000000002",
      startsAt: "2027-02-01T10:00:00.000Z",
    });
    if (!booked.ok) throw new Error("expected booking");
    const now = new Date("2027-01-31T12:00:00.000Z");

    const failed = await processDueReminders({
      now,
      deliver: async () => {
        throw new Error("channel down");
      },
    });
    expect(failed).toMatchObject({ claimed: 1, sent: 0, failed: 1 });
    expect(await reminderSummary(now)).toMatchObject({ failed: 1 });
    expect(failed.results[0]).toMatchObject({ status: "failed", error: "channel down" });

    const retried = await processDueReminders({
      now,
      deliver: async () => {},
    });
    expect(retried).toMatchObject({ claimed: 1, sent: 1, failed: 0 });
    expect(await reminderSummary(now)).toMatchObject({ sent: 1, failed: 0 });
  });

  it("signs and deduplicates outbound reminder webhook delivery", async () => {
    config.reminderWebhookUrl = "https://hooks.example.com/reminders";
    config.reminderWebhookSecret = "reminder-secret-1234567890";
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const booked = await bookAppointment({
      sessionId: "reminder-session-0000000003",
      startsAt: "2027-03-01T10:00:00.000Z",
    });
    if (!booked.ok) throw new Error("expected booking");
    const now = new Date("2027-02-28T12:00:00.000Z");
    const result = await processDueReminders({ now });
    expect(result).toMatchObject({ claimed: 1, sent: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://hooks.example.com/reminders");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-voxen-idempotency-key"]).toBe(`reminder:${booked.appointment.id}`);
    expect(headers["x-voxen-signature"]).toMatch(/^sha256=[a-f0-9]{64}$/);

    await processDueReminders({ now });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("exposes reminder queue processing through the admin route", async () => {
    const booked = await bookAppointment({
      sessionId: "reminder-session-0000000004",
      startsAt: new Date(Date.now() + 60_000).toISOString(),
    });
    if (!booked.ok) throw new Error("expected booking");
    config.reminderLeadMs = 24 * 60 * 60 * 1_000;

    const headers = { "x-admin-key": config.adminApiKey };
    const summary = await getReminders(
      new NextRequest("http://localhost/api/admin/reminders", { headers }),
    );
    expect(summary.status).toBe(200);
    expect(await summary.json()).toMatchObject({ summary: { due: 1 } });

    const processed = await postReminders(
      new NextRequest("http://localhost/api/admin/reminders", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ limit: 5 }),
      }),
    );
    expect(processed.status).toBe(200);
    expect(await processed.json()).toMatchObject({
      claimed: 1,
      sent: 1,
      summary: { sent: 1, due: 0 },
    });
  });
});

describe("queryable handoff records", () => {
  it("records handoffs, lists them, and resolves them through the admin API", async () => {
    const session = "handoff-session-0000000001";
    await updateWorkflow(session, {
      stage: "handed_off",
      handoffReason: "billing question",
      source: "realtime",
    });
    await updateWorkflow(session, {
      stage: "handed_off",
      handoffReason: "billing question",
      source: "realtime",
    });
    const open = await listHandoffs({ status: "open" });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      reason: "billing question",
      source: "realtime",
      status: "open",
    });
    expect(open[0].sessionHash).not.toBe(session);

    const headers = { "x-admin-key": config.adminApiKey };
    const listResponse = await getHandoffs(
      new NextRequest("http://localhost/api/admin/handoffs?status=open", { headers }),
    );
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as {
      handoffs: Array<{ id: string }>;
    };
    expect(listed.handoffs).toHaveLength(1);

    const patched = await patchHandoff(
      new NextRequest("http://localhost/api/admin/handoffs", {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ id: listed.handoffs[0].id, status: "resolved" }),
      }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      handoff: { status: "resolved" },
    });
    expect((await resolveHandoff(listed.handoffs[0].id))?.status).toBe("resolved");
    expect(await listHandoffs({ status: "open" })).toHaveLength(0);
  });
});
