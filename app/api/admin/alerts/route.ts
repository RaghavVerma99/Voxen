import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { requireAdmin } from "@/lib/identity";
import {
  evaluateAlerts,
  evaluateAndDispatchAlerts,
} from "@/lib/observability";

export const dynamic = "force-dynamic";

/** Current alert evaluation (error rate, p95 latency, state backend health). */
export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-alerts");
    await requireAdmin(request);
    return jsonOk(
      await evaluateAlerts(),
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}

/** Evaluates and dispatches alerts immediately, bypassing the cooldown. */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-alerts");
    await requireAdmin(request);
    return jsonOk(
      await evaluateAndDispatchAlerts({ force: true }),
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
