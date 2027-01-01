import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  DELETE as deleteSession,
  GET as getSession,
  POST as postSession,
} from "@/app/api/auth/session/route";
import { config } from "@/lib/config";
import { createAccount, listAccounts, updateAccount } from "@/lib/identity";
import {
  createMemoryStateBackend,
  useStateBackendForTests,
} from "@/lib/state";

describe("browser session route", () => {
  const original = {
    accessCode: config.accessCode,
    identityRequired: config.identityRequired,
    identitySecret: config.identitySecret,
    rateLimitRequests: config.rateLimitRequests,
  };

  beforeEach(() => {
    useStateBackendForTests(createMemoryStateBackend());
    config.accessCode = "";
    config.identityRequired = true;
    config.identitySecret = "test-identity-secret-1234";
    config.rateLimitRequests = 1_000;
  });

  afterEach(() => {
    Object.assign(config, original);
  });

  it("logs in with an API key, sets an HttpOnly cookie, probes, and logs out", async () => {
    const { account, apiKey } = await createAccount({ name: "Route User", plan: "pro" });

    const login = await postSession(
      new NextRequest("http://localhost/api/auth/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey }),
      }),
    );
    expect(login.status).toBe(201);
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("voxen_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=lax");
    const body = (await login.json()) as { account: { id: string }; expires_at: string };
    expect(body.account.id).toBe(account.id);
    expect(body.expires_at).toBeTruthy();
    const cookieValue = setCookie.split(";")[0];

    const probe = await getSession(
      new NextRequest("http://localhost/api/auth/session", {
        headers: { cookie: cookieValue },
      }),
    );
    expect(probe.status).toBe(200);
    expect(await probe.json()).toMatchObject({
      authenticated: true,
      browser_session: true,
      account: { id: account.id, plan: "pro" },
    });

    const created = (await listAccounts())[0];
    await updateAccount(created.id, { status: "disabled" });
    const revoked = await getSession(
      new NextRequest("http://localhost/api/auth/session", {
        headers: { cookie: cookieValue },
      }),
    );
    expect(await revoked.json()).toMatchObject({ authenticated: false });

    const logout = await deleteSession(
      new NextRequest("http://localhost/api/auth/session", {
        method: "DELETE",
        headers: { cookie: cookieValue },
      }),
    );
    expect(logout.status).toBe(200);
    expect(logout.headers.get("set-cookie")).toContain("voxen_session=;");
  });

  it("requires the access code when configured and rejects bad API keys", async () => {
    config.accessCode = "preview-access-code-1234";
    const { apiKey } = await createAccount({ name: "Gated", plan: "free" });

    const missingCode = await postSession(
      new NextRequest("http://localhost/api/auth/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey }),
      }),
    );
    expect(missingCode.status).toBe(401);

    const badKey = await postSession(
      new NextRequest("http://localhost/api/auth/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-access-code": config.accessCode,
        },
        body: JSON.stringify({ api_key: "vk_invalid_key_123456789012345678901234567890" }),
      }),
    );
    expect(badKey.status).toBe(401);
    expect(badKey.headers.get("set-cookie")).toBeNull();
  });
});
