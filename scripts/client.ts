import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const SHOP_URL = process.env.SHOP_URL ?? 'http://localhost:3000';

export interface Overview {
  customer: { id: string; name: string; balance: number };
  operations: { id: string; kind: string; status: string; resolved_by: string | null }[];
}

export async function api<T>(
  path: string,
  body?: unknown,
  key: string = randomUUID(),
): Promise<{ status: number; data: T }> {
  const response = await fetch(`${SHOP_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json()) as T };
}

export async function until(check: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(100);
  }
  return false;
}
