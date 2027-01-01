import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as postCheckout } from "@/app/api/billing/checkout/route";
import { POST as postWebhook } from "@/app/api/billing/webhook/route";
import { config } from "@/lib/config";
import { createAccount, type IdentityContext } from "@/lib/identity";
import {
  createCheckoutSession,
  listInvoices,
  listSubscriptions,
  parseStripeEvent,
  processStripeEvent,
  reconcileBilling,
  verifyStripeSignature,
  type StripeEvent,
} from "@/lib/payments";
import {
  createMemoryStateBackend,
  useStateBackendForTests,
} from "@/lib/state";

const stripeConfigKeys = [
  "stripeSecretKey",
  "stripeWebhookSecret",
  "stripePricePro",
  "stripePriceEnterprise",
] as const;

function sign(raw: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

async function accountIdentity(plan: "free" | "pro" | "enterprise" = "free"): Promise<{
  accountId: string;
  apiKey: string;
  identity: IdentityContext;
}> {
  const { account, apiKey } = await createAccount({ name: "Billing User", plan });
  return {
    accountId: account.id,
    apiKey,
    identity: { accountId: account.id, plan: account.plan, role: account.role },
  };
}

describe("Stripe payments", () => {
  const original = Object.fromEntries(
    stripeConfigKeys.map((key) => [key, config[key]]),
  ) as Record<(typeof stripeConfigKeys)[number], string>;
  const originalAccess = config.accessCode;
  const originalIdentityRequired = config.identityRequired;
  const originalIdentitySecret = config.identitySecret;
  const originalRate = config.rateLimitRequests;

  beforeEach(() => {
    useStateBackendForTests(createMemoryStateBackend());
    config.stripeSecretKey = "sk_test_123";
    config.stripeWebhookSecret = "whsec_test_1234567890";
    config.stripePricePro = "price_pro_123";
    config.stripePriceEnterprise = "price_ent_123";
    config.accessCode = "";
    config.identityRequired = false;
    config.identitySecret = "test-identity-secret-1234";
    config.rateLimitRequests = 1_000;
  });

  afterEach(() => {
    Object.assign(config, original);
    config.accessCode = originalAccess;
    config.identityRequired = originalIdentityRequired;
    config.identitySecret = originalIdentitySecret;
    config.rateLimitRequests = originalRate;
    vi.unstubAllGlobals();
  });

  it("verifies Stripe signatures with tolerance and supports rotation", () => {
    const raw = '{"id":"evt_signature"}';
    const secret = "whsec_test_1234567890";
    const now = 1_800_000_000;
    const header = sign(raw, secret, now);
    expect(verifyStripeSignature(raw, header, secret, { nowSeconds: now })).toBe(true);
    expect(verifyStripeSignature(`${raw} `, header, secret, { nowSeconds: now })).toBe(false);
    expect(verifyStripeSignature(raw, header, "wrong", { nowSeconds: now })).toBe(false);
    expect(
      verifyStripeSignature(raw, header, secret, { nowSeconds: now + 301 }),
    ).toBe(false);

    const rotated = `${header},v1=${createHmac("sha256", secret)
      .update(`${now}.${raw}`)
      .digest("hex")}`;
    expect(verifyStripeSignature(raw, rotated, secret, { nowSeconds: now })).toBe(true);
    expect(() => parseStripeEvent("{bad")).toThrowError(
      expect.objectContaining({ code: "INVALID_BODY" }),
    );
  });

  it("creates a subscription checkout session for an authenticated account", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "cs_test_1", url: "https://checkout.stripe.test/1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { apiKey, identity } = await accountIdentity("free");

    const response = await postCheckout(
      new NextRequest("http://localhost/api/billing/checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
        },
        body: JSON.stringify({ plan: "pro" }),
      }),
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      id: "cs_test_1",
      url: "https://checkout.stripe.test/1",
      plan: "pro",
      priceId: "price_pro_123",
      mode: "subscription",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer sk_test_123",
    );
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBeTruthy();
    const form = new URLSearchParams(String(init.body));
    expect(form.get("mode")).toBe("subscription");
    expect(form.get("client_reference_id")).toBe(identity.accountId);
    expect(form.get("line_items[0][price]")).toBe("price_pro_123");
    expect(form.get("metadata[account_id]")).toBe(identity.accountId);
    expect(form.get("metadata[plan]")).toBe("pro");
    expect(form.get("subscription_data[metadata][plan]")).toBe("pro");

    await expect(createCheckoutSession(identity, "free")).rejects.toMatchObject({
      code: "INVALID_PLAN",
    });
  });

  it("returns auth, validation, and configuration errors from checkout", async () => {
    const anonymous = await postCheckout(
      new NextRequest("http://localhost/api/billing/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ plan: "pro" }),
      }),
    );
    expect(anonymous.status).toBe(401);

    const saved = Object.fromEntries(
      stripeConfigKeys.map((key) => [key, config[key]]),
    ) as Record<(typeof stripeConfigKeys)[number], string>;
    for (const key of stripeConfigKeys) config[key] = "";
    const { apiKey } = await accountIdentity("pro");
    const unconfigured = await postCheckout(
      new NextRequest("http://localhost/api/billing/checkout", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
        },
        body: JSON.stringify({ plan: "pro" }),
      }),
    );
    Object.assign(config, saved);
    expect(unconfigured.status).toBe(503);
    expect((await unconfigured.json()).detail.error_code).toBe(
      "PAYMENT_NOT_CONFIGURED",
    );
  });

  it("processes checkout, subscription, and invoice events idempotently", async () => {
    const { accountId } = await accountIdentity("free");
    const checkoutEvent: StripeEvent = {
      id: "evt_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          client_reference_id: accountId,
          subscription: "sub_123",
          metadata: { account_id: accountId, plan: "pro" },
        },
      },
    };
    const first = await processStripeEvent(checkoutEvent);
    expect(first).toMatchObject({ outcome: "checkout_completed", duplicate: false });
    const duplicate = await processStripeEvent(checkoutEvent);
    expect(duplicate).toMatchObject({ outcome: "duplicate", duplicate: true });
    expect(await listSubscriptions()).toEqual([
      expect.objectContaining({
        providerSubscriptionId: "sub_123",
        accountId,
        plan: "pro",
        status: "active",
      }),
    ]);

    const updated = await processStripeEvent({
      id: "evt_sub_updated",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_123",
          status: "active",
          metadata: { account_id: accountId, plan: "enterprise" },
        },
      },
    });
    expect(updated.outcome).toBe("subscription_active");
    expect((await listSubscriptions())[0]).toMatchObject({ plan: "enterprise" });

    const finalized = await processStripeEvent({
      id: "evt_invoice_finalized",
      type: "invoice.finalized",
      created: Math.floor(Date.parse("2027-01-15T00:00:00.000Z") / 1_000),
      data: {
        object: {
          id: "in_123",
          subscription: "sub_123",
          status: "open",
          amount_due: 990,
          currency: "usd",
          period_start: Math.floor(Date.parse("2027-01-01T00:00:00.000Z") / 1_000),
          metadata: { account_id: accountId },
        },
      },
    });
    expect(finalized.outcome).toBe("invoice_open");
    const [invoice] = await listInvoices({ period: "2027-01" });
    expect(invoice).toMatchObject({
      providerInvoiceId: "in_123",
      accountId,
      period: "2027-01",
      status: "open",
      amountMicros: 9_900_000,
      currency: "usd",
    });

    await processStripeEvent({
      id: "evt_invoice_paid",
      type: "invoice.paid",
      created: Math.floor(Date.parse("2027-01-16T00:00:00.000Z") / 1_000),
      data: { object: { id: "in_123", subscription: "sub_123", amount_paid: 990, currency: "usd" } },
    });
    const [paid] = await listInvoices({ period: "2027-01" });
    expect(paid).toMatchObject({ status: "paid", amountMicros: 9_900_000 });
    expect(paid.paidAt).toBeTruthy();
    expect(paid.createdAt).toBe(invoice.createdAt);

    const failedInvoice = await processStripeEvent({
      id: "evt_invoice_failed",
      type: "invoice.payment_failed",
      data: {
        object: {
          id: "in_failed",
          subscription: "sub_123",
          amount_due: 500,
          currency: "usd",
          period_start: Math.floor(Date.parse("2027-01-01T00:00:00.000Z") / 1_000),
        },
      },
    });
    expect(failedInvoice.outcome).toBe("invoice_failed");
    const voided = await processStripeEvent({
      id: "evt_invoice_voided",
      type: "invoice.voided",
      data: { object: { id: "in_failed", subscription: "sub_123" } },
    });
    expect(voided.outcome).toBe("invoice_void");
    expect((await listInvoices()).find((item) => item.providerInvoiceId === "in_failed")?.status).toBe("void");

    const deleted = await processStripeEvent({
      id: "evt_sub_deleted",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_123", status: "canceled" } },
    });
    expect(deleted.outcome).toBe("subscription_canceled");
    expect((await listSubscriptions())[0]).toMatchObject({ status: "canceled" });
  });

  it("reconciles internal period totals against finalized provider invoices", async () => {
    const { accountId } = await accountIdentity("free");
    // Put the account on Pro via a subscription event, then finalize an invoice
    // equal to the Pro monthly base for 2027-01.
    await processStripeEvent({
      id: "evt_sub",
      type: "checkout.session.completed",
      data: {
        object: {
          subscription: "sub_rec",
          metadata: { account_id: accountId, plan: "pro" },
        },
      },
    });
    await processStripeEvent({
      id: "evt_inv",
      type: "invoice.paid",
      created: Math.floor(Date.parse("2027-01-20T00:00:00.000Z") / 1_000),
      data: {
        object: {
          id: "in_rec",
          subscription: "sub_rec",
          amount_paid: 290,
          currency: "usd",
          period_start: Math.floor(Date.parse("2027-01-01T00:00:00.000Z") / 1_000),
        },
      },
    });
    const reconciled = await reconcileBilling("2027-01");
    expect(reconciled.reconciled).toBe(true);
    const row = reconciled.rows.find((item) => item.accountId === accountId);
    expect(row).toMatchObject({
      expectedMicros: 2_900_000,
      invoicedMicros: 2_900_000,
      differenceMicros: 0,
      reconciled: true,
    });

    // A second, smaller invoice makes the account over-invoiced (discrepancy).
    await processStripeEvent({
      id: "evt_inv_extra",
      type: "invoice.finalized",
      created: Math.floor(Date.parse("2027-01-21T00:00:00.000Z") / 1_000),
      data: {
        object: {
          id: "in_extra",
          subscription: "sub_rec",
          amount_due: 100,
          currency: "usd",
          period_start: Math.floor(Date.parse("2027-01-01T00:00:00.000Z") / 1_000),
        },
      },
    });
    const mismatch = await reconcileBilling("2027-01");
    expect(mismatch.reconciled).toBe(false);
    expect(mismatch.rows.find((item) => item.accountId === accountId)).toMatchObject({
      differenceMicros: -1_000_000,
      reconciled: false,
    });
  });

  it("verifies signatures and applies events through the webhook route", async () => {
    const { accountId } = await accountIdentity("free");
    const payload = JSON.stringify({
      id: "evt_route_1",
      type: "checkout.session.completed",
      data: {
        object: {
          subscription: "sub_route",
          metadata: { account_id: accountId, plan: "enterprise" },
        },
      },
    });

    const invalid = await postWebhook(
      new NextRequest("http://localhost/api/billing/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": sign(payload, "wrong-secret"),
        },
        body: payload,
      }),
    );
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).detail.error_code).toBe(
      "PAYMENT_SIGNATURE_INVALID",
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await postWebhook(
        new NextRequest("http://localhost/api/billing/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": sign(payload, config.stripeWebhookSecret),
          },
          body: payload,
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        received: true,
        duplicate: attempt > 0,
      });
    }
    expect(await listSubscriptions()).toEqual([
      expect.objectContaining({
        providerSubscriptionId: "sub_route",
        accountId,
        plan: "enterprise",
      }),
    ]);
  });
});
