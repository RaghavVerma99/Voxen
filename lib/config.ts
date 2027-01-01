function toNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export type SearchProvider = "auto" | "tavily" | "duckduckgo";
export type StateBackendName = "memory" | "file" | "redis";

export type TtsProvider = "speech" | "realtime";
export type TtsFallbackProvider = TtsProvider | "none";

function toSearchProvider(value: string | undefined): SearchProvider {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "tavily" || normalized === "duckduckgo") return normalized;
  return "auto";
}

function toStateBackend(value: string | undefined): StateBackendName {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "file" || normalized === "redis" ? normalized : "memory";
}

function toTtsProvider(value: string | undefined, fallback: TtsProvider): TtsProvider {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "speech" || normalized === "realtime"
    ? normalized
    : fallback;
}

function toTtsFallbackProvider(value: string | undefined): TtsFallbackProvider {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "none" || normalized === "off") return "none";
  return toTtsProvider(value, "speech");
}

export type ReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

const REASONING_EFFORTS = new Set<string>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Reasoning is optional per model. An empty value, `default`, or `off` omits
 * the parameter entirely so older Chat Completions models keep working.
 */
function toReasoningEffort(
  value: string | undefined,
): ReasoningEffort | null {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "" || normalized === "default" || normalized === "off") {
    return null;
  }
  return REASONING_EFFORTS.has(normalized)
    ? (normalized as ReasoningEffort)
    : "none";
}

/**
 * Platforms that always put a trusted proxy in front of the app. Elsewhere
 * we ignore X-Forwarded-For unless the deployer explicitly opts in, because a
 * directly exposed process cannot distinguish a real header from a forged one.
 */
function defaultProxyHops(): number {
  if (process.env.VERCEL || process.env.RENDER || process.env.FLY_APP_NAME) {
    return 1;
  }
  return 0;
}

const nodeEnv = process.env.NODE_ENV ?? "development";
const accessCode = (process.env.ACCESS_CODE ?? "").trim();

export const config = {
  appName: "Voxen",
  appVersion: process.env.APP_VERSION ?? "2.2.0",
  nodeEnv,
  isProduction: nodeEnv === "production",

  // AI provider
  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  sttModel: process.env.STT_MODEL ?? "gpt-transcribe",
  llmModel: process.env.LLM_MODEL ?? "gpt-6-luna",
  // Chat Completions tool calls on gpt-6-luna require reasoning_effort "none".
  llmReasoningEffort: toReasoningEffort(
    process.env.LLM_REASONING_EFFORT ?? "none",
  ),
  // The Speech API is deprecated (gpt-4o-mini-tts shuts down January 6, 2027);
  // narration now runs through the Realtime API. Set TTS_PROVIDER=speech to keep
  // the legacy text-to-speech path during the migration window.
  ttsProvider: toTtsProvider(process.env.TTS_PROVIDER, "realtime"),
  // Ordered failover when the primary narrator fails. Set to "none" to stop
  // after the primary adapter (for example, after the Speech API shutdown).
  ttsFallbackProvider: toTtsFallbackProvider(process.env.TTS_FALLBACK_PROVIDER),
  ttsModel: process.env.TTS_MODEL ?? "gpt-4o-mini-tts",
  ttsVoice: process.env.TTS_VOICE ?? "alloy",
  realtimeTtsModel: process.env.REALTIME_TTS_MODEL ?? "gpt-realtime-2.1-mini",
  realtimeTtsVoice: process.env.REALTIME_TTS_VOICE ?? "marin",
  realtimeTtsInstructions: process.env.REALTIME_TTS_INSTRUCTIONS ?? "Speak clearly and warmly. Keep answers concise and easy to follow.",
  maxToolRounds: toNumber(process.env.MAX_TOOL_ROUNDS, 4),
  maxReplyTokens: toNumber(process.env.MAX_REPLY_TOKENS, 600),
  openaiTimeoutMs: toNumber(process.env.OPENAI_TIMEOUT_MS, 30_000),
  openaiMaxRetries: toNumber(process.env.OPENAI_MAX_RETRIES, 2),

  // Search
  searchProvider: toSearchProvider(process.env.SEARCH_PROVIDER),
  tavilyApiKey: process.env.TAVILY_API_KEY ?? "",
  searchTimeoutMs: toNumber(process.env.SEARCH_TIMEOUT_MS, 8_000),

  // Optional eval trace recording. Off by default because answers are user
  // content; enable it only on an isolated evaluation deployment.
  evalTraceEnabled: process.env.EVAL_TRACE_ENABLED === "true",
  evalTracePath: process.env.EVAL_TRACE_PATH ?? ".data/eval-traces.jsonl",
  evalTraceMaxBytes: toNumber(process.env.EVAL_TRACE_MAX_BYTES, 5 * 1024 * 1024),
  evalTraceMaxRows: toNumber(process.env.EVAL_TRACE_MAX_ROWS, 2_000),
  evalTraceMaxAnswerChars: toNumber(process.env.EVAL_TRACE_MAX_ANSWER_CHARS, 4_000),

  // Shared state. `memory` is per process; `file` shares one atomic document
  // across instances on the same host or mounted volume; `redis` shares it
  // across machines. All three implement the same asynchronous contract.
  stateBackend: toStateBackend(process.env.STATE_BACKEND),
  stateStorePath: process.env.STATE_STORE_PATH ?? ".data/voxen-state.json",
  stateLockTimeoutMs: toNumber(process.env.STATE_LOCK_TIMEOUT_MS, 5_000),
  stateLockStaleMs: toNumber(process.env.STATE_LOCK_STALE_MS, 10_000),
  stateHealthCheckTimeoutMs: toNumber(process.env.STATE_HEALTH_CHECK_MS, 2_000),
  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
  redisStateKey: process.env.REDIS_STATE_KEY ?? "voxen:state",
  // A lock must outlive the slowest write but still expire if a worker dies.
  redisLockTtlMs: toNumber(process.env.REDIS_LOCK_TTL_MS, 10_000),
  redisLockTimeoutMs: toNumber(process.env.REDIS_LOCK_TIMEOUT_MS, 5_000),

  // Conversation state. Session ids are bearer credentials, so a minimum
  // length keeps a client from choosing a guessable tenant boundary.
  maxHistoryMessages: toNumber(process.env.MAX_HISTORY_MESSAGES, 20),
  sessionTtlMs: toNumber(process.env.SESSION_TTL_MS, 30 * 60 * 1000),
  maxSessions: toNumber(process.env.MAX_SESSIONS, 1_000),
  minSessionIdLength: toNumber(process.env.MIN_SESSION_ID_LENGTH, 22),

  // Limits & cost controls
  maxAudioBytes: toNumber(process.env.MAX_AUDIO_BYTES, 4 * 1024 * 1024),
  maxAudioSeconds: toNumber(process.env.MAX_AUDIO_SECONDS, 60),
  maxMessageChars: toNumber(process.env.MAX_MESSAGE_CHARS, 4_000),
  maxChatRequestBytes: toNumber(
    process.env.MAX_CHAT_REQUEST_BYTES,
    64 * 1024,
  ),
  maxVoiceRequestBytes: toNumber(
    process.env.MAX_VOICE_REQUEST_BYTES,
    4.5 * 1024 * 1024,
  ),
  rateLimitRequests: toNumber(process.env.RATE_LIMIT_REQUESTS, 20),
  rateLimitWindowMs: toNumber(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  dailyRequestBudget: toNumber(process.env.DAILY_REQUEST_BUDGET, 1_000),

  // Streaming lifecycle
  turnTimeoutMs: toNumber(process.env.TURN_TIMEOUT_MS, 90_000),
  sseHeartbeatMs: toNumber(process.env.SSE_HEARTBEAT_MS, 15_000),

  // Workflow (voice receptionist / booking).
  workflowEnabled: process.env.WORKFLOW_ENABLED !== "false",
  workflowStorePath:
    process.env.WORKFLOW_STORE_PATH ?? ".data/voxen-workflow.json",
  appointmentMinutes: toNumber(process.env.APPOINTMENT_MINUTES, 30),
  confirmationTtlMs: toNumber(
    process.env.CONFIRMATION_TTL_MS,
    10 * 60 * 1000,
  ),
  shareTtlMs: toNumber(process.env.SHARE_TTL_MS, 24 * 60 * 60 * 1000),
  reminderLeadMs: toNumber(process.env.REMINDER_LEAD_MS, 24 * 60 * 60 * 1000),
  reminderLeaseMs: toNumber(process.env.REMINDER_LEASE_MS, 5 * 60 * 1000),
  reminderWebhookUrl: (process.env.REMINDER_WEBHOOK_URL ?? "").trim(),
  reminderWebhookSecret: process.env.REMINDER_WEBHOOK_SECRET ?? "",
  businessName: process.env.BUSINESS_NAME ?? "Voxen Demo Business",
  businessTimezone: process.env.BUSINESS_TIMEZONE ?? "UTC",
  businessServices: (process.env.BUSINESS_SERVICES ?? "consultation,demo,support")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean),

  // Optional low-latency WebRTC transport. Off by default: the cascade path
  // remains the production default until a deployment opts in.
  realtimeEnabled: process.env.REALTIME_ENABLED === "true",
  realtimeModel: process.env.REALTIME_MODEL ?? "gpt-realtime-2.1-mini",
  realtimeVoice: process.env.REALTIME_VOICE ?? "marin",
  realtimeInstructions:
    process.env.REALTIME_INSTRUCTIONS ??
    "You are Voxen, a concise voice assistant. Keep replies short and spoken naturally. If asked to schedule, confirm the time before booking.",
  realtimeMaxSessions: toNumber(process.env.REALTIME_MAX_SESSIONS, 3),
  realtimeMaxSessionsPerIp: toNumber(process.env.REALTIME_MAX_SESSIONS_PER_IP, 10),
  realtimeMaxAudioSeconds: toNumber(process.env.REALTIME_MAX_AUDIO_SECONDS, 180),
  realtimeMaxOutputTokens: toNumber(process.env.REALTIME_MAX_OUTPUT_TOKENS, 4_000),
  realtimeToolTokenTtlMs: toNumber(
    process.env.REALTIME_TOOL_TOKEN_TTL_MS,
    5 * 60 * 1_000,
  ),

  // Account identities. Disabled by default so existing access-code deployments
  // keep working; turn on IDENTITY_REQUIRED once accounts are provisioned.
  identitySecret: process.env.IDENTITY_SECRET ?? "",
  minIdentitySecretLength: toNumber(process.env.MIN_IDENTITY_SECRET_LENGTH, 16),
  identityRequired: process.env.IDENTITY_REQUIRED === "true",
  browserSessionTtlMs: toNumber(
    process.env.BROWSER_SESSION_TTL_MS,
    12 * 60 * 60 * 1000,
  ),
  adminApiKey: (process.env.ADMIN_API_KEY ?? "").trim(),
  minAdminKeyLength: toNumber(process.env.MIN_ADMIN_KEY_LENGTH, 16),

  // Payments (Stripe REST API; optional — checkout returns 503 until configured).
  stripeSecretKey: (process.env.STRIPE_SECRET_KEY ?? "").trim(),
  stripeWebhookSecret: (process.env.STRIPE_WEBHOOK_SECRET ?? "").trim(),
  stripePricePro: (process.env.STRIPE_PRICE_PRO ?? "").trim(),
  stripePriceEnterprise: (process.env.STRIPE_PRICE_ENTERPRISE ?? "").trim(),
  billingSuccessUrl:
    process.env.BILLING_SUCCESS_URL ?? "http://localhost:3000/?billing=success",
  billingCancelUrl:
    process.env.BILLING_CANCEL_URL ?? "http://localhost:3000/?billing=cancelled",

  // OpenTelemetry OTLP/HTTP JSON export and operational alerting.
  otelExporterEndpoint: (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "").trim(),
  otelServiceName: process.env.OTEL_SERVICE_NAME ?? "voxen",
  otelExporterTimeoutMs: toNumber(
    process.env.OTEL_EXPORTER_OTLP_TIMEOUT_MS,
    5_000,
  ),
  alertWebhookUrl: (process.env.ALERT_WEBHOOK_URL ?? "").trim(),
  alertErrorRateThreshold: toNumber(process.env.ALERT_ERROR_RATE, 0.05),
  alertP95Ms: toNumber(process.env.ALERT_P95_MS, 1_500),
  alertMinTurns: toNumber(process.env.ALERT_MIN_TURNS, 20),
  alertWebhookTimeoutMs: toNumber(process.env.ALERT_WEBHOOK_TIMEOUT_MS, 5_000),

  // Shared access code. Production refuses paid traffic unless this is a
  // long enough secret, so a misconfigured deploy cannot expose the API.
  accessCode,
  minAccessCodeLength: toNumber(process.env.MIN_ACCESS_CODE_LENGTH, 16),
  requireAccessCodeInProduction:
    process.env.REQUIRE_ACCESS_CODE !== "false",

  // Proxy trust: 0 = ignore forwarded headers (direct deployments)
  trustProxyHops: toNumber(
    process.env.TRUST_PROXY_HOPS,
    defaultProxyHops(),
  ),
};

export const isAiConfigured = (): boolean => config.openaiApiKey.trim().length > 0;

/** Ordered, de-duplicated TTS providers used for one sentence. */
export function ttsProviderChain(): TtsProvider[] {
  const chain: TtsProvider[] = [config.ttsProvider];
  if (
    config.ttsFallbackProvider !== "none" &&
    config.ttsFallbackProvider !== config.ttsProvider
  ) {
    chain.push(config.ttsFallbackProvider);
  }
  return chain;
}

/** True when the configured access code meets the minimum length. */
export const isAccessGateConfigured = (): boolean =>
  config.accessCode.length >= config.minAccessCodeLength;

/**
 * A production deployment without a real access gate is unsafe: every paid
 * endpoint is public. Routes fail closed instead of silently accepting traffic.
 */
export const isProductionAccessMisconfigured = (): boolean =>
  config.isProduction &&
  config.requireAccessCodeInProduction &&
  !isAccessGateConfigured();

/**
 * A required identity mode cannot safely hash API keys without a real secret.
 * Fail closed before any paid route accepts an account token.
 */
export const isIdentityMisconfigured = (): boolean =>
  config.identityRequired &&
  config.identitySecret.trim().length < config.minIdentitySecretLength;

/**
 * The bootstrap admin key is a bearer secret too. When one is configured in
 * production, refuse to use it unless it is long enough to resist guessing.
 */
export const isAdminKeyMisconfigured = (): boolean =>
  config.adminApiKey.length > 0 &&
  config.adminApiKey.length < config.minAdminKeyLength;

function isValidNumber(
  value: number,
  min: number,
  max: number | undefined,
  integer: boolean,
): boolean {
  const upper = max ?? Number.MAX_SAFE_INTEGER;
  if (integer && (!Number.isInteger(value) || value < Math.ceil(min) || value > Math.floor(upper))) {
    return false;
  }
  return value >= min && value <= upper;
}

/**
 * Returns human-readable reasons the process should not serve paid traffic
 * because a numeric deployment setting is out of range. Fail-closed callers use
 * this before starting or accepting turns.
 */
export function configErrors(): string[] {
  const errors: string[] = [];
  const check = (
    name: string,
    value: number,
    options: { integer?: boolean; min?: number; max?: number } = {},
  ): void => {
    const min = options.min ?? 1;
    const max = options.max;
    const valid = isValidNumber(value, min, max, options.integer === true);
    if (!valid) {
      errors.push(
        `${name} must be ${options.integer ? "an integer" : "a positive"} value between ${min}${max === undefined ? "" : ` and ${max}`}.`,
      );
    }
  };

  check("MAX_TOOL_ROUNDS", config.maxToolRounds, { integer: true, min: 1, max: 8 });
  check("MAX_REPLY_TOKENS", config.maxReplyTokens, { integer: true, min: 1, max: 8192 });
  check("OPENAI_TIMEOUT_MS", config.openaiTimeoutMs, { min: 1, max: 300_000 });
  check("OPENAI_MAX_RETRIES", config.openaiMaxRetries, { integer: true, min: 0, max: 10 });
  check("SEARCH_TIMEOUT_MS", config.searchTimeoutMs, { min: 1, max: 30_000 });
  check("EVAL_TRACE_MAX_BYTES", config.evalTraceMaxBytes, { min: 1, max: 100_000_000 });
  check("EVAL_TRACE_MAX_ROWS", config.evalTraceMaxRows, { integer: true, min: 1, max: 100_000 });
  check("EVAL_TRACE_MAX_ANSWER_CHARS", config.evalTraceMaxAnswerChars, { integer: true, min: 1, max: 100_000 });
  check("STATE_LOCK_TIMEOUT_MS", config.stateLockTimeoutMs, { min: 0, max: 60_000 });
  check("STATE_LOCK_STALE_MS", config.stateLockStaleMs, { min: 1, max: 3_600_000 });
  check("STATE_HEALTH_CHECK_MS", config.stateHealthCheckTimeoutMs, { min: 50, max: 10_000 });
  check("MAX_HISTORY_MESSAGES", config.maxHistoryMessages, { integer: true, min: 2, max: 100 });
  check("SESSION_TTL_MS", config.sessionTtlMs, { min: 1, max: 86_400_000 });
  check("MAX_SESSIONS", config.maxSessions, { integer: true, min: 1, max: 100_000 });
  check("MAX_AUDIO_BYTES", config.maxAudioBytes, { integer: true, min: 1, max: 200_000_000 });
  check("MAX_AUDIO_SECONDS", config.maxAudioSeconds, { min: 1, max: 600 });
  check("MAX_MESSAGE_CHARS", config.maxMessageChars, { integer: true, min: 1, max: 100_000 });
  check("MAX_CHAT_REQUEST_BYTES", config.maxChatRequestBytes, { integer: true, min: 1, max: 10_000_000 });
  check("MAX_VOICE_REQUEST_BYTES", config.maxVoiceRequestBytes, { integer: true, min: 1, max: 10_000_000 });
  check("RATE_LIMIT_REQUESTS", config.rateLimitRequests, { integer: true, min: 1, max: 1_000_000 });
  check("RATE_LIMIT_WINDOW_MS", config.rateLimitWindowMs, { min: 1, max: 86_400_000 });
  check("DAILY_REQUEST_BUDGET", config.dailyRequestBudget, { integer: true, min: 1, max: 10_000_000 });
  check("TURN_TIMEOUT_MS", config.turnTimeoutMs, { min: 1, max: 900_000 });
  check("SSE_HEARTBEAT_MS", config.sseHeartbeatMs, { integer: true, min: 1_000, max: 600_000 });
  check("APPOINTMENT_MINUTES", config.appointmentMinutes, { integer: true, min: 5, max: 240 });
  check("CONFIRMATION_TTL_MS", config.confirmationTtlMs, { min: 1, max: 86_400_000 });
  check("SHARE_TTL_MS", config.shareTtlMs, { min: 1, max: 90_000_000 });
  check("REMINDER_LEAD_MS", config.reminderLeadMs, { integer: true, min: 0, max: 90 * 24 * 60 * 60 * 1000 });
  check("REMINDER_LEASE_MS", config.reminderLeaseMs, { integer: true, min: 1_000, max: 3_600_000 });
  if (config.reminderWebhookUrl) {
    try {
      const url = new URL(config.reminderWebhookUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        errors.push("REMINDER_WEBHOOK_URL must be an http(s) URL.");
      }
    } catch {
      errors.push("REMINDER_WEBHOOK_URL must be a valid URL.");
    }
    if (config.reminderWebhookSecret.trim().length < 16) {
      errors.push("REMINDER_WEBHOOK_SECRET must be at least 16 characters when REMINDER_WEBHOOK_URL is set.");
    }
  }
  check("REALTIME_MAX_SESSIONS", config.realtimeMaxSessions, { integer: true, min: 0, max: 1_000 });
  check("REALTIME_MAX_SESSIONS_PER_IP", config.realtimeMaxSessionsPerIp, { integer: true, min: 0, max: 10_000 });
  check("REALTIME_MAX_AUDIO_SECONDS", config.realtimeMaxAudioSeconds, { min: 1, max: 7_200 });
  check("REALTIME_MAX_OUTPUT_TOKENS", config.realtimeMaxOutputTokens, { integer: true, min: 1, max: 100_000 });
  check("REALTIME_TOOL_TOKEN_TTL_MS", config.realtimeToolTokenTtlMs, { min: 1_000, max: 86_400_000 });
  check("MIN_SESSION_ID_LENGTH", config.minSessionIdLength, { integer: true, min: 16, max: 128 });
  check("BROWSER_SESSION_TTL_MS", config.browserSessionTtlMs, { min: 60_000, max: 30 * 24 * 60 * 60 * 1000 });
  for (const [name, value] of [
    ["BILLING_SUCCESS_URL", config.billingSuccessUrl],
    ["BILLING_CANCEL_URL", config.billingCancelUrl],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", config.otelExporterEndpoint],
    ["ALERT_WEBHOOK_URL", config.alertWebhookUrl],
  ] as const) {
    if (!value) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        errors.push(`${name} must be an http(s) URL.`);
      }
    } catch {
      errors.push(`${name} must be a valid URL.`);
    }
  }
  const stripeConfigured = Boolean(config.stripeSecretKey);
  if (stripeConfigured) {
    if (!config.stripeWebhookSecret) {
      errors.push("STRIPE_WEBHOOK_SECRET is required when STRIPE_SECRET_KEY is set.");
    }
    if (!config.stripePricePro) {
      errors.push("STRIPE_PRICE_PRO is required when STRIPE_SECRET_KEY is set.");
    }
    if (!config.stripePriceEnterprise) {
      errors.push("STRIPE_PRICE_ENTERPRISE is required when STRIPE_SECRET_KEY is set.");
    }
  }
  if (config.stripeWebhookSecret && !config.stripeSecretKey) {
    errors.push("STRIPE_SECRET_KEY is required when STRIPE_WEBHOOK_SECRET is set.");
  }
  check("OTEL_EXPORTER_OTLP_TIMEOUT_MS", config.otelExporterTimeoutMs, { min: 100, max: 60_000 });
  check("ALERT_ERROR_RATE", config.alertErrorRateThreshold, { min: 0, max: 1 });
  check("ALERT_P95_MS", config.alertP95Ms, { min: 1, max: 600_000 });
  check("ALERT_MIN_TURNS", config.alertMinTurns, { integer: true, min: 1, max: 1_000_000 });
  check("ALERT_WEBHOOK_TIMEOUT_MS", config.alertWebhookTimeoutMs, { min: 100, max: 60_000 });

  return errors;
}
