import { config } from "../config";
import type { StateBackend } from "./contract";
import { createFileStateBackend } from "./file";
import { createMemoryStateBackend } from "./memory";
import { createRedisStateBackend } from "./redis";

export type {
  AccountPlan,
  AccountRole,
  AccountStatus,
  StateBackend,
  StateBackendName,
  StateDocument,
  StateSection,
  StoredAccount,
  StoredAppointment,
  StoredBudget,
  StoredHandoff,
  StoredInvoice,
  StoredMessage,
  StoredPaymentEvent,
  StoredRateBucket,
  StoredRealtimeIp,
  StoredRealtimeReservation,
  StoredRealtimeUsage,
  StoredSession,
  StoredShare,
  StoredSubscription,
  StoredUsage,
  StoredWorkflow,
} from "./contract";
export { createFileStateBackend } from "./file";
export { createMemoryStateBackend } from "./memory";
export {
  createRedisStateBackend,
  RELEASE_LOCK_SCRIPT,
  RENEW_LOCK_SCRIPT,
  type RedisStateBackend,
  type RedisStateBackendOptions,
  type RedisStateClient,
  type RedisSetOptions,
} from "./redis";

let current: StateBackend | null = null;

function create(): StateBackend {
  if (config.stateBackend === "redis") return createRedisStateBackend();
  return config.stateBackend === "file"
    ? createFileStateBackend()
    : createMemoryStateBackend();
}

/** Returns the process-wide backend, creating it lazily after config is set. */
export function stateBackend(): StateBackend {
  current ??= create();
  return current;
}

/** Forces backend re-selection, mainly for tests that override config. */
export function resetStateBackend(): void {
  current = null;
}

/** Installs an explicit backend for contract tests. */
export function useStateBackendForTests(backend: StateBackend): void {
  current = backend;
}
