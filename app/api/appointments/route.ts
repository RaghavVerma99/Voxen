import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { readJson } from "@/lib/body";
import { config } from "@/lib/config";
import { AppError } from "@/lib/errors";
import { guardRequest, rateLimitHeaders } from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import { resolveSessionId } from "@/lib/validate";
import { cancelAppointment, listAppointments, rescheduleAppointment } from "@/lib/workflow-store";

export const dynamic = "force-dynamic";

interface AppointmentsBody {
  session_id?: unknown;
  action?: unknown;
  confirmation_code?: unknown;
  starts_at?: unknown;
}

export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "appointments");
    const sessionId = resolveSessionId(
      request.headers.get("x-session-id") ??
        request.nextUrl.searchParams.get("session_id"),
    );
    const appointments = await listAppointments(sessionId);
    return jsonOk({ session_id: sessionId, appointments }, requestId, 200, rateLimitHeaders(limits));
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}

export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "appointments");
    const body = (await readJson<AppointmentsBody>(request, config.maxChatRequestBytes)) ?? {};
    const sessionId = resolveSessionId(body.session_id);
    const action = typeof body.action === "string" ? body.action : "";
    const confirmationCode = typeof body.confirmation_code === "string" ? body.confirmation_code : "";

    if (action === "cancel") {
      const cancelled = await cancelAppointment(confirmationCode, sessionId, "sse");
      if (!cancelled) throw new AppError("NOT_FOUND", "Appointment not found for this session.", 404);
      const appointments = await listAppointments(sessionId);
      return jsonOk({ ok: true, appointments }, requestId, 200, rateLimitHeaders(limits));
    }

    if (action === "reschedule") {
      const startsAt = typeof body.starts_at === "string" ? body.starts_at : "";
      const result = await rescheduleAppointment({ sessionId, confirmationCode, startsAt, source: "sse" });
      if (!result.ok) throw new AppError("INVALID_BODY", `Could not reschedule appointment (${result.reason}).`, 400);
      const appointments = await listAppointments(sessionId);
      return jsonOk({ ok: true, appointment: result.appointment, appointments }, requestId, 200, rateLimitHeaders(limits));
    }

    throw new AppError("INVALID_BODY", "action must be cancel or reschedule.", 400);
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
