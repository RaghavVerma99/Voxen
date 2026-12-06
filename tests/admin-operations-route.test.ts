import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { GET as getOperations } from "@/app/api/admin/operations/route";
import { config } from "@/lib/config";
import { resetStateBackend } from "@/lib/state";
import { updateWorkflow } from "@/lib/workflow-store";

let directory = "";

beforeEach(async () => {
  resetStateBackend();
  directory = await mkdtemp(join(tmpdir(), "voxen-admin-ops-"));
  config.workflowStorePath = join(directory, "workflow.json");
  config.stateStorePath = join(directory, "state.json");
  config.stateBackend = "file";
  config.adminApiKey = "a-very-long-admin-key-123456";
  config.accessCode = "";
  config.rateLimitRequests = 1_000;
});

afterAll(async () => {
  resetStateBackend();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe("GET /api/admin/operations", () => {
  it("requires admin key and returns operations payload", async () => {
    const denied = await getOperations(new NextRequest("http://localhost/api/admin/operations"));
    expect(denied.status).toBe(403);

    await updateWorkflow("admin-ops-session-0000000000", { stage: "handed_off", handoffReason: "needs human" });
    const res = await getOperations(new NextRequest("http://localhost/api/admin/operations", {
      headers: { "x-admin-key": config.adminApiKey },
    }));
    const body = (await res.json()) as { handoffs?: Array<{ reason: string }>; ready?: { stateOk: boolean } };
    expect(res.status).toBe(200);
    expect(body.ready?.stateOk).toBe(true);
    expect(body.handoffs?.[0]?.reason).toBe("needs human");
  });
});
