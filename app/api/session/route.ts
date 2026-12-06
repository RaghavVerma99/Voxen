import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";

/**
 * Mints a server-owned session id. Clients may still provide their own id
 * (subject to validation), but this endpoint gives a safe default.
 */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "session");
    return jsonOk(
      { session_id: randomUUID() },
      requestId,
      201,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
