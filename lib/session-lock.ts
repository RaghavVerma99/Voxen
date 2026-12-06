import { stateBackend } from "./state";

/**
 * Serializes work per session. Two tabs (or a retried request) sharing one
 * session id must not interleave history reads and commits, otherwise turns
 * can be duplicated, reordered, or built from a stale snapshot.
 *
 * The shared state backend owns the lock so that a multi-instance deployment
 * serializes against the same store; the memory backend keeps the same
 * in-process semantics for local development.
 */
export async function withSessionLock<T>(
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  return stateBackend().withLock(`session:${sessionId}`, task);
}
