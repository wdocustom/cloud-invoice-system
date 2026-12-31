/**
 * Payments received outside Stripe — checks, cash, Zelle — recorded by hand in
 * the workspace.
 *
 * They live in the same `payment_history` as Stripe payments, on the contract or
 * on the change order they pay for, so every balance counts them. A hand-entered
 * record is the one that carries an `id`; only those can be removed here. Stripe
 * records belong to the webhook.
 */
import { toNum } from "./utils";
import { roundCents } from "./payment-schedule";
import {
  changeOrderChargeFor,
  contractChargeFor,
  isSettled,
  processingPaymentFor,
  settlementUpdate,
  type PaymentRecord,
} from "./stripe-payments";

export const PAYMENT_METHODS = [
  { value: "check", label: "Check" },
  { value: "cash", label: "Cash" },
  { value: "zelle", label: "Zelle" },
  { value: "venmo", label: "Venmo" },
  { value: "bank_transfer", label: "Bank transfer" },
  { value: "card", label: "Card (in person)" },
  { value: "other", label: "Other" },
] as const;

const MAX_REFERENCE_LENGTH = 80;

/** "Check #1042", "Cash", or "Online" for a Stripe payment. */
export function paymentMethodLabel(record: PaymentRecord | null | undefined): string {
  if (!record?.method) return "Online";
  const label = PAYMENT_METHODS.find((m) => m.value === record.method)?.label ?? "Other";
  if (!record.reference) return label;
  return record.method === "check" ? `${label} #${record.reference.replace(/^#/, "")}` : `${label} · ${record.reference}`;
}

/** The draw money is currently due on. Anything after it isn't payable yet. */
export function activePhaseOf(invoice: Record<string, any>): number {
  return invoice?.deposit_cleared ? Math.max(1, toNum(invoice.current_phase_index)) : 0;
}

export function phaseLabel(invoice: Record<string, any> | null | undefined, index: number): string {
  if (index === 0) return "Deposit";
  return invoice?.payment_phases?.[index]?.name || `Phase ${index + 1} Draw`;
}

export interface PaymentTargetOption {
  /** "phase:1" or "co:<id>". */
  key: string;
  label: string;
  /** What's still owed on it; 0 once it's paid and accounted for. */
  outstanding: number;
  paid: boolean;
}

/**
 * What a payment can be recorded against: every draw up to the one now due, and
 * signed change orders. Paid ones stay listed so money taken before this existed
 * (a deposit only ever flipped to "paid") can still be entered.
 */
export function paymentTargets(
  contract: Record<string, any> | null | undefined,
  changeOrders: Record<string, any>[] = []
): PaymentTargetOption[] {
  if (contract?.status !== "approved") return [];
  const settledIn = (history: unknown, match: (p: any) => boolean) =>
    Array.isArray(history) && history.some((p) => isSettled(p) && match(p));

  const active = activePhaseOf(contract);
  const phaseCount = Math.max(1, contract.payment_phases?.length || 0);
  const targets: PaymentTargetOption[] = [];
  for (let i = 0; i < phaseCount && i <= active; i++) {
    const paid = i < active;
    const accounted = paid && settledIn(contract.payment_history, (p) => toNum(p.phase_index) === i);
    targets.push({
      key: `phase:${i}`,
      label: phaseLabel(contract, i),
      outstanding: accounted ? 0 : contractChargeFor(contract, i),
      paid,
    });
  }
  for (const co of changeOrders) {
    if (co?.status !== "approved" || toNum(co.amount) <= 0) continue;
    const paid = !!co.deposit_cleared;
    const accounted = paid && settledIn(co.payment_history, () => true);
    targets.push({
      key: `co:${co.id}`,
      label: `Change Order ${co.proposal_number || ""}`.trim(),
      outstanding: accounted ? 0 : changeOrderChargeFor(co),
      paid,
    });
  }
  return targets;
}

export type LedgerEntry = PaymentRecord & { label: string; change_order_id?: string };

/** Every payment on the job, change orders included, oldest first. */
export function paymentLedger(
  contract: Record<string, any> | null | undefined,
  changeOrders: Record<string, any>[] = []
): LedgerEntry[] {
  const list = (row: any): PaymentRecord[] => (Array.isArray(row?.payment_history) ? row.payment_history : []);
  const entries: LedgerEntry[] = [
    ...list(contract).map((p) => ({ ...p, label: phaseLabel(contract, toNum(p.phase_index)) })),
    ...changeOrders.flatMap((co) =>
      list(co).map((p) => ({
        ...p,
        label: `Change Order ${co.proposal_number || ""}`.trim(),
        change_order_id: co.id as string,
      }))
    ),
  ];
  const time = (p: PaymentRecord) => new Date(p.paid_at || 0).getTime() || 0;
  return entries.sort((a, b) => time(a) - time(b));
}

export interface ManualPaymentInput {
  amount: unknown;
  method: unknown;
  reference?: unknown;
  /** YYYY-MM-DD */
  received_on: unknown;
  phase_index?: unknown;
  /** Close it out even though the amount is short of what's owed. */
  mark_paid?: unknown;
}

type Refusal = { status: number; error: string };
type Change = { update: Record<string, unknown>; record: PaymentRecord };

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * The write that records a payment on `row` (the contract, or a change order).
 * `id` and `now` are passed in so this stays pure.
 */
export function recordManualPayment(
  row: Record<string, any>,
  input: ManualPaymentInput,
  id: string,
  now: Date
): Change | Refusal {
  const isChangeOrder = !!row.parent_id;
  if (row.status !== "approved") {
    return { status: 409, error: "Payments can be recorded once this has been signed." };
  }

  const amount = roundCents(input.amount);
  if (!(amount > 0)) return { status: 400, error: "Enter the amount received." };
  const method = PAYMENT_METHODS.find((m) => m.value === input.method)?.value;
  if (!method) return { status: 400, error: "Choose how the payment was made." };

  const receivedOn = String(input.received_on ?? "");
  if (!isCalendarDate(receivedOn)) return { status: 400, error: "Enter the date the payment was received." };
  // Noon UTC is the same calendar day everywhere in the US.
  const paidAt = `${receivedOn}T12:00:00.000Z`;
  // A day of slack: "today" in Omaha and in UTC aren't always the same date.
  if (new Date(paidAt).getTime() > now.getTime() + 86_400_000) {
    return { status: 400, error: "The received date is in the future." };
  }

  const phaseIndex = isChangeOrder ? 0 : Number(input.phase_index);
  if (!isChangeOrder) {
    const phaseCount = Math.max(1, row.payment_phases?.length || 0);
    if (!Number.isInteger(phaseIndex) || phaseIndex < 0 || phaseIndex >= phaseCount) {
      return { status: 400, error: "Choose what this payment is for." };
    }
    if (phaseIndex > activePhaseOf(row)) {
      return { status: 409, error: "An earlier payment is still open. Record that one first." };
    }
  }
  if (processingPaymentFor(row.payment_history, isChangeOrder ? undefined : phaseIndex)) {
    return { status: 409, error: "A bank payment for this is already processing." };
  }

  const outstanding = isChangeOrder ? changeOrderChargeFor(row) : contractChargeFor(row, phaseIndex);
  const covers = amount >= outstanding || input.mark_paid === true;
  const alreadyPaid = isChangeOrder ? !!row.deposit_cleared : phaseIndex < activePhaseOf(row);
  const reference = String(input.reference ?? "").trim().slice(0, MAX_REFERENCE_LENGTH);

  const record: PaymentRecord = {
    id,
    method,
    ...(reference ? { reference } : {}),
    amount,
    ...(isChangeOrder ? {} : { phase_index: phaseIndex }),
    status: "paid",
    paid_at: paidAt,
    settled_at: paidAt,
    recorded_at: now.toISOString(),
    ...(covers && !alreadyPaid ? { closed: true } : {}),
  };
  const history = Array.isArray(row.payment_history) ? row.payment_history : [];
  return {
    record,
    update: {
      payment_history: [...history, record],
      ...(covers ? (isChangeOrder ? { deposit_cleared: true } : settlementUpdate(row, phaseIndex)) : {}),
    },
  };
}

/**
 * The write that takes a hand-entered payment back off.
 *
 * If a hand-entered payment is what marked it paid and it's now short, it goes
 * back to due — unless the job has moved on to later draws, which reopening
 * would un-pay. Then only the balance changes.
 */
export function removeManualPayment(row: Record<string, any>, paymentId: unknown): Change | Refusal {
  const history: PaymentRecord[] = Array.isArray(row.payment_history) ? row.payment_history : [];
  const record = typeof paymentId === "string" && paymentId ? history.find((p) => p?.id === paymentId) : undefined;
  if (!record) return { status: 404, error: "Payment not found. Online payments are managed in Stripe." };

  const isChangeOrder = !!row.parent_id;
  const phaseIndex = toNum(record.phase_index);
  const remaining = history.filter((p) => p !== record);
  const next = { ...row, payment_history: remaining };
  const update: Record<string, unknown> = { payment_history: remaining };

  const closedByHand = history.some((p) => p?.closed && (isChangeOrder || toNum(p.phase_index) === phaseIndex));
  const short = (isChangeOrder ? changeOrderChargeFor(next) : contractChargeFor(next, phaseIndex)) > 0;
  if (closedByHand && short) {
    if (isChangeOrder) {
      update.deposit_cleared = false;
    } else if (activePhaseOf(row) === phaseIndex + 1) {
      update.current_phase_index = phaseIndex;
      if (phaseIndex === 0) update.deposit_cleared = false;
    }
  }
  return { record, update };
}
