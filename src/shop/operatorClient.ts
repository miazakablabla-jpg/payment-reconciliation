import type { OperatorPayment, PaymentPage, Simulation } from '../shared/operatorTypes.ts';
import { describeError } from '../shared/errors.ts';

export interface CreatePaymentInput {
  reference: string;
  amount: number;
  currency: string;
  simulation?: Partial<Simulation>;
}

export interface OperatorClient {
  createPayment(input: CreatePaymentInput): Promise<OperatorPayment>;
  listPayments(query: { updatedAfter?: string; cursor?: string; limit: number }): Promise<PaymentPage>;
  findByReferences(references: string[]): Promise<OperatorPayment[]>;
  resend(reference: string): Promise<void>;
}

export class OperatorUnavailable extends Error {}

export function createOperatorClient(baseUrl: string, apiKey: string, timeoutMs = 5_000): OperatorClient {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    let payload: unknown;
    try {
      response = await fetch(new URL(path, baseUrl), {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      payload = await response.json();
    } catch (error) {
      throw new OperatorUnavailable(`Operator request failed: ${describeError(error)}`);
    }
    if (!response.ok) throw new OperatorUnavailable(`Operator responded with HTTP ${response.status}`);
    return payload as T;
  }

  return {
    createPayment: (input) => call('POST', '/v1/payments', input),
    listPayments: ({ updatedAfter, cursor, limit }) => {
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor) query.set('cursor', cursor);
      else if (updatedAfter) query.set('updated_after', updatedAfter);
      return call('GET', `/v1/payments?${query}`);
    },
    findByReferences: async (references) => {
      const query = new URLSearchParams({ references: references.join(',') });
      return (await call<PaymentPage>('GET', `/v1/payments?${query}`)).data;
    },
    resend: async (reference) => {
      await call('POST', `/mock/payments/${encodeURIComponent(reference)}/resend`);
    },
  };
}
