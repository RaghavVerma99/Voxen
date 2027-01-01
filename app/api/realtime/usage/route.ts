import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { readJson } from "@/lib/body";
import { config } from "@/lib/config";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import {
  recordRealtimeUsage,
  releaseRealtimeSession,
  type RealtimeUsage,
} from "@/lib/realtime-budget";
import { stateBackend } from "@/lib/state";
import { resolveSessionId } from "@/lib/validate";

interface UsageBody {
  session_id?: unknown;
  audio_seconds?: unknown;
  output_tokens?: unknown;
}

export const dynamic = "force-dynamic";

/** Records final Realtime usage so audio-minute and token caps are enforced. */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();

  try {
    const limits = await guardRequest(request, "realtime-usage");
    const body =
      (await readJson<UsageBody>(request, config.maxChatRequestBytes)) ?? {};
    const sessionId = resolveSessionId(body?.session_id);
    const hadReservation = await stateBackend().read((document) =>
      Boolean(
        document.realtime[sessionId] &&
          document.realtime[sessionId].sessions > 0,
      ),
    );
    let usage: RealtimeUsage;
    try {
      usage = await recordRealtimeUsage(
        sessionId,
        {
          audioSeconds: body.audio_seconds,
          outputTokens: body.output_tokens,
        },
        limits.identity,
      );
    } finally {
      // The browser reports usage once when the session ends. That ends the
      // reservation too, otherwise three successful sessions exhaust the cap.
      if (hadReservation) await releaseRealtimeSession(sessionId);
    }

    return jsonOk(
      {
        session_id: sessionId,
        usage,
        limits: {
          audio_seconds: config.realtimeMaxAudioSeconds,
          output_tokens: config.realtimeMaxOutputTokens,
        },
      },
      requestId,
      200,
      rateLimitHeaders(limits),
    );
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
