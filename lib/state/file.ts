import { randomUUID } from "node:crypto";
import { mkdir, access, readFile, rm, stat, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { config } from "../config";
import {
  emptyState,
  normalizeState,
  type StateBackend,
  type StateDocument,
} from "./contract";
import { constants } from "node:fs";

const sleepMs = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function lockDirFor(filePath: string, key: string): string {
  return `${filePath}.${key}.lock`;
}

/**
 * A directory is our cross-process mutex: mkdir is atomic on every supported
 * platform. A stale lock is reclaimable after a crash, and a timeout keeps a
 * hung writer from blocking requests forever.
 *
 * All filesystem work is async so a lock wait never blocks the Node event loop.
 */
export function createFileStateBackend(
  filePath = config.stateStorePath,
): StateBackend {
  const lockTimeoutMs = Math.max(0, config.stateLockTimeoutMs);
  const lockStaleMs = Math.max(0, config.stateLockStaleMs);
  const locks = new Map<string, { owner: number; acquiredAt: number }>();

  async function acquire(key: string): Promise<void> {
    const existing = locks.get(key);
    if (existing) {
      throw new Error("Reentrant shared-state write detected.");
    }
    const lockPath = lockDirFor(filePath, key);
    const deadline = Date.now() + lockTimeoutMs;
    while (true) {
      try {
        await mkdir(lockPath);
        await writeFile(`${lockPath}/owner`, String(process.pid));
        locks.set(key, { owner: process.pid, acquiredAt: Date.now() });
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw error;

        try {
          const age = Date.now() - (await stat(lockPath)).mtimeMs;
          if (age > lockStaleMs) {
            await rm(lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          // The lock vanished between mkdir and stat; retry immediately.
        }

        if (Date.now() >= deadline) {
          throw new Error("Timed out acquiring the shared state lock.");
        }
        await sleepMs(5);
      }
    }
  }

  async function release(key: string): Promise<void> {
    const existing = locks.get(key);
    if (!existing || existing.owner !== process.pid) return;
    locks.delete(key);
    await rm(lockDirFor(filePath, key), { recursive: true, force: true });
  }

  async function load(): Promise<StateDocument> {
    try {
      const raw = await readFile(filePath, "utf8");
      return normalizeState(JSON.parse(raw) as unknown);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyState();
      }
      throw error;
    }
  }

  async function save(document: StateDocument): Promise<void> {
    const target = filePath;
    await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(document)}`, "utf8");
    await rename(temporary, target);
  }

  async function write<T>(
    mutate: (document: StateDocument) => T | Promise<T>,
  ): Promise<Awaited<T>> {
    await acquire("state");
    try {
      const document = await load();
      const result = await mutate(document);
      await save(document);
      return result;
    } finally {
      await release("state");
    }
  }

  return {
    name: "file",
    async read<T>(select: (document: StateDocument) => T): Promise<T> {
      const document = await load();
      return select(document);
    },
    write,
    async reset(section) {
      await write((document) => {
        const fresh = emptyState();
        if (!section) {
          for (const key of Object.keys(document) as Array<keyof StateDocument>) {
            delete document[key];
          }
          Object.assign(document, fresh);
          return;
        }
        (document as unknown as Record<string, unknown>)[section] = fresh[section];
      });
    },
    async health() {
      const directory = dirname(filePath);
      await mkdir(directory, { recursive: true });
      await access(directory, constants.W_OK);
    },
    async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
      await acquire(key);
      try {
        return await task();
      } finally {
        await release(key);
      }
    },
  };
}
