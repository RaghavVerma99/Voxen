import { randomUUID } from "node:crypto";
import { jsonOk } from "@/lib/http";

/**
 * Mints a server-owned session id. Clients may still provide their own id
 * (subject to validation), but this endpoint gives a safe default.
 */
export async function POST() {
  const requestId = randomUUID();
  return jsonOk({ session_id: randomUUID() }, requestId, 201);
}
