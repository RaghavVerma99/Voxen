import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { NextRequest } from "next/server";

import { isPlanName, PLANS } from "./billing";
import {
  config,
  isAdminKeyMisconfigured,
  isIdentityMisconfigured,
} from "./config";
import { AppError } from "./errors";
import {
  stateBackend,
  type AccountPlan,
  type AccountRole,
  type AccountStatus,
  type StoredAccount,
} from "./state";

const KEY_PATTERN = /^vk_[A-Za-z0-9_-]{32,128}$/;
const DEV_SECRET = "voxen-local-development-secret";
export const BROWSER_SESSION_COOKIE = "voxen_session";

export interface IdentityContext {
  accountId: string;
  plan: AccountPlan;
  role: AccountRole;
}

export type PublicAccount = Omit<StoredAccount, "keyHash">;

export interface NewAccountInput {
  name: string;
  email?: string;
  plan?: unknown;
  role?: unknown;
}

export interface AccountPatch {
  plan?: unknown;
  status?: unknown;
  role?: unknown;
}

function activeSecret(): string {
  const secret = config.identitySecret.trim();
  if (secret) {
    if (config.isProduction && secret.length < config.minIdentitySecretLength) {
      throw new AppError(
        "CONFIG_ERROR",
        `IDENTITY_SECRET must be at least ${config.minIdentitySecretLength} characters.`,
        503,
      );
    }
    return secret;
  }
  if (config.isProduction || config.identityRequired) {
    throw new AppError(
      "CONFIG_ERROR",
      `IDENTITY_SECRET must be set to at least ${config.minIdentitySecretLength} characters.`,
      503,
    );
  }
  return DEV_SECRET;
}

function hashApiKey(key: string): string {
  return createHmac("sha256", activeSecret()).update(key).digest("hex");
}

/** Constant-time comparison over fixed-length digests, with no length leak. */
function safeEqual(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function publicAccount(account: StoredAccount): PublicAccount {
  const { keyHash: _keyHash, ...rest } = account;
  return rest;
}

function bootstrapAdminIdentity(): IdentityContext {
  if (config.isProduction && isAdminKeyMisconfigured()) {
    throw new AppError(
      "CONFIG_ERROR",
      `ADMIN_API_KEY must be at least ${config.minAdminKeyLength} characters.`,
      503,
    );
  }
  return { accountId: "bootstrap-admin", plan: "enterprise", role: "admin" };
}

/** Bootstrap admin auth is accepted even when API keys are otherwise required. */
function hasBootstrapAdminKey(request: NextRequest): boolean {
  const expected = config.adminApiKey.trim();
  const provided = request.headers.get("x-admin-key")?.trim() ?? "";
  return Boolean(expected && provided && safeEqual(provided, expected));
}

function signSessionPayload(payload: string): string {
  return createHmac("sha256", activeSecret()).update(payload).digest("base64url");
}

function browserSessionToken(accountId: string): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + Math.max(1_000, config.browserSessionTtlMs);
  const payload = Buffer.from(
    JSON.stringify({ sub: accountId, exp: Math.floor(expiresAt / 1_000) }),
  ).toString("base64url");
  return { token: `${payload}.${signSessionPayload(payload)}`, expiresAt };
}

async function resolveActiveAccountByKey(key: string): Promise<StoredAccount> {
  if (!KEY_PATTERN.test(key)) {
    throw new AppError("AUTH_INVALID", "Invalid API key format.", 401);
  }
  const keyHash = hashApiKey(key);
  return stateBackend().read((document) => {
    const account = Object.values(document.accounts).find(
      (candidate) =>
        candidate.status === "active" && safeEqual(candidate.keyHash, keyHash),
    );
    if (!account) {
      throw new AppError("AUTH_INVALID", "Invalid or disabled API key.", 401);
    }
    return account;
  });
}

/**
 * Exchanges an account API key for a signed HttpOnly browser session cookie.
 * The key itself is never stored in browser storage; the cookie can be revoked
 * by disabling the account or rotating IDENTITY_SECRET.
 */
export async function createBrowserSession(apiKey: string): Promise<{
  account: PublicAccount;
  token: string;
  expiresAt: string;
  maxAgeSeconds: number;
}> {
  const account = await resolveActiveAccountByKey(apiKey.trim());
  const session = browserSessionToken(account.id);
  return {
    account: publicAccount(account),
    token: session.token,
    expiresAt: new Date(session.expiresAt).toISOString(),
    maxAgeSeconds: Math.max(1, Math.floor(config.browserSessionTtlMs / 1_000)),
  };
}

async function identityFromBrowserSession(
  request: NextRequest,
): Promise<IdentityContext | null> {
  const raw = request.cookies.get(BROWSER_SESSION_COOKIE)?.value ?? "";
  if (!raw) return null;
  const [payload, signature] = raw.split(".");
  if (!payload || !signature) {
    throw new AppError("AUTH_INVALID", "Invalid browser session.", 401);
  }
  if (!safeEqual(signature, signSessionPayload(payload))) {
    throw new AppError("AUTH_INVALID", "Invalid browser session.", 401);
  }
  let parsed: { sub?: unknown; exp?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      sub?: unknown;
      exp?: unknown;
    };
  } catch {
    throw new AppError("AUTH_INVALID", "Invalid browser session.", 401);
  }
  if (
    typeof parsed.sub !== "string" ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp) ||
    parsed.exp * 1_000 <= Date.now()
  ) {
    throw new AppError("AUTH_INVALID", "Expired browser session.", 401);
  }
  const account = await stateBackend().read(
    (document) => document.accounts[parsed.sub as string] ?? null,
  );
  if (!account || account.status !== "active") {
    throw new AppError("AUTH_INVALID", "Invalid or disabled browser session.", 401);
  }
  return { accountId: account.id, plan: account.plan, role: account.role };
}

function cleanName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/g, " ").slice(0, 80);
}

function cleanEmail(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 160);
}

function parsePlan(value: unknown, fallback: AccountPlan): AccountPlan {
  if (value === undefined) return fallback;
  if (!isPlanName(value)) {
    throw new AppError("INVALID_PLAN", "Unknown account plan.", 400);
  }
  return value;
}

function parseRole(value: unknown, fallback: AccountRole): AccountRole {
  if (value === undefined) return fallback;
  if (value !== "user" && value !== "admin") {
    throw new AppError("INVALID_ROLE", "Unknown account role.", 400);
  }
  return value;
}

function parseStatus(value: unknown, fallback: AccountStatus): AccountStatus {
  if (value === undefined) return fallback;
  if (value !== "active" && value !== "disabled") {
    throw new AppError("INVALID_STATUS", "Unknown account status.", 400);
  }
  return value;
}

/** Creates an account and returns its API key exactly once. */
export async function createAccount(input: NewAccountInput): Promise<{
  account: PublicAccount;
  apiKey: string;
}> {
  const name = cleanName(input.name);
  if (!name) {
    throw new AppError("INVALID_NAME", "Account name is required.", 400);
  }

  const apiKey = `vk_${randomBytes(32).toString("base64url")}`;
  const account: StoredAccount = {
    id: randomUUID(),
    name,
    email: cleanEmail(input.email),
    keyHash: hashApiKey(apiKey),
    plan: parsePlan(input.plan, "free"),
    role: parseRole(input.role, "user"),
    status: "active",
    createdAt: new Date().toISOString(),
  };

  await stateBackend().write((document) => {
    document.accounts[account.id] = account;
  });
  return { account: publicAccount(account), apiKey };
}

export async function listAccounts(): Promise<PublicAccount[]> {
  return stateBackend().read((document) =>
    Object.values(document.accounts).map(publicAccount),
  );
}

export async function getAccount(id: string): Promise<PublicAccount | null> {
  return stateBackend().read((document) => {
    const account = document.accounts[id];
    return account ? publicAccount(account) : null;
  });
}

export async function updateAccount(
  id: string,
  patch: AccountPatch,
): Promise<PublicAccount> {
  return stateBackend().write((document) => {
    const account = document.accounts[id];
    if (!account) {
      throw new AppError("ACCOUNT_NOT_FOUND", "Account not found.", 404);
    }
    const plan = parsePlan(patch.plan, account.plan);
    const role = parseRole(patch.role, account.role);
    const status = parseStatus(patch.status, account.status);
    document.accounts[id] = { ...account, plan, role, status };
    return publicAccount(document.accounts[id]);
  });
}

/** Resolves an API key from the Authorization or x-api-key header. */
export async function identityFromRequest(
  request: NextRequest,
): Promise<IdentityContext | null> {
  if (hasBootstrapAdminKey(request)) return bootstrapAdminIdentity();

  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  const raw = bearer ?? request.headers.get("x-api-key") ?? "";
  if (!raw.trim()) {
    const cookieIdentity = await identityFromBrowserSession(request);
    if (cookieIdentity) return cookieIdentity;
    if (isIdentityMisconfigured()) {
      throw new AppError(
        "CONFIG_ERROR",
        `IDENTITY_SECRET must be set to at least ${config.minIdentitySecretLength} characters.`,
        503,
      );
    }
    if (config.identityRequired) {
      throw new AppError(
        "AUTH_REQUIRED",
        "An API key or browser session is required.",
        401,
      );
    }
    return null;
  }

  const account = await resolveActiveAccountByKey(raw.trim());
  return {
    accountId: account.id,
    plan: account.plan,
    role: account.role,
  };
}

/**
 * Admin access accepts the bootstrap ADMIN_API_KEY or an account with the
 * admin role. The bootstrap key is never stored and is checked in constant time.
 */
export async function requireAdmin(request: NextRequest): Promise<IdentityContext> {
  const identity = await identityFromRequest(request);
  if (!identity || identity.role !== "admin") {
    throw new AppError("ADMIN_REQUIRED", "Administrator access is required.", 403);
  }
  return identity;
}

export function planLimits(plan: AccountPlan): (typeof PLANS)[AccountPlan] {
  return PLANS[plan];
}
