import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { config } from "@/lib/config";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { resolveSessionId } from "@/lib/validate";
import { getWorkflow, listAppointments, workflowStats } from "@/lib/workflow-store";

export const dynamic = "force-dynamic";

/** Returns the persisted workflow state for a session, never another user's. */
export async function GET(request: NextRequest) {
  const requestId = randomUUID();

  try {
    const limits = await guardRequest(request, "workflow");
    const sessionId = resolveSessionId(
      request.headers.get("x-session-id") ??
        request.nextUrl.searchParams.get("session_id"),
    );
    const [workflow, appointments] = await Promise.all([
      getWorkflow(sessionId),
      listAppointments(sessionId),
    ]);
    const includeStats = limits.identity?.role === "admin";

    const payload: Record<string, unknown> = {
      session_id: sessionId,
      enabled: config.workflowEnabled,
      business: {
        name: config.businessName,
        timezone: config.businessTimezone,
        services: config.businessServices,
        appointmentMinutes: config.appointmentMinutes,
      },
      workflow,
      appointments,
    };
    if (includeStats) {
      payload.stats = await workflowStats();
    }

    return jsonOk(
      payload,
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
