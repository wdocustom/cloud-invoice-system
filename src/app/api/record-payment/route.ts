import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { Resend } from "resend";
import { buildPaymentReceiptHtml } from "@/lib/email-templates";
import { paymentMethodLabel, phaseLabel, recordManualPayment, removeManualPayment } from "@/lib/manual-payments";
import { toNum } from "@/lib/utils";

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  );
}

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

/** The row the payment belongs on: the contract, or one of its change orders. */
async function loadRow(supabase: ReturnType<typeof getSupabase>, invoiceId: unknown, changeOrderId: unknown) {
  const id = changeOrderId || invoiceId;
  if (!invoiceId || !id) return null;
  const { data, error } = await supabase.from("invoices").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return (changeOrderId ? data.parent_id === invoiceId : !data.parent_id) ? data : null;
}

async function save(supabase: ReturnType<typeof getSupabase>, id: string, update: Record<string, unknown>) {
  const { data, error } = await supabase.from("invoices").update(update).eq("id", id).select("id");
  if (error) throw error;
  if (!data?.length) throw new Error("The update changed no rows. Check the RLS policies on the invoices table.");
}

/** Record a check, cash or other offline payment. Emails a receipt only when asked. */
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const supabase = getSupabase();
    const row = await loadRow(supabase, body.invoice_id, body.change_order_id);
    if (!row) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    const result = recordManualPayment(row, body, crypto.randomUUID(), new Date());
    if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status });
    await save(supabase, row.id, result.update);

    // The payment is saved; a failed email must not look like a failed payment.
    let receipt: "sent" | "failed" | "skipped" = "skipped";
    if (body.send_receipt === true) {
      receipt = "failed";
      if (resend && row.homeowner_email) {
        const { record } = result;
        const label = row.parent_id
          ? `Change Order ${row.proposal_number || ""}`.trim()
          : phaseLabel(row, toNum(record.phase_index));
        const project = row.project_title || row.job_address || "your project";
        const amount = record.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const origin = request.headers.get("origin") || process.env.NEXT_PUBLIC_BASE_URL || "https://www.wdocustom.com";
        try {
          const { error } = await resend.emails.send({
            from: "WDO Custom <payments@wdocustom.com>",
            to: [row.homeowner_email],
            subject: `Payment Confirmed — $${amount} received for ${row.parent_id ? label : project}`,
            html: buildPaymentReceiptHtml({
              homeowner_name: (row.homeowner_name || "there").split(" ")[0],
              amount: record.amount,
              payment_label: label,
              payment_method: paymentMethodLabel(record),
              project_title: row.project_title,
              job_address: row.job_address || "",
              paid_at: record.paid_at!,
              portal_url: `${origin}/invoice/${body.invoice_id}?tab=payments`,
            }),
          });
          if (error) throw error;
          receipt = "sent";
        } catch (err) {
          console.error("Manual payment receipt failed:", err);
        }
      }
    }

    return NextResponse.json({ row_id: row.id, update: result.update, receipt });
  } catch (err: any) {
    console.error("Record payment error:", err);
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 });
  }
}

/** Take back a payment that was entered by mistake. */
export async function DELETE(request: Request) {
  try {
    const body = await request.json();
    const supabase = getSupabase();
    const row = await loadRow(supabase, body.invoice_id, body.change_order_id);
    if (!row) return NextResponse.json({ error: "Project not found" }, { status: 404 });

    const result = removeManualPayment(row, body.payment_id);
    if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status });
    await save(supabase, row.id, result.update);
    return NextResponse.json({ row_id: row.id, update: result.update });
  } catch (err: any) {
    console.error("Remove payment error:", err);
    return NextResponse.json({ error: err.message || "Internal error" }, { status: 500 });
  }
}
