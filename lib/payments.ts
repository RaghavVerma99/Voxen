import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import {
  billingPeriodFor,
  billingReport,
  isBillingPeriod,
  RATE_CURRENCY,
  RATE_TABLE,
  RATE_VERSION,
  type PlanName,
} from "./billing";
import { config } from "./config";
import { AppError } from "./errors";
import type { IdentityContext } from "./identity";
import { errorMessage, logEvent } from "./logger";
import {
  stateBackend,
  type StateDocument,
  type StoredInvoice,
  type StoredSubscription,
} from "./state";

const STRIPE_API = "https://api.stripe.com/v1";
const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_PAYMENT_EVENTS = 5_000;

export interface StripeEvent {
  id: string;
  type: string;
  created?: number;
  data: { object: Record<string, unknown> };
}

export type CheckoutPlan = Exclude<PlanName, "free">;

export interface CheckoutSessionResult {
  id: string;
  url: string;
  plan: CheckoutPlan;
  priceId: string;
  mode: "subscription";
}

function stripeConfigured(): boolean {
  return Boolean(
    config.stripeSecretKey &&
      config.stripeWebhookSecret &&
      config.stripePricePro &&
      config.stripePriceEnterprise,
  );
}

export function isStripeConfigured(): boolean {
  return stripeConfigured();
}

/**
 * Verifies a Stripe webhook signature header (`t=...,v1=...`) against the raw
 * request body, following Stripe's signed payload format `${timestamp}.${raw}`.
 * Supports multiple v1 signatures for secret rotation and enforces tolerance.
 */
export function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string,
  secret: string,
  options: { toleranceSeconds?: number; nowSeconds?: number } = {},
): boolean {
  if (!rawBody || !signatureHeader || !secret) return false;
  const timestamp = signatureHeader
    .split(",")
    .map((part) => part.trim())
    .find((part) => part.startsWith("t="))
    ?.slice(2);
  if (!timestamp || !/^\d+$/.test(timestamp)) return false;
  const signatures = signatureHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));
  if (signatures.length === 0) return false;

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const tolerance = options.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
  if (Math.abs(now - Number(timestamp)) > tolerance) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  return signatures.some((candidate) => {
    const candidateBuf = Buffer.from(candidate, "utf8");
    return (
      candidateBuf.length === expectedBuf.length &&
      timingSafeEqual(candidateBuf, expectedBuf)
    );
  });
}

export function parseStripeEvent(rawBody: string): StripeEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new AppError("INVALID_BODY", "Invalid Stripe webhook payload.", 400);
  }
  const event = parsed as {
    id?: unknown;
    type?: unknown;
    created?: unknown;
    data?: { object?: unknown };
  };
  if (
    !event ||
    typeof event.id !== "string" ||
    !event.id ||
    typeof event.type !== "string" ||
    !event.type ||
    !event.data ||
    typeof event.data.object !== "object" ||
    event.data.object === null
  ) {
    throw new AppError("INVALID_BODY", "Malformed Stripe event.", 400);
  }
  return {
    id: event.id,
    type: event.type,
    ...(typeof event.created === "number" ? { created: event.created } : {}),
    data: { object: event.data.object as Record<string, unknown> },
  };
}

async function stripeRequest<T>(
  path: string,
  init: { method: "POST"; form: URLSearchParams; idempotencyKey?: string },
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${STRIPE_API}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${config.stripeSecretKey}`,
        "content-type": "application/x-www-form-urlencoded",
        ...(init.idempotencyKey
          ? { "idempotency-key": init.idempotencyKey }
          : {}),
      },
      body: init.form.toString(),
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch (err) {
    throw new AppError(
      "PAYMENT_PROVIDER_ERROR",
      `Stripe request failed: ${errorMessage(err)}`,
      502,
    );
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const message =
      (body as { error?: { message?: unknown } } | null)?.error?.message;
    throw new AppError(
      "PAYMENT_PROVIDER_ERROR",
      typeof message === "string"
        ? `Stripe: ${message}`
        : `Stripe returned HTTP ${response.status}.`,
      502,
    );
  }
  return body as T;
}

/** Creates a Stripe Checkout subscription session for an authenticated account. */
export async function createCheckoutSession(
  identity: IdentityContext,
  planInput: unknown,
): Promise<CheckoutSessionResult> {
  if (planInput !== "pro" && planInput !== "enterprise") {
    throw new AppError(
      "INVALID_PLAN",
      "Checkout plan must be pro or enterprise.",
      400,
    );
  }
  if (!stripeConfigured()) {
    throw new AppError(
      "PAYMENT_NOT_CONFIGURED",
      "Payments are not configured on this deployment.",
      503,
    );
  }
  const plan: CheckoutPlan = planInput;
  const priceId =
    plan === "pro" ? config.stripePricePro : config.stripePriceEnterprise;

  const form = new URLSearchParams();
  form.set("mode", "subscription");
  form.set("success_url", config.billingSuccessUrl);
  form.set("cancel_url", config.billingCancelUrl);
  form.set("client_reference_id", identity.accountId);
  form.set("line_items[0][price]", priceId);
  form.set("line_items[0][quantity]", "1");
  form.set("metadata[account_id]", identity.accountId);
  form.set("metadata[plan]", plan);
  form.set("subscription_data[metadata][account_id]", identity.accountId);
  form.set("subscription_data[metadata][plan]", plan);
  form.set("allow_promotion_codes", "true");

  const session = await stripeRequest<{ id?: unknown; url?: unknown }>(
    "/checkout/sessions",
    {
      method: "POST",
      form,
      idempotencyKey: `checkout:${identity.accountId}:${plan}:${randomUUID()}`,
    },
  );
  if (typeof session.id !== "string" || typeof session.url !== "string") {
    throw new AppError(
      "PAYMENT_PROVIDER_ERROR",
      "Stripe checkout session response was missing id or url.",
      502,
    );
  }
  logEvent("billing.checkout_created", {
    accountId: identity.accountId,
    plan,
    sessionId: session.id,
  });
  return {
    id: session.id,
    url: session.url,
    plan,
    priceId,
    mode: "subscription",
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function metadataAccountId(object: Record<string, unknown>): string {
  const metadata = asRecord(object.metadata);
  return (
    asString(metadata?.account_id) ||
    asString(metadata?.accountId) ||
    asString(asRecord(object.subscription_details)?.metadata && asRecord(asRecord(object.subscription_details)?.metadata)?.account_id)
  );
}

function metadataPlan(value: unknown): CheckoutPlan | undefined {
  return value === "pro" || value === "enterprise" ? value : undefined;
}

function subscriptionId(value: unknown): string {
  if (typeof value === "string") return value;
  const record = asRecord(value);
  return asString(record?.id);
}

function mapSubscriptionStatus(status: string): StoredSubscription["status"] {
  if (status === "active" || status === "trialing") return "active";
  if (status === "past_due" || status === "unpaid") return "past_due";
  if (status === "incomplete") return "incomplete";
  return "canceled";
}

function upsertSubscription(
  document: StateDocument,
  input: {
    providerSubscriptionId: string;
    accountId: string;
    plan: CheckoutPlan;
    status: StoredSubscription["status"];
    updatedAt: string;
  },
): void {
  document.subscriptions[input.providerSubscriptionId] = {
    provider: "stripe",
    providerSubscriptionId: input.providerSubscriptionId,
    accountId: input.accountId,
    plan: input.plan,
    status: input.status,
    updatedAt: input.updatedAt,
  };
}

function syncAccountPlan(document: StateDocument, accountId: string): void {
  const account = document.accounts[accountId];
  if (!account) return;
  const active = Object.values(document.subscriptions).find(
    (subscription) =>
      subscription.accountId === accountId && subscription.status === "active",
  );
  account.plan = active ? active.plan : "free";
}

function invoiceStatusFromObject(
  object: Record<string, unknown>,
): StoredInvoice["status"] {
  const status = asString(object.status);
  if (status === "paid") return "paid";
  if (status === "void" || status === "uncollectible") return "void";
  if (status === "open") return "open";
  if (status === "draft") return "draft";
  return "open";
}

function centsToMicros(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.round(value * 10_000))
    : 0;
}

function invoicePeriod(
  object: Record<string, unknown>,
  fallbackDate: Date,
): string {
  const periodStart = object.period_start;
  const start =
    typeof periodStart === "number" && Number.isFinite(periodStart)
      ? new Date(periodStart * 1_000)
      : fallbackDate;
  return billingPeriodFor(start);
}

function applyStripeEvent(
  document: StateDocument,
  event: StripeEvent,
  now: string,
): string {
  const object = event.data.object;

  if (event.type === "checkout.session.completed") {
    const accountId =
      metadataAccountId(object) || asString(object.client_reference_id);
    const account = document.accounts[accountId];
    const plan = metadataPlan(asRecord(object.metadata)?.plan);
    if (!account || !plan) return "ignored_checkout";
    const providerSubscriptionId = subscriptionId(object.subscription);
    if (providerSubscriptionId) {
      upsertSubscription(document, {
        providerSubscriptionId,
        accountId,
        plan,
        status: "active",
        updatedAt: now,
      });
      syncAccountPlan(document, accountId);
      return "checkout_completed";
    }
    return "ignored_checkout";
  }

  if (
    event.type === "customer.subscription.created" ||
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const providerSubscriptionId = asString(object.id);
    const existing = document.subscriptions[providerSubscriptionId];
    const metadata = asRecord(object.metadata);
    const accountId = metadataAccountId(object) || existing?.accountId || "";
    const plan = metadataPlan(metadata?.plan) ?? existing?.plan;
    if (!document.accounts[accountId] || !plan) return "ignored_subscription";
    const status =
      event.type === "customer.subscription.deleted"
        ? "canceled"
        : mapSubscriptionStatus(asString(object.status));
    upsertSubscription(document, {
      providerSubscriptionId,
      accountId,
      plan,
      status,
      updatedAt: now,
    });
    syncAccountPlan(document, accountId);
    return `subscription_${status}`;
  }

  if (
    event.type === "invoice.finalized" ||
    event.type === "invoice.paid" ||
    event.type === "invoice.payment_failed" ||
    event.type === "invoice.voided"
  ) {
    const providerInvoiceId = asString(object.id);
    if (!providerInvoiceId) return "ignored_invoice";
    const existing = document.invoices[providerInvoiceId];
    const providerSubscriptionId = subscriptionId(object.subscription);
    const subscription = providerSubscriptionId
      ? document.subscriptions[providerSubscriptionId]
      : undefined;
    const accountId =
      metadataAccountId(object) ||
      subscription?.accountId ||
      existing?.accountId ||
      "";
    if (!accountId || !document.accounts[accountId]) return "ignored_invoice";
    const eventDate =
      typeof event.created === "number" ? new Date(event.created * 1_000) : new Date(now);
    const status =
      event.type === "invoice.paid"
        ? "paid"
        : event.type === "invoice.payment_failed"
          ? "failed"
          : event.type === "invoice.voided"
            ? "void"
            : invoiceStatusFromObject(object);
    const invoice: StoredInvoice = {
      id: existing?.id ?? randomUUID(),
      provider: "stripe",
      providerInvoiceId,
      accountId,
      period: invoicePeriod(object, eventDate),
      status,
      amountMicros: centsToMicros(object.amount_due ?? object.amount_paid),
      currency: (asString(object.currency) || RATE_CURRENCY).toLowerCase(),
      rateVersion: existing?.rateVersion ?? RATE_VERSION,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(status === "paid"
        ? { paidAt: existing?.paidAt ?? now }
        : existing?.paidAt
          ? { paidAt: existing.paidAt }
          : {}),
    };
    document.invoices[providerInvoiceId] = invoice;
    return `invoice_${status}`;
  }

  return "ignored";
}

export interface StripeProcessResult {
  eventId: string;
  type: string;
  outcome: string;
  duplicate: boolean;
}

/**
 * Applies a verified Stripe event exactly once. Event ids are recorded in the
 * shared state document inside the same atomic mutation, and the per-event
 * lock prevents concurrent deliveries from double-applying plan changes.
 */
export async function processStripeEvent(
  event: StripeEvent,
): Promise<StripeProcessResult> {
  return stateBackend().withLock(`stripe-webhook:${event.id}`, async () =>
    stateBackend().write((document) => {
      const seen = document.paymentEvents[event.id];
      if (seen) {
        return {
          eventId: event.id,
          type: event.type,
          outcome: "duplicate",
          duplicate: true,
        };
      }
      const now = new Date().toISOString();
      const outcome = applyStripeEvent(document, event, now);
      document.paymentEvents[event.id] = {
        id: event.id,
        type: event.type,
        processedAt: now,
        outcome,
      };
      const eventIds = Object.keys(document.paymentEvents);
      if (eventIds.length > MAX_PAYMENT_EVENTS) {
        const oldest = eventIds
          .sort((a, b) =>
            document.paymentEvents[a].processedAt.localeCompare(
              document.paymentEvents[b].processedAt,
            ),
          )
          .slice(0, eventIds.length - MAX_PAYMENT_EVENTS);
        for (const id of oldest) delete document.paymentEvents[id];
      }
      return {
        eventId: event.id,
        type: event.type,
        outcome,
        duplicate: false,
      };
    }),
  );
}

export async function listSubscriptions(): Promise<StoredSubscription[]> {
  return stateBackend().read((document) =>
    Object.values(document.subscriptions)
      .map((item) => ({ ...item }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  );
}

export async function listInvoices(options: {
  period?: string;
  accountId?: string;
} = {}): Promise<StoredInvoice[]> {
  if (options.period !== undefined && !isBillingPeriod(options.period)) {
    throw new AppError(
      "INVALID_BODY",
      "Billing period must be a UTC month in YYYY-MM format.",
      400,
    );
  }
  return stateBackend().read((document) =>
    Object.values(document.invoices)
      .filter(
        (invoice) =>
          (!options.period || invoice.period === options.period) &&
          (!options.accountId || invoice.accountId === options.accountId),
      )
      .map((invoice) => ({ ...invoice }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  );
}

export interface ReconciliationRow {
  accountId: string;
  plan: PlanName;
  period: string;
  expectedMicros: number;
  invoicedMicros: number;
  differenceMicros: number;
  invoiceCount: number;
  invoiceStatuses: StoredInvoice["status"][];
  reconciled: boolean;
}

export interface BillingReconciliation {
  period: string;
  rateVersion: string;
  reconciled: boolean;
  rows: ReconciliationRow[];
  totals: {
    expectedMicros: number;
    invoicedMicros: number;
    differenceMicros: number;
  };
}

/**
 * Compares period-correct internal billing lines with finalized provider
 * invoices for the same UTC month. Void/draft invoices do not count; any
 * non-free account with charges due must have invoices matching the total.
 */
export async function reconcileBilling(
  period = billingPeriodFor(),
): Promise<BillingReconciliation> {
  if (!isBillingPeriod(period)) {
    throw new AppError(
      "INVALID_BODY",
      "Billing period must be a UTC month in YYYY-MM format.",
      400,
    );
  }
  const [lines, invoices] = await Promise.all([
    billingReport(period),
    listInvoices({ period }),
  ]);
  const rows: ReconciliationRow[] = lines.map((line) => {
    const accountInvoices = invoices.filter(
      (invoice) =>
        invoice.accountId === line.accountId &&
        invoice.status !== "void" &&
        invoice.status !== "draft",
    );
    const invoicedMicros = accountInvoices.reduce(
      (total, invoice) => total + invoice.amountMicros,
      0,
    );
    const differenceMicros = line.totalMicros - invoicedMicros;
    const hasInvoice = accountInvoices.length > 0;
    const reconciled =
      differenceMicros === 0 && (line.totalMicros === 0 || hasInvoice);
    return {
      accountId: line.accountId,
      plan: line.plan,
      period: line.period,
      expectedMicros: line.totalMicros,
      invoicedMicros,
      differenceMicros,
      invoiceCount: accountInvoices.length,
      invoiceStatuses: accountInvoices.map((invoice) => invoice.status),
      reconciled,
    };
  });
  const totals = rows.reduce(
    (total, row) => ({
      expectedMicros: total.expectedMicros + row.expectedMicros,
      invoicedMicros: total.invoicedMicros + row.invoicedMicros,
      differenceMicros: total.differenceMicros + row.differenceMicros,
    }),
    { expectedMicros: 0, invoicedMicros: 0, differenceMicros: 0 },
  );
  return {
    period,
    rateVersion: RATE_VERSION,
    reconciled: rows.every((row) => row.reconciled),
    rows,
    totals,
  };
}

/** Public, versioned rate card for admin/operator views. */
export function rateCard() {
  return {
    version: RATE_TABLE.version,
    currency: RATE_TABLE.currency,
    rounding: RATE_TABLE.rounding,
    sources: RATE_TABLE.sources,
    providerCosts: RATE_TABLE.providerCosts,
    retailPlans: RATE_TABLE.retailPlans,
  };
}

export function missingStripeConfig(): string[] {
  const missing: string[] = [];
  if (!config.stripeSecretKey) missing.push("STRIPE_SECRET_KEY");
  if (!config.stripeWebhookSecret) missing.push("STRIPE_WEBHOOK_SECRET");
  if (!config.stripePricePro) missing.push("STRIPE_PRICE_PRO");
  if (!config.stripePriceEnterprise) missing.push("STRIPE_PRICE_ENTERPRISE");
  return missing;
}
