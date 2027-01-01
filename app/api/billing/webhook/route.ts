import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { config } from "@/lib/config";
import { AppError } from "@/lib/errors";
import { clientAddress } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { errorMessage, logWarning } from "@/lib/logger";
import {
  parseStripeEvent,
  processStripeEvent,
  verifyStripeSignature,
} from "@/lib/payments";
import { rateLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

const MAX_WEBHOOK_BYTES = 1_000_000;

/**
 * Stripe webhook receiver. Authenticity comes from the signed raw body, not
 * the preview access gate or caller identity, so it bypasses guardRequest's
 * access-code check while still applying an IP rate limit and body cap.
 */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limit = await rateLimit(
      `stripe-webhook:${clientAddress(request)}`,
    );
    if (!limit.allowed) {
      throw new AppError(
        "RATE_LIMITED",
        `Too many requests. Try again in ${limit.retryAfterSeconds}s.`,
        429,
      );
    }
    if (!config.stripeWebhookSecret) {
      throw new AppError(
        "PAYMENT_NOT_CONFIGURED",
        "Stripe webhooks are not configured on this deployment.",
        503,
      );
    }
    const raw = await request.text();
    if (raw.length > MAX_WEBHOOK_BYTES) {
      throw new AppError("PAYLOAD_TOO_LARGE", "Webhook payload is too large.", 413);
    }
    const signature = request.headers.get("stripe-signature") ?? "";
    if (!verifyStripeSignature(raw, signature, config.stripeWebhookSecret)) {
      logWarning("billing.webhook_invalid_signature", { requestId });
      throw new AppError(
        "PAYMENT_SIGNATURE_INVALID",
        "Invalid Stripe webhook signature.",
        400,
      );
    }
    const event = parseStripeEvent(raw);
    const result = await processStripeEvent(event);
    return jsonOk({ status: "ok", received: true, ...result }, requestId, 200);
  } catch (err) {
    if (!(err instanceof AppError)) {
      logWarning("billing.webhook_failed", {
        requestId,
        message: errorMessage(err),
      });
    }
    return toErrorResponse(err, requestId);
  }
}
