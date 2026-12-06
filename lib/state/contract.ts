export type StateBackendName = "memory" | "file" | "redis";

export interface StoredMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface StoredSession {
  messages: StoredMessage[];
  createdAt: number;
  lastAccessAt: number;
}

export interface StoredRateBucket {
  count: number;
  resetAt: number;
}

export interface StoredBudget {
  date: string;
  used: number;
}

export interface StoredRealtimeUsage {
  sessions: number;
  audioSeconds: number;
  outputTokens: number;
  updatedAt: string;
  /** Hash of the one-time Realtime tool token; scoped to this session. */
  toolTokenHash?: string;
  toolTokenExpiresAt?: string;
}

export type AccountPlan = "free" | "pro" | "enterprise";
export type AccountRole = "user" | "admin";
export type AccountStatus = "active" | "disabled";

export interface StoredAccount {
  id: string;
  name: string;
  email: string;
  keyHash: string;
  plan: AccountPlan;
  role: AccountRole;
  status: AccountStatus;
  createdAt: string;
}

export interface StoredUsage {
  accountId: string;
  date: string;
  requests: number;
  audioSeconds: number;
  outputTokens: number;
  costMicros: number;
  updatedAt: string;
}

export interface StoredAppointment {
  id: string;
  confirmationCode: string;
  sessionId: string;
  startsAt: string;
  endsAt: string;
  email?: string;
  name?: string;
  phone?: string;
  service?: string;
  notes?: string;
  status: "confirmed" | "cancelled";
  createdAt: string;
  source: "sse" | "realtime" | "system";
  createdBy: "sse" | "realtime" | "system";
  confirmedAt: string;
  cancelledAt?: string;
  cancelledBy?: "sse" | "realtime" | "system";
  reminderAt?: string;
  reminderSentAt?: string;
}

export interface StoredWorkflow {
  sessionId: string;
  stage: "idle" | "collecting" | "awaiting_confirmation" | "confirmed" | "handed_off";
  draft: {
    startsAt?: string;
    email?: string;
    name?: string;
    phone?: string;
    service?: string;
    notes?: string;
  };
  appointmentId?: string;
  handoffReason?: string;
  confirmationTokenHash?: string;
  confirmationExpiresAt?: string;
  updatedAt: string;
}

export interface StoredShare {
  token: string;
  sessionId: string;
  summary: string;
  transcript: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
}

/**
 * The full shared-state document. Everything that must hold across instances
 * lives here so memory/file/redis backends enforce the same semantics.
 */
export interface StateDocument {
  rate: Record<string, StoredRateBucket>;
  rateOperations: number;
  budget: StoredBudget;
  sessions: Record<string, StoredSession>;
  sessionAccessCount: number;
  realtime: Record<string, StoredRealtimeUsage>;
  accounts: Record<string, StoredAccount>;
  usage: Record<string, StoredUsage>;
  workflows: Record<string, StoredWorkflow>;
  appointments: StoredAppointment[];
  shares: Record<string, StoredShare>;
  counters: Record<string, number>;
  samples: Record<string, number[]>;
}

export type StateSection = keyof StateDocument;

export interface StateBackend {
  readonly name: StateBackendName;
  /** Reads an isolated snapshot or projection without taking a write lock. */
  read<T>(select: (document: Readonly<StateDocument>) => T): Promise<T>;
  /**
   * Atomically mutates and persists the document. Must not be reentered.
   * Remote adapters await the mutator before saving, so async work inside it
   * is part of the critical section.
   */
  write<T>(mutate: (document: StateDocument) => T | Promise<T>): Promise<Awaited<T>>;
  /** Clears one section, or the whole document when no section is given. */
  reset(section?: StateSection): Promise<void>;
  /**
   * Liveness of the backing store. Readiness may use this to fail closed when
   * the configured backend cannot serve traffic.
   */
  health(): Promise<void>;
  /**
   * Executes `task` while holding a named cross-instance lock. The task must
   * not reenter the same lock. Implementations own their lock strategy.
   */
  withLock<T>(key: string, task: () => Promise<T>): Promise<T>;
}

function dictionary<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Creates a normalized, empty document with null-prototype maps. */
export function emptyState(): StateDocument {
  return {
    rate: dictionary<StoredRateBucket>(),
    rateOperations: 0,
    budget: { date: "", used: 0 },
    sessions: dictionary<StoredSession>(),
    sessionAccessCount: 0,
    realtime: dictionary<StoredRealtimeUsage>(),
    accounts: dictionary<StoredAccount>(),
    usage: dictionary<StoredUsage>(),
    workflows: dictionary<StoredWorkflow>(),
    appointments: [],
    shares: dictionary<StoredShare>(),
    counters: dictionary<number>(),
    samples: dictionary<number[]>(),
  };
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Rebuilds a trusted document from untrusted JSON. Corrupt files throw so a
 * broken shared store fails closed instead of silently dropping hard caps.
 */
export function normalizeState(raw: unknown): StateDocument {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Shared state file must contain a JSON object.");
  }
  const source = raw as Record<string, unknown>;
  const state = emptyState();

  const rate = source.rate;
  if (typeof rate === "object" && rate !== null && !Array.isArray(rate)) {
    for (const [key, value] of Object.entries(rate)) {
      const bucket = value as Record<string, unknown> | null;
      if (bucket && typeof bucket === "object") {
        state.rate[key] = {
          count: Math.max(0, finite(bucket.count)),
          resetAt: finite(bucket.resetAt),
        };
      }
    }
  }
  state.rateOperations = Math.max(0, Math.floor(finite(source.rateOperations)));

  const budget = source.budget as Record<string, unknown> | undefined;
  state.budget = {
    date: typeof budget?.date === "string" ? budget.date : "",
    used: Math.max(0, finite(budget?.used)),
  };

  const sessions = source.sessions;
  if (typeof sessions === "object" && sessions !== null && !Array.isArray(sessions)) {
    for (const [key, value] of Object.entries(sessions)) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object" || !Array.isArray(record.messages)) {
        continue;
      }
      const messages: StoredMessage[] = [];
      for (const item of record.messages) {
        const message = item as Record<string, unknown> | null;
        if (
          message &&
          typeof message === "object" &&
          (message.role === "system" ||
            message.role === "user" ||
            message.role === "assistant") &&
          typeof message.content === "string"
        ) {
          messages.push({ role: message.role, content: message.content });
        }
      }
      state.sessions[key] = {
        messages,
        createdAt: finite(record.createdAt),
        lastAccessAt: finite(record.lastAccessAt),
      };
    }
  }
  state.sessionAccessCount = Math.max(
    0,
    Math.floor(finite(source.sessionAccessCount)),
  );

  const realtime = source.realtime;
  if (typeof realtime === "object" && realtime !== null && !Array.isArray(realtime)) {
    for (const [key, value] of Object.entries(realtime)) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      state.realtime[key] = {
        sessions: Math.max(0, finite(record.sessions)),
        audioSeconds: Math.max(0, finite(record.audioSeconds)),
        outputTokens: Math.max(0, finite(record.outputTokens)),
        updatedAt:
          typeof record.updatedAt === "string"
            ? record.updatedAt
            : new Date(0).toISOString(),
        ...(typeof record.toolTokenHash === "string"
          ? { toolTokenHash: record.toolTokenHash }
          : {}),
        ...(typeof record.toolTokenExpiresAt === "string"
          ? { toolTokenExpiresAt: record.toolTokenExpiresAt }
          : {}),
      };
    }
  }

  const accounts = source.accounts;
  if (typeof accounts === "object" && accounts !== null && !Array.isArray(accounts)) {
    for (const [key, value] of Object.entries(accounts)) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      const plan = record.plan;
      const role = record.role;
      const status = record.status;
      if (
        typeof record.id !== "string" ||
        typeof record.name !== "string" ||
        typeof record.keyHash !== "string" ||
        (plan !== "free" && plan !== "pro" && plan !== "enterprise") ||
        (role !== "user" && role !== "admin") ||
        (status !== "active" && status !== "disabled")
      ) {
        continue;
      }
      state.accounts[key] = {
        id: record.id,
        name: record.name,
        email: typeof record.email === "string" ? record.email : "",
        keyHash: record.keyHash,
        plan,
        role,
        status,
        createdAt:
          typeof record.createdAt === "string"
            ? record.createdAt
            : new Date(0).toISOString(),
      };
    }
  }

  const usage = source.usage;
  if (typeof usage === "object" && usage !== null && !Array.isArray(usage)) {
    for (const [key, value] of Object.entries(usage)) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      if (typeof record.accountId !== "string" || typeof record.date !== "string") {
        continue;
      }
      state.usage[key] = {
        accountId: record.accountId,
        date: record.date,
        requests: Math.max(0, Math.floor(finite(record.requests))),
        audioSeconds: Math.max(0, finite(record.audioSeconds)),
        outputTokens: Math.max(0, Math.floor(finite(record.outputTokens))),
        costMicros: Math.max(0, Math.floor(finite(record.costMicros))),
        updatedAt:
          typeof record.updatedAt === "string"
            ? record.updatedAt
            : new Date(0).toISOString(),
      };
    }
  }

  const counters = source.counters;
  if (typeof counters === "object" && counters !== null && !Array.isArray(counters)) {
    for (const [key, value] of Object.entries(counters)) {
      state.counters[key] = Math.max(0, finite(value));
    }
  }

  const workflows = source.workflows;
  if (typeof workflows === "object" && workflows !== null && !Array.isArray(workflows)) {
    for (const [key, value] of Object.entries(workflows)) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      const stage = record.stage;
      if (
        typeof record.sessionId !== "string" ||
        (stage !== "idle" && stage !== "collecting" && stage !== "awaiting_confirmation" && stage !== "confirmed" && stage !== "handed_off")
      ) continue;
      const draftRaw = (record.draft && typeof record.draft === "object") ? (record.draft as Record<string, unknown>) : {};
      state.workflows[key] = {
        sessionId: record.sessionId,
        stage,
        draft: {
          ...(typeof draftRaw.startsAt === "string" ? { startsAt: draftRaw.startsAt } : {}),
          ...(typeof draftRaw.email === "string" ? { email: draftRaw.email } : {}),
          ...(typeof draftRaw.name === "string" ? { name: draftRaw.name } : {}),
          ...(typeof draftRaw.phone === "string" ? { phone: draftRaw.phone } : {}),
          ...(typeof draftRaw.service === "string" ? { service: draftRaw.service } : {}),
          ...(typeof draftRaw.notes === "string" ? { notes: draftRaw.notes } : {}),
        },
        ...(typeof record.appointmentId === "string" ? { appointmentId: record.appointmentId } : {}),
        ...(typeof record.handoffReason === "string" ? { handoffReason: record.handoffReason } : {}),
        ...(typeof record.confirmationTokenHash === "string" ? { confirmationTokenHash: record.confirmationTokenHash } : {}),
        ...(typeof record.confirmationExpiresAt === "string" ? { confirmationExpiresAt: record.confirmationExpiresAt } : {}),
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
      };
    }
  }

  if (Array.isArray(source.appointments)) {
    for (const value of source.appointments) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      const status = record.status;
      const sourceName = record.source;
      const createdBy = record.createdBy;
      if (
        typeof record.id !== "string" ||
        typeof record.confirmationCode !== "string" ||
        typeof record.sessionId !== "string" ||
        typeof record.startsAt !== "string" ||
        typeof record.endsAt !== "string" ||
        (status !== "confirmed" && status !== "cancelled") ||
        (sourceName !== "sse" && sourceName !== "realtime" && sourceName !== "system") ||
        (createdBy !== "sse" && createdBy !== "realtime" && createdBy !== "system")
      ) continue;
      state.appointments.push({
        id: record.id,
        confirmationCode: record.confirmationCode,
        sessionId: record.sessionId,
        startsAt: record.startsAt,
        endsAt: record.endsAt,
        ...(typeof record.email === "string" ? { email: record.email } : {}),
        ...(typeof record.name === "string" ? { name: record.name } : {}),
        ...(typeof record.phone === "string" ? { phone: record.phone } : {}),
        ...(typeof record.service === "string" ? { service: record.service } : {}),
        ...(typeof record.notes === "string" ? { notes: record.notes } : {}),
        status,
        createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
        source: sourceName,
        createdBy,
        confirmedAt: typeof record.confirmedAt === "string" ? record.confirmedAt : typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
        ...(typeof record.cancelledAt === "string" ? { cancelledAt: record.cancelledAt } : {}),
        ...(record.cancelledBy === "sse" || record.cancelledBy === "realtime" || record.cancelledBy === "system" ? { cancelledBy: record.cancelledBy } : {}),
        ...(typeof record.reminderAt === "string" ? { reminderAt: record.reminderAt } : {}),
        ...(typeof record.reminderSentAt === "string" ? { reminderSentAt: record.reminderSentAt } : {}),
      });
    }
  }

  const shares = source.shares;
  if (typeof shares === "object" && shares !== null && !Array.isArray(shares)) {
    for (const [key, value] of Object.entries(shares)) {
      const record = value as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      if (
        typeof record.token !== "string" ||
        typeof record.sessionId !== "string" ||
        typeof record.summary !== "string" ||
        typeof record.transcript !== "string"
      ) continue;
      state.shares[key] = {
        token: record.token,
        sessionId: record.sessionId,
        summary: record.summary,
        transcript: record.transcript,
        createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
        expiresAt: typeof record.expiresAt === "string" ? record.expiresAt : new Date(0).toISOString(),
        ...(typeof record.revokedAt === "string" ? { revokedAt: record.revokedAt } : {}),
      };
    }
  }

  const samples = source.samples;
  if (typeof samples === "object" && samples !== null && !Array.isArray(samples)) {
    for (const [key, value] of Object.entries(samples)) {
      if (!Array.isArray(value)) continue;
      state.samples[key] = value.filter(
        (item): item is number => typeof item === "number" && Number.isFinite(item),
      );
    }
  }

  return state;
}
