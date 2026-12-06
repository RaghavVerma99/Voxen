import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";

import { POST as postSession } from "@/app/api/session/route";
import { config } from "@/lib/config";

beforeEach(() => {
  config.accessCode = "";
  config.rateLimitRequests = 1_000;
});

describe("POST /api/session", () => {
  it("mints a session id", async () => {
    const response = await postSession(new NextRequest("http://localhost/api/session", { method: "POST" }));
    const body = (await response.json()) as { session_id?: string };
    expect(response.status).toBe(201);
    expect(body.session_id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("requires access code when configured", async () => {
    config.accessCode = "a-long-enough-access-code";
    const denied = await postSession(new NextRequest("http://localhost/api/session", { method: "POST" }));
    expect(denied.status).toBe(401);

    const allowed = await postSession(
      new NextRequest("http://localhost/api/session", {
        method: "POST",
        headers: { "x-access-code": config.accessCode },
      }),
    );
    expect(allowed.status).toBe(201);
  });
});
