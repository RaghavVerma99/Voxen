import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { readJson } from "@/lib/body";
import { config } from "@/lib/config";
import { AppError } from "@/lib/errors";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { createCheckoutSession } from "@/lib/payments";

export const dynamic = "force-dynamic";

interface CheckoutBody {
  plan?: unknown;
}

/** Starts a Stripe Checkout subscription session for the calling account. */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "billing-checkout");
    if (!limits.identity) {
      throw new AppError("AUTH_REQUIRED", "An account API key or browser session is required.", 401);
    }
    const body =
      (await readJson<CheckoutBody>(request, config.maxChatRequestBytes)) ?? {};
    const session = await createCheckoutSession(limits.identity, body.plan);
    return jsonOk(session, requestId, 201, rateLimitHeaders(limits));
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
