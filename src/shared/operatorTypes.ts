export type PaymentStatus = 'pending' | 'succeeded' | 'failed';
export type Outcome = 'succeeded' | 'failed';
export type Delivery = 'normal' | 'lost' | 'delayed' | 'duplicate';

export interface OperatorPayment {
  id: string;
  reference: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface OperatorEvent {
  id: string;
  type: 'payment.succeeded' | 'payment.failed';
  created_at: string;
  data: OperatorPayment;
}

export interface Simulation {
  outcome: Outcome;
  delivery: Delivery;
  delayMs: number;
}

export interface PaymentPage {
  data: OperatorPayment[];
  next_cursor: string | null;
}
