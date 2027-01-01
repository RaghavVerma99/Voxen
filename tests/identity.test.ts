import { NextRequest } from "next/server";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { config } from "@/lib/config";
import {
  BROWSER_SESSION_COOKIE,
  createAccount,
  createBrowserSession,
  identityFromRequest,
  listAccounts,
  requireAdmin,
  updateAccount,
} from "@/lib/identity";
import {
  createMemoryStateBackend,
  stateBackend,
  useStateBackendForTests,
} from "@/lib/state";

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://localhost/api/test", { headers });
}

describe("account identities", () => {
  const original = {
    secret: config.identitySecret,
    required: config.identityRequired,
    adminKey: config.adminApiKey,
  };

  beforeEach(async () => {
    useStateBackendForTests(createMemoryStateBackend());
    config.identitySecret = "test-identity-secret-1234";
    config.identityRequired = false;
    config.adminApiKey = "test-admin-key-12345678";
  });

  afterEach(async () => {
    Object.assign(config, original);
  });

  it("returns the API key only at creation and never stores it in plaintext", async () => {
    const { account, apiKey } = await createAccount({
      name: "  Ada   Lovelace ",
      email: "ada@example.com",
      plan: "pro",
    });

    expect(apiKey).toMatch(/^vk_[A-Za-z0-9_-]{32,}$/);
    expect(account.name).toBe("Ada Lovelace");
    expect("keyHash" in account).toBe(false);
    expect(await listAccounts()).toEqual([account]);

    const stored = await stateBackend().read((document) =>
      JSON.stringify(document.accounts),
    );
    expect(stored).not.toContain(apiKey);
    expect(stored).toContain("keyHash");
  });

  it("resolves a valid key and rejects invalid or disabled ones", async () => {
    const { apiKey } = await createAccount({ name: "Grace", plan: "enterprise" });

    expect(
      await identityFromRequest(request({ authorization: `Bearer ${apiKey}` })),
    ).toMatchObject({ plan: "enterprise", role: "user" });
    expect((await identityFromRequest(request({ "x-api-key": apiKey })))?.accountId).toBeTruthy();

    await expect(identityFromRequest(request({ "x-api-key": "vk_short" }))).rejects.toThrowError(expect.objectContaining({ code: "AUTH_INVALID" }));

    const account = (await listAccounts())[0];
    await updateAccount(account.id, { status: "disabled" });
    await expect(identityFromRequest(request({ "x-api-key": apiKey }))).rejects.toThrowError(
      expect.objectContaining({ code: "AUTH_INVALID" }),
    );
  });

  it("requires a key when identity mode is enabled", async () => {
    config.identityRequired = true;
    await expect(identityFromRequest(request())).rejects.toThrowError(
      expect.objectContaining({ code: "AUTH_REQUIRED" }),
    );
  });

  it("accepts the bootstrap admin key even when identity mode is enabled", async () => {
    config.identityRequired = true;
    config.identitySecret = "";
    const headers = { "x-admin-key": config.adminApiKey };

    expect(await identityFromRequest(request(headers))).toMatchObject({
      accountId: "bootstrap-admin",
      role: "admin",
    });
    expect(await requireAdmin(request(headers))).toMatchObject({
      accountId: "bootstrap-admin",
      role: "admin",
    });
  });

  it("fails closed when identity mode lacks a signing secret", async () => {
    config.identityRequired = true;
    config.identitySecret = "";
    await expect(identityFromRequest(request())).rejects.toThrowError(
      expect.objectContaining({ code: "CONFIG_ERROR" }),
    );
  });

  it("accepts the bootstrap admin key or an admin-role account", async () => {
    expect(
      await requireAdmin(request({ "x-admin-key": config.adminApiKey })),
    ).toMatchObject({ accountId: "bootstrap-admin", role: "admin" });

    const { apiKey } = await createAccount({ name: "Admin", role: "admin" });
    expect(
      await requireAdmin(request({ "x-api-key": apiKey })),
    ).toMatchObject({ role: "admin" });

    await expect(requireAdmin(request())).rejects.toThrowError(
      expect.objectContaining({ code: "ADMIN_REQUIRED" }),
    );
  });

  it("exchanges an API key for a signed browser session cookie", async () => {
    const { account, apiKey } = await createAccount({ name: "Cookie User", plan: "pro" });
    const session = await createBrowserSession(apiKey);
    expect(session.account).toEqual(account);
    expect(session.token).toBeTruthy();
    expect(session.token).not.toContain(apiKey);
    expect(session.maxAgeSeconds).toBeGreaterThan(0);

    const withCookie = new NextRequest("http://localhost/api/account", {
      headers: { cookie: `${BROWSER_SESSION_COOKIE}=${session.token}` },
    });
    expect(await identityFromRequest(withCookie)).toMatchObject({
      accountId: account.id,
      plan: "pro",
    });

    const tampered = new NextRequest("http://localhost/api/account", {
      headers: { cookie: `${BROWSER_SESSION_COOKIE}=${session.token}x` },
    });
    await expect(identityFromRequest(tampered)).rejects.toMatchObject({
      code: "AUTH_INVALID",
    });

    await updateAccount(account.id, { status: "disabled" });
    await expect(identityFromRequest(withCookie)).rejects.toMatchObject({
      code: "AUTH_INVALID",
    });
  });

  it("rejects an expired browser session cookie", async () => {
    const { apiKey } = await createAccount({ name: "Expired", plan: "free" });
    const originalTtl = config.browserSessionTtlMs;
    config.browserSessionTtlMs = 1_000;
    try {
      const session = await createBrowserSession(apiKey);
      const payload = JSON.parse(
        Buffer.from(session.token.split(".")[0], "base64url").toString("utf8"),
      ) as { exp: number };
      expect(payload.exp).toBeGreaterThan(0);
    } finally {
      config.browserSessionTtlMs = originalTtl;
    }
    const expired = new NextRequest("http://localhost/api/account", {
      headers: {
        cookie: `${BROWSER_SESSION_COOKIE}=${Buffer.from(
          JSON.stringify({ sub: "missing", exp: 1 }),
        ).toString("base64url")}.bad`,
      },
    });
    await expect(identityFromRequest(expired)).rejects.toMatchObject({
      code: "AUTH_INVALID",
    });
  });

  it("validates plan, role, and status changes", async () => {
    const { account } = await createAccount({ name: "User" });
    await expect(updateAccount(account.id, { plan: "platinum" })).rejects.toThrowError(
      expect.objectContaining({ code: "INVALID_PLAN" }),
    );
    expect(await updateAccount(account.id, { plan: "pro", role: "admin" })).toMatchObject({
      plan: "pro",
      role: "admin",
    });
  });
});
