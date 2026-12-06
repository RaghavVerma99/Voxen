import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { configErrors, isAiConfigured, isProductionAccessMisconfigured } from "@/lib/config";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { requireAdmin } from "@/lib/identity";
import { stateBackend } from "@/lib/state";
import { listAppointments } from "@/lib/workflow-store";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-operations");
    await requireAdmin(request);

    let stateOk = true;
    try {
      await stateBackend().health();
    } catch {
      stateOk = false;
    }

    const appointments = await listAppointments();
    const recentAppointments = appointments.slice(-10).reverse();
    const handoffs = await stateBackend().read((document) =>
      Object.values(document.workflows)
        .filter((workflow) => workflow.stage === "handed_off")
        .map((workflow) => ({
          sessionHash: workflow.sessionId.slice(0, 8),
          reason: workflow.handoffReason ?? "unspecified",
          updatedAt: workflow.updatedAt,
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 10),
    );

    return jsonOk(
      {
        ready: {
          aiConfigured: isAiConfigured(),
          accessConfigured: !isProductionAccessMisconfigured(),
          configErrors: configErrors(),
          stateOk,
        },
        appointments: recentAppointments,
        handoffs,
      },
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
