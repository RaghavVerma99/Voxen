import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { AppError } from "@/lib/errors";
import {
  billingPeriodFor,
  billingReport,
  isBillingPeriod,
} from "@/lib/billing";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { requireAdmin } from "@/lib/identity";
import {
  listInvoices,
  listSubscriptions,
  rateCard,
  reconcileBilling,
} from "@/lib/payments";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "admin-billing");
    await requireAdmin(request);
    const periodParam = request.nextUrl.searchParams.get("period");
    const period = periodParam ?? billingPeriodFor();
    if (!isBillingPeriod(period)) {
      throw new AppError(
        "INVALID_BODY",
        "Billing period must be a UTC month in YYYY-MM format.",
        400,
      );
    }
    const lines = await billingReport(period);
    return jsonOk(
      {
        period,
        rate: rateCard(),
        reconciliation: await reconcileBilling(period),
        invoices: await listInvoices({ period }),
        subscriptions: await listSubscriptions(),
        lines,
        totals: lines.reduce(
          (total, line) => ({
            baseMicros: total.baseMicros + line.baseMicros,
            requestMicros: total.requestMicros + line.requestMicros,
            usageMicros: total.usageMicros + line.usageMicros,
            totalMicros: total.totalMicros + line.totalMicros,
          }),
          {
            baseMicros: 0,
            requestMicros: 0,
            usageMicros: 0,
            totalMicros: 0,
          },
        ),
      },
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
