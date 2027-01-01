import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { readJson } from "@/lib/body";
import { config } from "@/lib/config";
import { AppError } from "@/lib/errors";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { requireAdmin } from "@/lib/identity";
import { listHandoffs, resolveHandoff } from "@/lib/workflow-store";

export const dynamic = "force-dynamic";

interface HandoffPatch {
  id?: unknown;
  status?: unknown;
}

/** Queryable handoff queue. Filter with ?status=open|resolved&limit=50. */
export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-handoffs");
    await requireAdmin(request);
    const statusParam = request.nextUrl.searchParams.get("status");
    if (
      statusParam !== null &&
      statusParam !== "open" &&
      statusParam !== "resolved"
    ) {
      throw new AppError(
        "INVALID_BODY",
        "status must be open or resolved.",
        400,
      );
    }
    const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
    const limit =
      Number.isInteger(limitParam) && limitParam > 0
        ? Math.min(limitParam, 200)
        : 50;
    const handoffs = await listHandoffs({
      ...(statusParam ? { status: statusParam } : {}),
      limit,
    });
    return jsonOk({ handoffs }, requestId, 200, rateLimitHeaders(limits));
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}

/** Marks a handoff record resolved. */
export async function PATCH(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-handoffs");
    await requireAdmin(request);
    const body =
      (await readJson<HandoffPatch>(request, config.maxChatRequestBytes)) ?? {};
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || (body.status !== undefined && body.status !== "resolved")) {
      throw new AppError(
        "INVALID_BODY",
        "A handoff id and status resolved are required.",
        400,
      );
    }
    const handoff = await resolveHandoff(id);
    if (!handoff) {
      throw new AppError("NOT_FOUND", "Handoff record not found.", 404);
    }
    return jsonOk({ handoff }, requestId, 200, rateLimitHeaders(limits));
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
