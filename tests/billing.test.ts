import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  billingReport,
  billingPeriodFor,
  consumeRequestBudget,
  isBillingPeriod,
  PLANS,
  quotaSnapshot,
  RATE_ROUNDING_POLICY,
  RATE_TABLE,
  RATE_VERSION,
  recordRealtimeMetering,
  releaseRequestBudget,
  usageSnapshot,
} from "@/lib/billing";
import { config } from "@/lib/config";
import { createAccount, type IdentityContext } from "@/lib/identity";
import { recordRealtimeUsage } from "@/lib/realtime-budget";
import {
  createMemoryStateBackend,
  stateBackend,
  useStateBackendForTests,
} from "@/lib/state";

function identity(plan: "free" | "pro" | "enterprise" = "free"): IdentityContext {
  return { accountId: `account-${plan}`, plan, role: "user" };
}

describe("per-account quotas and metering", () => {
  const originalBudget = config.dailyRequestBudget;
  const originalSecret = config.identitySecret;

  beforeEach(async () => {
    useStateBackendForTests(createMemoryStateBackend());
    config.dailyRequestBudget = 10_000;
    config.identitySecret = "test-identity-secret-1234";
  });

  afterEach(async () => {
    config.dailyRequestBudget = originalBudget;
    config.identitySecret = originalSecret;
  });

  it("charges the global budget and the account meter together", async () => {
    const account = identity("pro");
    await consumeRequestBudget("chat", account);

    expect(await stateBackend().read((document) => document.budget.used)).toBe(1);
    expect(await usageSnapshot(account)).toMatchObject({
      requests: 1,
      costMicros: PLANS.pro.requestMicros,
    });
    expect(await quotaSnapshot(account)).toMatchObject({ used: 1, limit: 1_000 });
  });

  it("refuses an exhausted account quota before doing paid work", async () => {
    const account = identity("free");
    for (let index = 0; index < PLANS.free.dailyRequests; index += 1) {
      await consumeRequestBudget("chat", account);
    }

    await expect(consumeRequestBudget("chat", account)).rejects.toThrowError(
      expect.objectContaining({ code: "QUOTA_EXHAUSTED", status: 429 }),
    );
    expect(await stateBackend().read((document) => document.budget.used)).toBe(
      PLANS.free.dailyRequests,
    );
  });

  it("refunds both counters when a request fails", async () => {
    const account = identity("pro");
    await consumeRequestBudget("chat", account);
    expect(await releaseRequestBudget("chat", account)).toBe(true);

    expect(await stateBackend().read((document) => document.budget.used)).toBe(0);
    expect((await usageSnapshot(account)).requests).toBe(0);
    expect((await usageSnapshot(account)).costMicros).toBe(0);
  });

  it("does not refund more than was reserved", async () => {
    const account = identity("free");
    expect(await releaseRequestBudget("chat", account)).toBe(false);
    expect(await stateBackend().read((document) => document.budget.used)).toBe(0);
  });

  it("meters Realtime audio and output tokens", async () => {
    const account = identity("enterprise");
    await consumeRequestBudget("realtime-token", account);
    await recordRealtimeMetering(account, { audioSeconds: 10, outputTokens: 100 });

    expect(await usageSnapshot(account)).toMatchObject({
      audioSeconds: 10,
      outputTokens: 100,
      costMicros:
        PLANS.enterprise.requestMicros +
        10 * PLANS.enterprise.audioSecondMicros +
        100 * PLANS.enterprise.outputTokenMicros,
    });
  });

  it("records session usage and the account meter in one write", async () => {
    const account = identity("pro");
    await recordRealtimeUsage("live-session", { audioSeconds: 4, outputTokens: 25 }, account);

    expect(await stateBackend().read((document) => document.realtime["live-session"])).toMatchObject({
      audioSeconds: 4,
      outputTokens: 25,
    });
    expect(await usageSnapshot(account)).toMatchObject({
      audioSeconds: 4,
      outputTokens: 25,
      costMicros: 4 * PLANS.pro.audioSecondMicros + 25 * PLANS.pro.outputTokenMicros,
    });
  });

  it("builds an invoice-style report for provisioned accounts", async () => {
    const { account } = await createAccount({ name: "Ada", plan: "pro" });
    const context: IdentityContext = {
      accountId: account.id,
      plan: account.plan,
      role: account.role,
    };
    await consumeRequestBudget("chat", context);
    await recordRealtimeMetering(context, { audioSeconds: 5, outputTokens: 20 });

    const [line] = await billingReport();
    expect(line).toMatchObject({
      accountId: account.id,
      plan: "pro",
      requests: 1,
      audioSeconds: 5,
      outputTokens: 20,
      baseMicros: PLANS.pro.monthlyBaseMicros,
      requestMicros: PLANS.pro.requestMicros,
      usageMicros:
        5 * PLANS.pro.audioSecondMicros + 20 * PLANS.pro.outputTokenMicros,
    });
    expect(line.totalMicros).toBe(
      line.baseMicros + line.requestMicros + line.usageMicros,
    );
  });

  it("aggregates billing by month and applies base once per period", async () => {
    const { account } = await createAccount({ name: "Ada", plan: "pro" });
    const context: IdentityContext = {
      accountId: account.id,
      plan: account.plan,
      role: account.role,
    };
    // Two requests in the same UTC month.
    await consumeRequestBudget("chat", context);
    await consumeRequestBudget("chat", context);

    const [line] = await billingReport();
    expect(line).toMatchObject({
      accountId: account.id,
      period: new Date().toISOString().slice(0, 7),
      requests: 2,
      baseMicros: PLANS.pro.monthlyBaseMicros,
      requestMicros: 2 * PLANS.pro.requestMicros,
    });
    // Base is charged once, not per row/request.
    expect(line.totalMicros).toBe(
      PLANS.pro.monthlyBaseMicros + 2 * PLANS.pro.requestMicros,
    );
    expect(line.rateVersion).toBe(RATE_VERSION);
  });

  it("rejects malformed billing periods and isolates rows by UTC month", async () => {
    expect(isBillingPeriod("2027-01")).toBe(true);
    expect(isBillingPeriod("2027-13")).toBe(false);
    expect(isBillingPeriod("2027-00")).toBe(false);
    expect(isBillingPeriod("2027-1")).toBe(false);
    expect(billingPeriodFor(new Date("2027-03-31T23:59:59.000Z"))).toBe("2027-03");
    await expect(billingReport("2027-13")).rejects.toMatchObject({
      code: "INVALID_BODY",
      status: 400,
    });

    const { account } = await createAccount({ name: "Period User", plan: "pro" });
    await stateBackend().write((document) => {
      document.usage[`${account.id}:2027-01-15`] = {
        accountId: account.id,
        date: "2027-01-15",
        requests: 1,
        audioSeconds: 1,
        outputTokens: 10,
        costMicros: 0,
        updatedAt: "2027-01-15T12:00:00.000Z",
      };
      document.usage[`${account.id}:2027-02-01`] = {
        accountId: account.id,
        date: "2027-02-01",
        requests: 9,
        audioSeconds: 90,
        outputTokens: 900,
        costMicros: 0,
        updatedAt: "2027-02-01T12:00:00.000Z",
      };
    });

    const january = (await billingReport("2027-01")).find(
      (line) => line.accountId === account.id,
    );
    const february = (await billingReport("2027-02")).find(
      (line) => line.accountId === account.id,
    );
    expect(january).toMatchObject({
      period: "2027-01",
      requests: 1,
      audioSeconds: 1,
      outputTokens: 10,
      baseMicros: PLANS.pro.monthlyBaseMicros,
    });
    expect(february).toMatchObject({
      period: "2027-02",
      requests: 9,
      audioSeconds: 90,
      outputTokens: 900,
      baseMicros: PLANS.pro.monthlyBaseMicros,
    });
  });

  it("rounds the combined realtime usage component once per invoice line", async () => {
    const { account } = await createAccount({ name: "Round User", plan: "pro" });
    // Fractional units that would round differently if rounded per row.
    await stateBackend().write((document) => {
      document.usage[`${account.id}:2027-01-01`] = {
        accountId: account.id,
        date: "2027-01-01",
        requests: 0,
        audioSeconds: 0.001,
        outputTokens: 0.001,
        costMicros: 0,
        updatedAt: "2027-01-01T00:00:00.000Z",
      };
      document.usage[`${account.id}:2027-01-02`] = {
        accountId: account.id,
        date: "2027-01-02",
        requests: 0,
        audioSeconds: 0.001,
        outputTokens: 0.001,
        costMicros: 0,
        updatedAt: "2027-01-02T00:00:00.000Z",
      };
    });
    const line = (await billingReport("2027-01")).find(
      (item) => item.accountId === account.id,
    )!;
    const combined = Math.round(
      0.002 * PLANS.pro.audioSecondMicros +
        0.002 * PLANS.pro.outputTokenMicros,
    );
    expect(line.usageMicros).toBe(combined);
    expect(line.audioSeconds).toBeCloseTo(0.002);
    expect(RATE_TABLE.version).toBe(RATE_VERSION);
    expect(RATE_ROUNDING_POLICY).toContain("once per invoice line");
    expect(RATE_TABLE.sources.every((source) => source.url.startsWith("https://"))).toBe(true);
  });
});
