import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { readJson } from "@/lib/body";
import { config } from "@/lib/config";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { requireAdmin } from "@/lib/identity";
import { processDueReminders } from "@/lib/reminders";
import { reminderSummary } from "@/lib/workflow-store";

export const dynamic = "force-dynamic";

interface ProcessBody {
  limit?: unknown;
}

/** Observable reminder queue state for operators. */
export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-reminders");
    await requireAdmin(request);
    return jsonOk(
      { summary: await reminderSummary() },
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}

/** Processes due reminders; safe to call repeatedly or from cron. */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-reminders");
    await requireAdmin(request);
    const body =
      (await readJson<ProcessBody>(request, config.maxChatRequestBytes)) ?? {};
    const limit =
      typeof body.limit === "number" &&
      Number.isInteger(body.limit) &&
      body.limit > 0
        ? Math.min(body.limit, 100)
        : 20;
    const result = await processDueReminders({ limit });
    return jsonOk(
      { ...result, summary: await reminderSummary() },
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
