import { createHmac, timingSafeEqual } from 'node:crypto';

function digest(secret: string, timestamp: number, body: string | Buffer): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
}

export function sign(secret: string, body: string | Buffer, timestamp = Date.now()): string {
  return `t=${timestamp},v1=${digest(secret, timestamp, body).toString('hex')}`;
}

export function verify(
  secret: string,
  body: string | Buffer,
  header: string | undefined,
  toleranceMs: number,
  now = Date.now(),
): boolean {
  const match = /^t=(\d{1,15}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(now - timestamp) > toleranceMs) return false;
  return timingSafeEqual(digest(secret, timestamp, body), Buffer.from(match[2]!, 'hex'));
}
