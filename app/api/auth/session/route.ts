import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

import { readJson } from "@/lib/body";
import { config } from "@/lib/config";
import { AppError } from "@/lib/errors";
import {
  guardRequest,
  rateLimitHeaders,
  type GuardResult,
} from "@/lib/guard";
import { jsonOk, toErrorResponse } from "@/lib/http";
import {
  BROWSER_SESSION_COOKIE,
  createBrowserSession,
  identityFromRequest,
} from "@/lib/identity";
import { logEvent } from "@/lib/logger";

interface LoginBody {
  api_key?: unknown;
}

export const dynamic = "force-dynamic";

function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: config.isProduction,
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

/** Reports whether the caller already has a valid browser or API identity. */
export async function GET(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const identity = await identityFromRequest(request);
    return jsonOk(
      {
        authenticated: Boolean(identity),
        browser_session: Boolean(request.cookies.get(BROWSER_SESSION_COOKIE)?.value),
        account: identity
          ? { id: identity.accountId, plan: identity.plan, role: identity.role }
          : null,
      },
      requestId,
      200,
    );
  } catch (err) {
    // An invalid/expired cookie is simply unauthenticated on this probe.
    if (err instanceof AppError && err.status === 401) {
      return jsonOk({ authenticated: false, browser_session: false, account: null }, requestId, 200);
    }
    return toErrorResponse(err, requestId);
  }
}

/**
 * Exchanges an account API key plus the preview access gate for an HttpOnly,
 * SameSite, signed browser session cookie. The API key is used once and never
 * persisted client-side; the cookie is looked up against live account state on
 * every request so disabling an account revokes access immediately.
 */
export async function POST(request: NextRequest) {
  const requestId = randomUUID();
  let limits: GuardResult | undefined;
  try {
    limits = await guardRequest(request, "auth-session", { skipIdentity: true });
    const body =
      (await readJson<LoginBody>(request, config.maxChatRequestBytes)) ?? {};
    const apiKey =
      typeof body.api_key === "string"
        ? body.api_key.trim()
        : (request.headers.get("x-api-key") ?? "").trim();
    if (!apiKey) {
      throw new AppError("AUTH_REQUIRED", "An API key is required.", 401);
    }
    const session = await createBrowserSession(apiKey);
    logEvent("auth.browser_session_created", {
      requestId,
      accountId: session.account.id,
    });
    const response = NextResponse.json(
      {
        status: "ok",
        request_id: requestId,
        account: session.account,
        expires_at: session.expiresAt,
      },
      { status: 201, headers: rateLimitHeaders(limits) },
    );
    response.cookies.set(
      BROWSER_SESSION_COOKIE,
      session.token,
      cookieOptions(session.maxAgeSeconds),
    );
    return response;
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}

/** Revokes the browser session cookie in this browser. */
export async function DELETE(request: NextRequest) {
  const requestId = randomUUID();
  try {
    const limits = await guardRequest(request, "auth-session", {
      skipIdentity: true,
    });
    const response = jsonOk({ status: "ok" }, requestId, 200, rateLimitHeaders(limits));
    response.cookies.set(BROWSER_SESSION_COOKIE, "", {
      ...cookieOptions(0),
      maxAge: 0,
    });
    return response;
  } catch (err) {
    return toErrorResponse(err, requestId);
  }
}
