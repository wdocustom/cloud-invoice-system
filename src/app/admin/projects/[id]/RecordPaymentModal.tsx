"use client";
import { useState } from "react";
import { PAYMENT_METHODS, type PaymentTargetOption } from "@/lib/manual-payments";
import { toNum } from "@/lib/utils";
import { toast } from "@/lib/toast";

const money = (n: number) => `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function today() {
  const d = new Date();
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
}

export default function RecordPaymentModal({
  invoiceId,
  homeownerEmail,
  targets,
  initialTarget,
  onClose,
  onRecorded,
}: {
  invoiceId: string;
  homeownerEmail?: string | null;
  targets: PaymentTargetOption[];
  initialTarget: string;
  onClose: () => void;
  onRecorded: (rowId: string, update: Record<string, unknown>) => void;
}) {
  const amountFor = (key: string) => {
    const owed = targets.find((t) => t.key === key)?.outstanding ?? 0;
    return owed > 0 ? owed.toFixed(2) : "";
  };
  const [target, setTarget] = useState(initialTarget);
  const [amount, setAmount] = useState(() => amountFor(initialTarget));
  const [method, setMethod] = useState("check");
  const [reference, setReference] = useState("");
  const [receivedOn, setReceivedOn] = useState(today);
  const [markPaid, setMarkPaid] = useState(false);
  const [sendReceipt, setSendReceipt] = useState(false);
  const [saving, setSaving] = useState(false);

  const selected = targets.find((t) => t.key === target);
  const outstanding = selected?.outstanding ?? 0;
  const difference = Math.round((toNum(amount) - outstanding) * 100) / 100;
  const isShort = !!selected && !selected.paid && toNum(amount) > 0 && difference < 0;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      const [kind, value] = [target.slice(0, target.indexOf(":")), target.slice(target.indexOf(":") + 1)];
      const res = await fetch("/api/record-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invoice_id: invoiceId,
          ...(kind === "co" ? { change_order_id: value } : { phase_index: Number(value) }),
          amount: toNum(amount),
          method,
          reference,
          received_on: receivedOn,
          mark_paid: isShort && markPaid,
          send_receipt: sendReceipt,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not record the payment");
      onRecorded(data.row_id, data.update);
      if (data.receipt === "failed") toast("Payment recorded, but the receipt email didn't send", "error");
      else toast(data.receipt === "sent" ? "Payment recorded and receipt sent" : "Payment recorded", "success");
      onClose();
    } catch (err: any) {
      toast(err.message, "error");
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-paper-50/55 p-3 backdrop-blur-[3px] sm:p-7">
      <form
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="record-payment-title"
        className="w-full max-w-lg animate-rise overflow-hidden rounded-sheet bg-paper-50 text-left shadow-lift ring-1 ring-rule-300/60"
      >
        <div className="border-b border-rule-300/70 px-6 py-5">
          <h3 id="record-payment-title" className="display-md">Record Payment</h3>
        </div>

        <div className="max-h-[70vh] overflow-y-auto px-6 py-6">
          <p className="text-[12px] leading-relaxed text-ink-500">
            For checks, cash and anything else paid outside the portal. It shows in the homeowner&apos;s payment history.
          </p>
          <div className="mt-4 grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="payment-target" className="field-label">Payment For</label>
              <select
                id="payment-target"
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setAmount(amountFor(e.target.value));
                  setMarkPaid(false);
                }}
                className="field"
              >
                {targets.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}{t.paid ? " (marked paid)" : ` (${money(t.outstanding)} due)`}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="payment-amount" className="field-label">Amount Received ($)</label>
              <input
                id="payment-amount"
                type="number"
                inputMode="decimal"
                min="0.01"
                step="0.01"
                required
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="no-spin field tnum"
              />
            </div>
            <div>
              <label htmlFor="payment-date" className="field-label">Date Received</label>
              <input
                id="payment-date"
                type="date"
                required
                max={today()}
                value={receivedOn}
                onChange={(e) => setReceivedOn(e.target.value)}
                className="field"
              />
            </div>
            <div>
              <label htmlFor="payment-method" className="field-label">Method</label>
              <select id="payment-method" value={method} onChange={(e) => setMethod(e.target.value)} className="field">
                {PAYMENT_METHODS.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="payment-reference" className="field-label">
                {method === "check" ? "Check Number" : "Reference"} (optional)
              </label>
              <input
                id="payment-reference"
                type="text"
                maxLength={80}
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                className="field"
              />
            </div>
          </div>

          {isShort && (
            <div className="mt-4 border-l-2 border-bronze-400 bg-bronze-50 px-4 py-3 text-[12.5px] leading-relaxed text-ink-500">
              <p>{money(-difference)} will still be due on this payment.</p>
              <label className="mt-2 flex items-center gap-2.5 text-ink-900">
                <input type="checkbox" checked={markPaid} onChange={(e) => setMarkPaid(e.target.checked)} />
                Mark it paid in full anyway
              </label>
            </div>
          )}
          {!!selected && outstanding > 0 && difference > 0 && (
            <p className="mt-4 border-l-2 border-bronze-400 bg-bronze-50 px-4 py-3 text-[12.5px] leading-relaxed text-ink-500">
              That&apos;s {money(difference)} more than is due here. The extra lowers the project balance but isn&apos;t applied to the next draw.
            </p>
          )}

          {homeownerEmail && (
            <label className="mt-4 flex items-center gap-2.5 text-[12.5px] text-ink-900">
              <input type="checkbox" checked={sendReceipt} onChange={(e) => setSendReceipt(e.target.checked)} />
              <span className="min-w-0 break-words">Email a receipt to {homeownerEmail}</span>
            </label>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-rule-300/70 bg-paper-100 px-6 py-5">
          <button type="button" onClick={onClose} disabled={saving} className="btn-outline">Cancel</button>
          <button type="submit" disabled={saving} className="btn-ink">{saving ? "Saving..." : "Record Payment"}</button>
        </div>
      </form>
    </div>
  );
}
