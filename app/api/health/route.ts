import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { config, isAiConfigured, ttsProviderChain } from "@/lib/config";
import { sessionStats } from "@/lib/conversation";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { budgetSnapshot } from "@/lib/ratelimit";
import { activeSearchProvider } from "@/lib/tools";
import { workflowStats } from "@/lib/workflow-store";

export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  const accessRequired = config.accessCode.length > 0;

  try {
    const wantsDetail = request.nextUrl.searchParams.get("detail") === "1";
    const wantsVerify = request.nextUrl.searchParams.get("verify") === "1";
    const guarded = wantsDetail || wantsVerify;
    // `?verify=1` tests the shared access code from the login gate, which may
    // run before an identity cookie exists in identity mode.
    const limits = guarded
      ? await guardRequest(
          request,
          "health",
          wantsVerify && !wantsDetail ? { skipIdentity: true } : undefined,
        )
      : undefined;

    const payload: Record<string, unknown> = {
      status: "ok",
      name: config.appName,
      version: config.appVersion,
      uptime_seconds: Math.round(process.uptime()),
      access_required: accessRequired,
      identity_required: config.identityRequired,
      // Small client-side feature hint; the token route still independently
      // checks the flag before exposing any Realtime capability.
      realtime_enabled: config.realtimeEnabled && isAiConfigured(),
    };

    // Configuration, budget and session counts are intentionally private.
    if (wantsDetail) {
      const stats = await sessionStats();
      payload.checks = {
        ai: isAiConfigured() ? "configured" : "missing",
        search: activeSearchProvider(),
        tts: ttsProviderChain(),
      };
      payload.budget = await budgetSnapshot();
      // Aggregate session/booking counts are operator-only. Callers with a
      // session or account identity must be admins; access-code-only callers
      // never receive global counts.
      if (limits?.identity?.role === "admin") {
        payload.sessions = stats.sessions;
        if (config.workflowEnabled) payload.workflow = await workflowStats();
      }
    }

    return jsonOk(
      payload,
      requestId,
      200,
      limits ? rateLimitHeaders(limits) : undefined,
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
