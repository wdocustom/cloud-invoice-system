import { test } from "node:test";
import assert from "node:assert/strict";
import { paymentLedger, paymentMethodLabel, paymentTargets, recordManualPayment, removeManualPayment } from "./manual-payments";
import { changeOrderChargeFor, contractChargeFor, settledTotal } from "./stripe-payments";

const NOW = new Date("2026-06-10T15:00:00Z");
const contract: Record<string, any> = {
  id: "c1",
  status: "approved",
  amount: 10000,
  deposit_percentage: 40,
  payment_phases: [
    { name: "Deposit", percentage: 40 },
    { name: "Rough-in", percentage: 30 },
    { name: "Completion", percentage: 30 },
  ],
  current_phase_index: 0,
  deposit_cleared: false,
  payment_history: [],
};
const check = { amount: 4000, method: "check", reference: "1042", received_on: "2026-06-09", phase_index: 0 };

let n = 0;
function record(row: Record<string, any>, input: Record<string, unknown>) {
  const r = recordManualPayment(row, { ...check, ...input }, `p${++n}`, NOW);
  if ("error" in r) throw new Error(r.error);
  return { ...row, ...r.update } as Record<string, any>;
}
function remove(row: Record<string, any>, id: string) {
  const r = removeManualPayment(row, id);
  if ("error" in r) throw new Error(r.error);
  return { ...row, ...r.update } as Record<string, any>;
}
const refusal = (row: Record<string, any>, input: Record<string, unknown>) => {
  const r = recordManualPayment(row, { ...check, ...input }, "x", NOW);
  return "error" in r ? r.status : null;
};

test("a full deposit check clears the deposit and opens the next draw", () => {
  const row = record(contract, {});
  assert.equal(row.deposit_cleared, true);
  assert.equal(row.current_phase_index, 1);
  assert.equal(settledTotal(row.payment_history), 4000);
  assert.equal(paymentMethodLabel(row.payment_history[0]), "Check #1042");
});

test("a part payment stays due, and checkout charges only the rest", () => {
  let row = record(contract, { amount: 1500 });
  assert.equal(row.deposit_cleared, false);
  assert.equal(contractChargeFor(row, 0), 2500);
  row = record(row, { amount: 2500, method: "cash" });
  assert.equal(row.deposit_cleared, true);
});

test("a short payment can still be marked paid in full", () => {
  assert.equal(record(contract, { amount: 3999, mark_paid: true }).deposit_cleared, true);
});

test("Stripe payments don't reduce the charge on a reopened deposit", () => {
  const row = { ...contract, payment_history: [{ stripe_session_id: "s", amount: 500, phase_index: 0, status: "paid" }] };
  assert.equal(contractChargeFor(row, 0), 4000);
});

test("bad input is refused", () => {
  assert.equal(refusal(contract, { amount: 0 }), 400);
  assert.equal(refusal(contract, { amount: -5 }), 400);
  assert.equal(refusal(contract, { method: "iou" }), 400);
  assert.equal(refusal(contract, { received_on: "2026-02-31" }), 400);
  assert.equal(refusal(contract, { received_on: "2026-07-01" }), 400);
  assert.equal(refusal(contract, { phase_index: undefined }), 400);
  assert.equal(refusal(contract, { phase_index: 9 }), 400);
  assert.equal(refusal(contract, { phase_index: 1 }), 409);
  assert.equal(refusal({ ...contract, status: "sent" }, {}), 409);
  assert.equal(refusal({ ...contract, payment_history: [{ amount: 1, phase_index: 0, status: "processing" }] }, {}), 409);
});

test("removing the payment that closed a phase reopens it", () => {
  const paid = record(contract, {});
  const row = remove(paid, paid.payment_history[0].id);
  assert.equal(row.deposit_cleared, false);
  assert.equal(row.current_phase_index, 0);
  assert.deepEqual(row.payment_history, []);
});

test("removing an old payment never un-pays later draws", () => {
  let row = record(contract, {});
  const depositId = row.payment_history[0].id;
  row = record(row, { amount: 3000, phase_index: 1 });
  assert.equal(row.current_phase_index, 2);
  row = remove(row, depositId);
  assert.equal(row.deposit_cleared, true);
  assert.equal(row.current_phase_index, 2);
});

test("a deposit only switched to paid can be backfilled, and undone without unpaying it", () => {
  const switched = { ...contract, deposit_cleared: true };
  assert.equal(paymentTargets(switched)[0].outstanding, 4000);
  const row = record(switched, {});
  assert.equal(row.current_phase_index, 1);
  assert.equal(paymentTargets(row)[0].outstanding, 0);
  assert.equal(remove(row, row.payment_history[0].id).deposit_cleared, true);
});

test("Stripe payments can't be removed by hand", () => {
  const r = removeManualPayment({ ...contract, payment_history: [{ stripe_session_id: "s", amount: 1 }] }, undefined);
  assert.ok("error" in r);
});

test("change orders are paid on their own row and count in the ledger", () => {
  const co = { id: "co1", parent_id: "c1", status: "approved", amount: 800, proposal_number: "PRO-1-CO1" };
  const part = record(co, { amount: 300 });
  assert.equal(changeOrderChargeFor(part), 500);
  assert.ok(!part.deposit_cleared);
  const paid = record(part, { amount: 500 });
  assert.equal(paid.deposit_cleared, true);
  const ledger = paymentLedger(record(contract, {}), [paid]);
  assert.equal(settledTotal(ledger), 4800);
  assert.equal(ledger.filter((p) => p.change_order_id === "co1").length, 2);
  assert.equal(remove(paid, paid.payment_history[1].id).deposit_cleared, false);
});

test("only draws up to the one due, and signed change orders, can be paid", () => {
  const keys = (c: any, cos: any[] = []) => paymentTargets(c, cos).map((t) => t.key);
  assert.deepEqual(keys(contract), ["phase:0"]);
  assert.deepEqual(keys(record(contract, {}), [{ id: "a", status: "approved", amount: 5 }, { id: "b", status: "pending", amount: 5 }]), ["phase:0", "phase:1", "co:a"]);
  assert.deepEqual(keys({ ...contract, status: "sent" }), []);
});
