import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { configErrors, isAiConfigured, isProductionAccessMisconfigured } from "@/lib/config";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { requireAdmin } from "@/lib/identity";
import { stateBackend } from "@/lib/state";
import {
  listAppointments,
  listHandoffs,
  reminderSummary,
} from "@/lib/workflow-store";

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
    const handoffs = await listHandoffs({ status: "open", limit: 10 });
    const reminders = await reminderSummary();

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
        reminders,
      },
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
