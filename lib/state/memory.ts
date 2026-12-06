import { emptyState, type StateBackend, type StateDocument } from "./contract";

const locks = new Map<string, Promise<void>>();

/**
 * Default single-process backend. The document is kept in memory, so all
 * callers in this process see the same caps without any disk I/O.
 */
export function createMemoryStateBackend(): StateBackend {
  let document = emptyState();

  return {
    name: "memory",
    async read(select) {
      return select(document);
    },
    async write<T>(
      mutate: (document: StateDocument) => T | Promise<T>,
    ): Promise<Awaited<T>> {
      return await mutate(document);
    },
    async reset(section) {
      const fresh = emptyState();
      if (!section) {
        document = fresh;
        return;
      }
      (document as unknown as Record<string, unknown>)[section] = fresh[section];
    },
    async health() {},
    async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => gate);
      locks.set(key, tail.then(
        () => undefined,
        () => undefined,
      ));
      await previous;
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
