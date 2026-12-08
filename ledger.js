/*
 * ledger.js — client (accounts receivable) ledger, ageing and settlement balances.
 * Pure functions over the Supabase rows; used by the app (window.Ledger) and by the
 * mail job (require), so a statement emailed by the job matches the one in the app.
 *
 * data = { clients, invoices, receipts, creditNotes, adjustments, allocations }
 * All ledger amounts are INR (the base currency).
 *
 *   Debit  (client owes more):  invoice (gross), dr adjustment (opening balance, refund, debit note …)
 *   Credit (client owes less):  TDS deducted on an invoice, receipt, credit note, cr adjustment
 */
(function (root) {
  "use strict";
  const ADJ_KINDS = {
    opening: { label: "Opening balance", side: null },
    writeoff: { label: "Write-off", side: "cr" },
    tds: { label: "TDS difference", side: "cr" },
    bank_charges: { label: "Bank charges", side: "cr" },
    fx: { label: "Exchange difference", side: null },
    refund: { label: "Refund paid", side: "dr" },
    debit_note: { label: "Debit note", side: "dr" },
    other: { label: "Adjustment", side: null }
  };
  const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const d10 = v => String(v || "").slice(0, 10);
  const utc = iso => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const addDays = (iso, k) => new Date(utc(iso) + k * 86400000).toISOString().slice(0, 10);
  const daysBetween = (a, b) => Math.round((utc(b) - utc(a)) / 86400000);   // b − a
  const liveInvoice = i => i.status === "issued" || i.status === "paid";

  function invInr(i, f) {
    const col = { subtotal: "subtotal_inr", net: "net_inr", tds: "tds_inr" }[f];
    if (i[col] != null) return Number(i[col]);
    const raw = { subtotal: i.subtotal, net: i.net_amount, tds: i.tds_amount }[f];
    return r2(Number(raw || 0) * (Number(i.fx_rate) || 1));
  }
  const cnInr = c => c.amount_inr != null ? Number(c.amount_inr) : r2(Number(c.amount) * (Number(c.fx_rate) || 1));
  function dueOf(inv, client) {
    if (inv.due_date) return d10(inv.due_date);
    const terms = client && client.payment_terms_days != null ? Number(client.payment_terms_days) : 30;
    return addDays(d10(inv.invoice_date), terms);
  }

  // allocation sums, keyed by document, optionally only up to a date and skipping some allocations
  function sums(allocs, key) {
    const m = new Map();
    allocs.forEach(a => { const id = a[key]; if (id) m.set(id, r2((m.get(id) || 0) + Number(a.amount_inr))); });
    return m;
  }

  /* Debits still open for a client: invoices and dr adjustments with a balance.
     opts.asOf: ignore documents and allocations after this date.
     opts.skip(a): allocations to leave out (e.g. the ones being edited). */
  function openDebits(data, clientId, opts = {}) {
    const asOf = opts.asOf || "9999-12-31", skip = opts.skip || (() => false);
    const client = (data.clients || []).find(c => c.id === clientId);
    const al = (data.allocations || []).filter(a => a.client_id === clientId && d10(a.alloc_date) <= asOf && !skip(a));
    const byInv = sums(al, "invoice_id"), byAdj = sums(al, "dr_adjustment_id");
    const out = [];
    (data.invoices || []).filter(i => i.client_id === clientId && liveInvoice(i) && d10(i.invoice_date) <= asOf).forEach(i => {
      const total = invInr(i, "net"), settled = byInv.get(i.id) || 0, due = dueOf(i, client);
      out.push({ kind: "invoice", id: i.id, ref: "#" + i.invoice_no, date: d10(i.invoice_date), due, total, settled,
        balance: r2(total - settled), days: daysBetween(due, asOf === "9999-12-31" ? todayISO() : asOf), doc: i });
    });
    (data.adjustments || []).filter(a => a.client_id === clientId && a.side === "dr" && d10(a.adj_date) <= asOf).forEach(a => {
      const total = Number(a.amount_inr), settled = byAdj.get(a.id) || 0, due = d10(a.adj_date);
      out.push({ kind: "dr_adjustment", id: a.id, ref: (ADJ_KINDS[a.kind] || ADJ_KINDS.other).label, date: due, due, total, settled,
        balance: r2(total - settled), days: daysBetween(due, asOf === "9999-12-31" ? todayISO() : asOf), doc: a });
    });
    return out.sort((x, y) => x.due.localeCompare(y.due) || x.date.localeCompare(y.date) || x.ref.localeCompare(y.ref));
  }

  /* Credits for a client and how much of each is not yet applied. */
  function credits(data, clientId, opts = {}) {
    const asOf = opts.asOf || "9999-12-31", skip = opts.skip || (() => false);
    const al = (data.allocations || []).filter(a => a.client_id === clientId && d10(a.alloc_date) <= asOf && !skip(a));
    const byR = sums(al, "receipt_id"), byC = sums(al, "credit_note_id"), byA = sums(al, "cr_adjustment_id");
    const out = [];
    (data.receipts || []).filter(r => r.client_id === clientId && r.status === "posted" && d10(r.receipt_date) <= asOf).forEach(r => {
      const total = Number(r.amount_inr), applied = byR.get(r.id) || 0;
      out.push({ kind: "receipt", id: r.id, ref: r.doc_no, date: d10(r.receipt_date), total, applied, unapplied: r2(total - applied), doc: r });
    });
    (data.creditNotes || []).filter(c => c.client_id === clientId && c.status === "issued" && d10(c.note_date) <= asOf).forEach(c => {
      const total = cnInr(c), applied = byC.get(c.id) || 0;
      out.push({ kind: "credit_note", id: c.id, ref: c.doc_no, date: d10(c.note_date), total, applied, unapplied: r2(total - applied), doc: c });
    });
    (data.adjustments || []).filter(a => a.client_id === clientId && a.side === "cr" && d10(a.adj_date) <= asOf).forEach(a => {
      const total = Number(a.amount_inr), applied = byA.get(a.id) || 0;
      out.push({ kind: "adjustment", id: a.id, ref: (ADJ_KINDS[a.kind] || ADJ_KINDS.other).label, date: d10(a.adj_date), total, applied, unapplied: r2(total - applied), doc: a });
    });
    return out.sort((x, y) => x.date.localeCompare(y.date) || x.ref.localeCompare(y.ref));
  }

  function ageing(items) {
    const b = { notDue: 0, d30: 0, d60: 0, d90: 0, d90p: 0 };
    items.forEach(i => {
      const k = i.days <= 0 ? "notDue" : i.days <= 30 ? "d30" : i.days <= 60 ? "d60" : i.days <= 90 ? "d90" : "d90p";
      b[k] = r2(b[k] + i.balance);
    });
    b.overdue = r2(b.d30 + b.d60 + b.d90 + b.d90p);
    b.total = r2(b.overdue + b.notDue);
    return b;
  }
  const AGEING_LABELS = [["notDue", "Not yet due"], ["d30", "1–30 days"], ["d60", "31–60 days"], ["d90", "61–90 days"], ["d90p", "Over 90 days"]];

  /* The client ledger for a period: opening balance, entries with running balance, closing balance,
     plus open items, unapplied credits and ageing as at the period end. */
  function clientLedger(data, clientId, opts = {}) {
    const from = opts.from || "0000-01-01", to = opts.to || todayISO();
    const client = (data.clients || []).find(c => c.id === clientId) || {};
    const invNo = new Map((data.invoices || []).map(i => [i.id, i.invoice_no]));
    const tx = [];
    (data.invoices || []).filter(i => i.client_id === clientId && liveInvoice(i)).forEach(i => {
      const cur = i.currency || "INR", first = (i.items || [])[0] || {};
      const desc = (first.title || (i.kind === "regular" ? "Monthly services" : "Services")) +
        ((i.items || []).length > 1 ? ` + ${(i.items || []).length - 1} more` : "") +
        (cur !== "INR" ? ` (${cur} ${Number(i.subtotal).toLocaleString("en-US", { minimumFractionDigits: 2 })} @ ${Number(i.fx_rate)})` : "");
      tx.push({ date: d10(i.invoice_date), order: 1, type: "Invoice", ref: i.invoice_no, desc, dr: invInr(i, "subtotal"), cr: 0, kind: "invoice", id: i.id });
      const tds = invInr(i, "tds");
      if (tds > 0) tx.push({ date: d10(i.invoice_date), order: 2, type: "TDS", ref: i.invoice_no, desc: `TDS @ ${Number(i.tds_pct)}% deducted by client`, dr: 0, cr: tds, kind: "invoice", id: i.id });
    });
    (data.receipts || []).filter(r => r.client_id === clientId && r.status === "posted").forEach(r => {
      tx.push({ date: d10(r.receipt_date), order: 3, type: "Receipt", ref: r.doc_no,
        desc: ["Payment received", r.mode, r.reference && "ref. " + r.reference].filter(Boolean).join(" · "), dr: 0, cr: Number(r.amount_inr), kind: "receipt", id: r.id });
    });
    (data.creditNotes || []).filter(c => c.client_id === clientId && c.status === "issued").forEach(c => {
      const cur = c.currency || "INR";
      tx.push({ date: d10(c.note_date), order: 4, type: "Credit note", ref: c.doc_no,
        desc: [c.reason || "Credit note", c.invoice_id && invNo.get(c.invoice_id) && `against #${invNo.get(c.invoice_id)}`,
          cur !== "INR" && `${cur} ${Number(c.amount).toFixed(2)} @ ${Number(c.fx_rate)}`].filter(Boolean).join(" · "),
        dr: 0, cr: cnInr(c), kind: "credit_note", id: c.id });
    });
    (data.adjustments || []).filter(a => a.client_id === clientId).forEach(a => {
      const amt = Number(a.amount_inr);
      tx.push({ date: d10(a.adj_date), order: a.kind === "opening" ? 0 : 5, type: (ADJ_KINDS[a.kind] || ADJ_KINDS.other).label, ref: "",
        desc: a.memo || "", dr: a.side === "dr" ? amt : 0, cr: a.side === "cr" ? amt : 0, kind: "adjustment", id: a.id });
    });
    tx.sort((x, y) => x.date.localeCompare(y.date) || x.order - y.order || String(x.ref).localeCompare(String(y.ref)));

    let opening = 0, bal = 0, debits = 0, cr = 0;
    const entries = [];
    tx.forEach(t => {
      if (t.date < from) { opening = r2(opening + t.dr - t.cr); return; }
      if (t.date > to) return;
      if (!entries.length) bal = opening;
      bal = r2(bal + t.dr - t.cr); debits = r2(debits + t.dr); cr = r2(cr + t.cr);
      entries.push({ ...t, balance: bal });
    });
    const closing = r2(opening + debits - cr);
    const open = openDebits(data, clientId, { asOf: to }).filter(i => i.balance > 0.005);
    const unapplied = credits(data, clientId, { asOf: to }).filter(c => c.unapplied > 0.005);
    const age = ageing(open);
    return {
      client, from, to, opening, entries, debits, credits: cr, closing,
      openItems: open, unapplied, unappliedTotal: r2(unapplied.reduce((s, c) => s + c.unapplied, 0)),
      ageing: age, overdue: age.overdue
    };
  }

  /* One row per client: balance, unapplied credits and ageing, as at a date. */
  function receivables(data, asOf) {
    const to = asOf || todayISO();
    return (data.clients || []).map(c => {
      const L = clientLedger(data, c.id, { to });
      return { client: c, closing: L.closing, unapplied: L.unappliedTotal, ageing: L.ageing, openCount: L.openItems.length,
        lastReceipt: (data.receipts || []).filter(r => r.client_id === c.id && r.status === "posted" && d10(r.receipt_date) <= to)
          .map(r => d10(r.receipt_date)).sort().pop() || null };
    }).filter(r => Math.abs(r.closing) > 0.005 || r.openCount || r.unapplied > 0.005 || r.client.active);
  }

  /* Oldest-first settlement plan: spread each credit (oldest first) over the open debits (oldest due first).
     Returns [{ source: credit, allocs: [{ invoice_id | dr_adjustment_id, amount_inr, alloc_date }] }]. */
  function autoSettlePlan(data, clientId) {
    const debits = openDebits(data, clientId).filter(d => d.balance > 0.005).map(d => ({ ...d }));
    const plan = [];
    credits(data, clientId).filter(c => c.unapplied > 0.005).forEach(c => {
      let left = c.unapplied; const allocs = [];
      for (const d of debits) {
        if (left <= 0.005) break;
        if (d.balance <= 0.005) continue;
        const amt = r2(Math.min(left, d.balance));
        allocs.push({ [d.kind === "invoice" ? "invoice_id" : "dr_adjustment_id"]: d.id, amount_inr: amt, alloc_date: c.date > d.date ? c.date : d.date, _ref: d.ref });
        d.balance = r2(d.balance - amt); left = r2(left - amt);
      }
      if (allocs.length) plan.push({ source: c, allocs });
    });
    return plan;
  }

  function todayISO() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }

  const api = { ADJ_KINDS, AGEING_LABELS, clientLedger, receivables, openDebits, credits, ageing, autoSettlePlan, dueOf, invInr, cnInr, addDays, daysBetween, r2 };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Ledger = api;
})(typeof window !== "undefined" ? window : this);
