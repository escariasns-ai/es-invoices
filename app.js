/* ES Invoices & Expenses — plain JS, no build step. */
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const cfg = window.APP_CONFIG || {};
  if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.includes("YOUR-PROJECT")) {
    document.body.innerHTML = '<p style="padding:40px;font-family:sans-serif">Edit <b>config.js</b> with your Supabase URL and anon key, then reload.</p>';
    return;
  }
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);

  const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  const SM = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const DEFAULT_CATS = ["Software & subscriptions","Internet & phone","Hardware","Travel","Bank charges","Professional fees","Office & supplies","Training & certification","Other"];
  const S = { user: null, profile: null, clients: [], invoices: [], allocs: [], receipts: [], creditNotes: [], adjustments: [], expenses: [], payTab: "rcpt", ledClient: "", series: [], rates: [], mailReqs: [], mailInv: null, paymentInv: null, fy: null, editInv: null, editExp: null, editCli: null, fxAuto: true, eFxAuto: true, expSel: new Set() };
  const BASE_CURRENCIES = ["INR", "AED", "USD", "EUR", "GBP", "SAR", "QAR", "OMR", "KWD", "BHD", "SGD", "AUD", "CAD"];
  const SERIES_DEFAULTS = {
    regular: { kind: "regular", name: "Regular invoices", prefix: "ESR-", pattern: "{PREFIX}{DD}{MM}{YY}", next_seq: 1, reset_every: "never", last_reset_key: null },
    special: { kind: "special", name: "Special invoices", prefix: "ESS-", pattern: "{PREFIX}{DD}{MM}{YY}", next_seq: 1, reset_every: "never", last_reset_key: null },
    receipt: { kind: "receipt", name: "Payment receipts", prefix: "RCT/", pattern: "{PREFIX}{FY}/{SEQ:3}", next_seq: 1, reset_every: "fy", last_reset_key: null },
    credit: { kind: "credit", name: "Credit notes", prefix: "CN/", pattern: "{PREFIX}{FY}/{SEQ:3}", next_seq: 1, reset_every: "fy", last_reset_key: null }
  };
  const SERIES_KINDS = ["regular", "special", "receipt", "credit"];
  const SERIES_TABLE = { regular: "invoices", special: "invoices", receipt: "receipts", credit: "creditNotes" };
  const SERIES_NOFIELD = { invoices: "invoice_no", receipts: "doc_no", creditNotes: "doc_no" };

  /* ---------------- helpers ---------------- */
  const pad = n => String(n).padStart(2, "0");
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const fmtDate = iso => { if (!iso) return ""; const [y, m, d] = iso.slice(0, 10).split("-"); return `${d}-${SM[+m - 1]}-${y}`; };
  const money = (n, cur = "INR") => (cur === "INR" ? "₹" : cur + " ") + Number(n || 0).toLocaleString(cur === "INR" ? "en-IN" : "en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money0 = n => "₹" + Math.round(Number(n || 0)).toLocaleString("en-IN");
  const monthLabel = ym => { if (!ym) return ""; const [y, m] = ym.slice(0, 7).split("-"); return `${MONTHS[+m - 1]} ${y}`; };
  const monthEnd = ym => { const [y, m] = ym.slice(0, 7).split("-").map(Number); return `${y}-${pad(m)}-${pad(new Date(y, m, 0).getDate())}`; };
  const addMonth = (ym, k = 1) => { let [y, m] = ym.slice(0, 7).split("-").map(Number); m += k; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return `${y}-${pad(m)}`; };
  const fyOf = iso => { const [y, m] = iso.split("-").map(Number); return m >= 4 ? y : y - 1; };
  const fyLabel = y => `FY ${y}-${String(y + 1).slice(2)}`;
  const inFY = (iso, y) => iso && iso >= `${y}-04-01` && iso <= `${y + 1}-03-31`;
  const fyShort = iso => { const y = fyOf(iso); return `${pad(y % 100)}-${pad((y + 1) % 100)}`; };
  const seriesFor = kind => S.series.find(x => x.kind === kind) || SERIES_DEFAULTS[kind];
  const usesSeq = pattern => /\{SEQ/.test(pattern || "");
  function formatDocNo(pattern, prefix, iso, seq) {
    return String(pattern || "").split("{PREFIX}").join(prefix || "").split("{YYYY}").join(iso.slice(0, 4)).split("{YY}").join(iso.slice(2, 4))
      .split("{MM}").join(iso.slice(5, 7)).split("{DD}").join(iso.slice(8, 10)).split("{FY}").join(fyShort(iso))
      .replace(/\{SEQ(?::(\d+))?\}/g, (_, w) => String(seq).padStart(+(w || 1), "0"));
  }
  const resetKey = (r, iso) => r === "year" ? iso.slice(0, 4) : r === "fy" ? fyShort(iso) : r === "month" ? iso.slice(0, 7) : "all";
  // mirrors the database trigger, so the number you see is the number you get
  function previewNo(kind, iso, excludeId, series) {
    if (!iso) return "";
    const tbl = SERIES_TABLE[kind] || "invoices", f = SERIES_NOFIELD[tbl];
    const s = series || seriesFor(kind), taken = no => S[tbl].some(i => i[f] === no && i.id !== excludeId);
    if (usesSeq(s.pattern)) {
      const key = resetKey(s.reset_every, iso);
      let seq = s.last_reset_key && s.last_reset_key !== key ? 1 : (+s.next_seq || 1), no;
      do { no = formatDocNo(s.pattern, s.prefix, iso, seq++); } while (taken(no));
      return no;
    }
    const base = formatDocNo(s.pattern, s.prefix, iso, 0); let no = base, n = 1;
    while (taken(no)) { n++; no = `${base}-${n}`; }
    return no;
  }
  /* currency */
  const currencyList = () => [...new Set([...BASE_CURRENCIES, ...S.rates.map(r => r.currency)])];
  function rateOn(cur, iso) {
    if (!cur || cur === "INR") return { rate: 1 };
    const r = S.rates.filter(x => x.currency === cur && x.rate_date <= (iso || todayISO())).sort((a, b) => b.rate_date.localeCompare(a.rate_date))[0];
    return r ? { rate: +r.rate, date: r.rate_date } : null;
  }
  const invINR = (i, f) => +(i[f + "_inr"] ?? (+i[f === "subtotal" ? "subtotal" : f === "net" ? "net_amount" : "tds_amount"] * (+i.fx_rate || 1)));
  const expINR = x => +(x.amount_inr ?? (+x.amount * (+x.fx_rate || 1)));
  // settlements (allocations) against an invoice: receipts, credit notes and credit adjustments
  const invoicePayments = i => S.allocs.filter(a => a.invoice_id === i.id).sort((a, b) => b.alloc_date.localeCompare(a.alloc_date));
  function receivedINR(i) {
    const ps = invoicePayments(i);
    if (ps.length) return ps.reduce((sum, p) => sum + Number(p.amount_inr), 0);
    return i.status === "paid" ? Number(i.amount_received ?? invINR(i, "net")) : 0;
  }
  const ledgerData = () => ({ clients: S.clients, invoices: S.invoices, receipts: S.receipts, creditNotes: S.creditNotes, adjustments: S.adjustments, allocations: S.allocs });
  const clientOf = id => S.clients.find(c => c.id === id) || {};
  const dueOf = i => window.Ledger.dueOf(i, clientOf(i.client_id));
  const isOverdue = i => ["issued", "partial"].includes(invoiceState(i)) && dueOf(i) < todayISO();
  const addDays = (iso, k) => window.Ledger.addDays(iso, k);
  const daysLate = iso => window.Ledger.daysBetween(iso, todayISO());
  // what a credit (receipt / credit note / cr adjustment) is called, and where it was applied
  const srcKey = { receipt: "receipt_id", credit_note: "credit_note_id", adjustment: "cr_adjustment_id" };
  function allocSource(a) {
    if (a.receipt_id) { const r = S.receipts.find(x => x.id === a.receipt_id) || {}; return { type: "receipt", label: `Receipt ${r.doc_no || ""}`, ref: r.reference || "", doc: r }; }
    if (a.credit_note_id) { const c = S.creditNotes.find(x => x.id === a.credit_note_id) || {}; return { type: "credit_note", label: `Credit note ${c.doc_no || ""}`, ref: c.reason || "", doc: c }; }
    const d = S.adjustments.find(x => x.id === a.cr_adjustment_id) || {};
    return { type: "adjustment", label: (window.Ledger.ADJ_KINDS[d.kind] || {}).label || "Adjustment", ref: d.memo || "", doc: d };
  }
  function allocTarget(a) {
    if (a.invoice_id) return "#" + (invNoOf(a.invoice_id) || "?");
    const d = S.adjustments.find(x => x.id === a.dr_adjustment_id) || {};
    return (window.Ledger.ADJ_KINDS[d.kind] || {}).label || "Adjustment";
  }
  const balanceINR = i => Math.max(0, invINR(i, "net") - receivedINR(i));
  function invoiceState(i) {
    if (i.status === "draft" || i.status === "cancelled") return i.status;
    if (balanceINR(i) <= 0.005) return "paid";
    return receivedINR(i) > 0 ? "partial" : "issued";
  }
  const curOptions = sel => currencyList().map(c => `<option ${c === sel ? "selected" : ""}>${c}</option>`).join("");
  const clientName = id => (S.clients.find(c => c.id === id) || {}).name || "—";
  function toast(msg, err) {
    const t = $("toast"); t.textContent = msg; t.className = err ? "err" : ""; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => t.hidden = true, err ? 6000 : 3000);
  }
  const fail = (e, what) => { console.error(e); toast(`${what}: ${e?.message || e}`, true); };
  function csvDownload(name, rows) {
    const csv = rows.map(r => r.map(v => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(",")).join("\n");
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" })); a.download = name; a.click();
  }
  document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => b.closest("dialog").close()));

  /* ---------------- installable app (PWA) and phones ---------------- */
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost"))
    window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(e => console.warn("Service worker:", e)));
  const syncOnline = () => { $("offline").hidden = navigator.onLine; };
  window.addEventListener("online", () => { syncOnline(); if (S.user) loadAll(); });
  window.addEventListener("offline", syncOnline);
  syncOnline();
  // on a phone, tables turn into cards; each cell is labelled with its column heading
  function labelCells(table) {
    const heads = [...table.querySelectorAll(":scope > thead th")].map(th => th.textContent.trim());
    if (!heads.length) return;
    table.querySelectorAll(":scope > tbody > tr, :scope > tfoot > tr").forEach(tr => {
      let i = 0;
      [...tr.children].forEach(td => { td.setAttribute("data-label", td.colSpan > 1 ? "" : heads[i] || ""); i += td.colSpan || 1; });
    });
  }
  let labelQueued = false;
  new MutationObserver(() => {
    if (labelQueued) return; labelQueued = true;
    requestAnimationFrame(() => { labelQueued = false; document.querySelectorAll("table.list").forEach(labelCells); });
  }).observe(document.body, { childList: true, subtree: true });
  // PDFs: on a phone, open the share sheet (WhatsApp, Gmail, Files…); elsewhere, download
  const canShareFiles = () => !!(navigator.canShare && matchMedia("(pointer: coarse)").matches &&
    navigator.canShare({ files: [new File([""], "x.pdf", { type: "application/pdf" })] }));
  function savePdf(doc, name, text) {
    if (canShareFiles()) {
      const file = new File([doc.output("blob")], name, { type: "application/pdf" });
      navigator.share({ files: [file], title: name.replace(/\.pdf$/, ""), text: text || undefined })
        .catch(e => { if (e.name !== "AbortError") doc.save(name); });
      return;
    }
    doc.save(name);
  }

  /* ---------------- auth ---------------- */
  $("loginForm").addEventListener("submit", async e => {
    e.preventDefault(); $("lgMsg").textContent = "";
    const { error } = await sb.auth.signInWithPassword({ email: $("lgEmail").value.trim(), password: $("lgPass").value });
    if (error) $("lgMsg").textContent = error.message;
  });
  $("btnLogout").addEventListener("click", () => sb.auth.signOut());
  sb.auth.onAuthStateChange((_ev, session) => {
    const u = session?.user || null;
    if (u && (!S.user || S.user.id !== u.id)) { S.user = u; start(); }
    if (!u) { S.user = null; $("appView").hidden = true; $("loginView").hidden = false; }
  });

  async function start() {
    $("loginView").hidden = true; $("appView").hidden = false; $("whoEmail").textContent = S.user.email;
    S.fy = fyOf(todayISO());
    await loadAll();
    const t = location.hash.slice(1), b = t && document.querySelector(`#nav [data-tab="${CSS.escape(t)}"]`);
    if (b) b.click();
  }
  async function loadAll() {
    try {
      const [p, c, i, pay, x, ns, fx, mr, rc, cn, adj] = await Promise.all([
        sb.from("profile").select("*").maybeSingle(),
        sb.from("clients").select("*").order("name"),
        sb.from("invoices").select("*").order("invoice_date", { ascending: false }).order("invoice_no", { ascending: false }),
        sb.from("allocations").select("*").order("alloc_date", { ascending: false }).order("created_at", { ascending: false }),
        sb.from("expenses").select("*").order("expense_date", { ascending: false }),
        sb.from("number_series").select("*"),
        sb.from("exchange_rates").select("*").order("currency").order("rate_date", { ascending: false }),
        sb.from("email_requests").select("id,invoice_id,client_id,doc_type,status,error,requested_at,claimed_at,processed_at,send_to").order("requested_at", { ascending: false }).limit(300),
        sb.from("receipts").select("*").order("receipt_date", { ascending: false }).order("doc_no", { ascending: false }),
        sb.from("credit_notes").select("*").order("note_date", { ascending: false }).order("doc_no", { ascending: false }),
        sb.from("adjustments").select("*").order("adj_date", { ascending: false }).order("created_at", { ascending: false })
      ]);
      for (const r of [p, c, i, pay, x, ns, fx, mr, rc, cn, adj]) if (r.error) throw r.error;
      S.mailReqs = mr.data;
      S.profile = p.data; S.clients = c.data; S.invoices = i.data; S.allocs = pay.data; S.expenses = x.data; S.series = ns.data; S.rates = fx.data;
      S.receipts = rc.data; S.creditNotes = cn.data; S.adjustments = adj.data;
      const missing = SERIES_KINDS.filter(k => !S.series.some(r => r.kind === k));
      if (missing.length) {
        const ins = await sb.from("number_series").upsert(missing.map(k => ({ ...SERIES_DEFAULTS[k], last_reset_key: null })), { onConflict: "user_id,kind", ignoreDuplicates: true }).select();
        if (!ins.error && ins.data) S.series = S.series.concat(ins.data);
      }
      renderAll();
    } catch (e) {
      if (/allocations|receipts|credit_notes|adjustments/.test(e?.message || "") && /exist|schema cache|not find/i.test(e?.message || ""))
        return toast("The database needs the v3 upgrade: run supabase/schema.sql in the Supabase SQL Editor, then reload.", true);
      fail(e, "Couldn't load data");
    }
  }
  function renderAll() { renderFY(); renderDash(); renderInvoices(); renderPayments(); renderLedger(); renderExpenses(); renderClients(); renderSettings(); }

  /* ---------------- tabs ---------------- */
  $("nav").addEventListener("click", e => {
    const b = e.target.closest("button[data-tab]"); if (!b) return;
    document.querySelectorAll("#nav button").forEach(x => x.removeAttribute("aria-current"));
    b.setAttribute("aria-current", "page");
    document.querySelectorAll("main > section").forEach(s => s.hidden = s.id !== "tab-" + b.dataset.tab);
  });

  /* ---------------- dashboard ---------------- */
  function renderFY() {
    const years = new Set([fyOf(todayISO())]);
    S.invoices.forEach(i => years.add(fyOf(i.invoice_date)));
    S.expenses.forEach(x => years.add(fyOf(x.expense_date)));
    $("fySel").innerHTML = [...years].sort((a, b) => b - a).map(y => `<option value="${y}" ${y === S.fy ? "selected" : ""}>${fyLabel(y)}</option>`).join("");
  }
  $("fySel").addEventListener("change", () => { S.fy = +$("fySel").value; renderDash(); renderInvoices(); renderPayments(); renderExpenses(); });

  function nextRegularFor(client) {
    const done = S.invoices.filter(i => i.client_id === client.id && i.kind === "regular" && i.status !== "cancelled" && i.service_month)
      .map(i => i.service_month.slice(0, 7)).sort();
    return done.length ? addMonth(done[done.length - 1]) : addMonth(todayISO(), -1);
  }
  function renderDash() {
    const today = todayISO();
    const cards = S.clients.filter(c => c.active && Number(c.monthly_rate) > 0).map(c => {
      const ym = nextRegularFor(c), due = monthEnd(ym), overdue = due <= today;
      const autoOn = c.auto_invoice && (!c.auto_from_month || ym >= c.auto_from_month.slice(0, 7));
      if (autoOn) {
        const sendOn = `${addMonth(ym, 1)}-01`;
        return `<div class="card due ok"><b>Automatic: ${esc(c.name)}</b><br><span class="small">${esc(monthLabel(ym))} invoice <span class="mono">${previewNo("regular", due)}</span> will be created and emailed on ${fmtDate(sendOn)}${sendOn < today ? " — it's past that date, check the GitHub Actions run" : ""}.</span></div>`;
      }
      return `<div class="card due ${overdue ? "" : "ok"}" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
        <div style="flex:1;min-width:220px"><b>${overdue ? "Regular invoice due" : "Next regular invoice"}: ${esc(c.name)}</b><br>
        <span class="small">${esc(monthLabel(ym))} · <span class="mono">${previewNo("regular", due)}</span> · dated ${fmtDate(due)} · ${money(c.monthly_rate, c.currency || "INR")}</span></div>
        <button type="button" data-raise="${c.id}" ${overdue ? "" : 'class="ghost"'}>Create ${overdue ? "now" : "early"}</button></div>`;
    });
    $("dueCards").innerHTML = cards.join("");
    $("dueCards").querySelectorAll("[data-raise]").forEach(b => b.onclick = () => openInvoice(null, "regular", b.dataset.raise));

    const y = S.fy;
    const inv = S.invoices.filter(i => inFY(i.invoice_date, y) && i.status !== "cancelled" && i.status !== "draft");
    const gross = inv.reduce((s, i) => s + invINR(i, "subtotal"), 0);
    const tds = inv.reduce((s, i) => s + invINR(i, "tds"), 0);
    const rcpts = S.receipts.filter(r => r.status === "posted" && inFY(r.receipt_date, y));
    const recv = rcpts.reduce((s, r) => s + Number(r.amount_inr), 0);
    const outstanding = inv.reduce((s, i) => s + balanceINR(i), 0);
    const recAll = window.Ledger.receivables(ledgerData(), todayISO());
    const overdueAll = recAll.reduce((s, r) => s + r.ageing.overdue, 0), unappliedAll = recAll.reduce((s, r) => s + r.unapplied, 0);
    const ex = S.expenses.filter(x => inFY(x.expense_date, y));
    const exINR = ex.reduce((s, x) => s + expINR(x), 0);
    const foreign = ex.filter(x => x.currency !== "INR").length;
    const otherEx = foreign ? `incl. ${foreign} converted from other currencies` : "";
    $("kpis").innerHTML = [
      ["Invoiced (gross)", money0(gross), `${inv.length} invoices`],
      ["TDS deducted", money0(tds), "claim in your return"],
      ["Received", money0(recv), `${rcpts.length} receipt${rcpts.length === 1 ? "" : "s"} in ${fyLabel(y)}`],
      ["Outstanding", money0(outstanding), `${inv.filter(i => ["issued", "partial"].includes(invoiceState(i))).length} unpaid or part-paid`],
      ["Overdue today", money0(overdueAll), `all years${unappliedAll > 0.005 ? ` · ${money0(unappliedAll)} on account, unapplied` : ""}`],
      ["Expenses", money0(exINR), otherEx || `${ex.length} entries`],
      ["Received − expenses", money0(recv - exINR), "all in INR"]
    ].map(([k, v, s]) => `<div class="card kpi"><div class="k">${k}</div><div class="v">${v}</div><div class="small muted">${esc(s)}</div></div>`).join("");

    // month bars Apr..Mar
    const months = Array.from({ length: 12 }, (_, k) => addMonth(`${y}-04`, k));
    const invM = months.map(m => inv.filter(i => i.invoice_date.startsWith(m)).reduce((s, i) => s + invINR(i, "subtotal"), 0));
    const exM = months.map(m => ex.filter(x => x.expense_date.startsWith(m)).reduce((s, x) => s + expINR(x), 0));
    const max = Math.max(1, ...invM, ...exM);
    $("chart").innerHTML = `<div class="bars">${months.map((m, k) => `<div class="col" title="${monthLabel(m)}: invoiced ${money(invM[k])}, expenses ${money(exM[k])}">
      <div class="pair"><div class="b inv" style="height:${invM[k] / max * 100}%"></div><div class="b exp" style="height:${exM[k] / max * 100}%"></div></div>
      <div class="m">${SM[+m.slice(5) - 1]}</div></div>`).join("")}</div>
      <div class="legend"><span class="li">Invoiced</span><span class="le">Expenses</span><span>all in INR</span></div>`;

    const cats = {}; ex.forEach(x => { cats[x.category] = (cats[x.category] || 0) + expINR(x); });
    const rows = Object.entries(cats).sort((a, b) => b[1] - a[1]);
    $("catTable").innerHTML = rows.length ? `<table class="list">${rows.map(([c, v]) => `<tr><td>${esc(c)}</td><td class="num">${money(v)}</td></tr>`).join("")}</table>`
      : `<p class="empty">No expenses in ${fyLabel(y)}.</p>`;
  }

  /* ---------------- invoices list ---------------- */
  ["invKind", "invStatus", "invClient"].forEach(id => $(id).addEventListener("change", renderInvoices));
  $("invSearch").addEventListener("input", renderInvoices);
  function filteredInvoices() {
    const k = $("invKind").value, st = $("invStatus").value, cl = $("invClient").value, q = $("invSearch").value.trim().toLowerCase();
    return S.invoices.filter(i => inFY(i.invoice_date, S.fy) && (!k || i.kind === k) && (!cl || i.client_id === cl)
      && (!st || (st === "overdue" ? isOverdue(i) : invoiceState(i) === st))
      && (!q || [i.invoice_no, clientName(i.client_id), ...(i.items || []).map(x => x.title + " " + x.detail)].join(" ").toLowerCase().includes(q)));
  }
  function clientOptions(sel, first) {
    return (first ? `<option value="">${first}</option>` : "") + S.clients.map(c => `<option value="${c.id}" ${c.id === sel ? "selected" : ""}>${esc(c.name)}${c.active ? "" : " (inactive)"}</option>`).join("");
  }
  function renderInvoices() {
    $("invClient").innerHTML = clientOptions($("invClient").value, "All clients");
    const rows = filteredInvoices();
    const live = rows.filter(i => !["draft", "cancelled"].includes(i.status));
    $("invFoot").innerHTML = live.length ? `<tr><td colspan="5">${live.length} issued${rows.length - live.length ? ` · ${rows.length - live.length} draft/cancelled not counted` : ""} · totals in INR</td>
      <td class="num">${money(live.reduce((t, i) => t + invINR(i, "subtotal"), 0))}</td><td class="num">${money(live.reduce((t, i) => t + invINR(i, "net"), 0))}<div class="small muted">Due ${money(live.reduce((t, i) => t + balanceINR(i), 0))}</div></td><td colspan="2"></td></tr>` : "";
    $("invBody").innerHTML = rows.length ? rows.map(i => `<tr>
      <td class="mono">#${esc(i.invoice_no)}</td><td>${fmtDate(i.invoice_date)}</td>
      <td class="${isOverdue(i) ? "bad" : ""}">${["draft", "cancelled"].includes(i.status) ? '<span class="muted">—</span>' : fmtDate(dueOf(i))}${isOverdue(i) ? `<div class="small">${daysLate(dueOf(i))} days late</div>` : ""}</td>
      <td>${esc(clientName(i.client_id))}</td>
      <td><span class="pill ${i.kind}">${i.kind}</span></td>
      <td class="num">${money(i.subtotal, i.currency || "INR")}</td><td class="num">${money(i.net_amount, i.currency || "INR")}${(i.currency || "INR") !== "INR" ? `<div class="small muted">${money(invINR(i, "net"))}</div>` : ""}${receivedINR(i) > 0 ? `<div class="small muted">Received ${money(receivedINR(i))} · Due ${money(balanceINR(i))}</div>` : ""}</td>
      <td><span class="pill ${invoiceState(i)}">${invoiceState(i) === "partial" ? "partially paid" : invoiceState(i)}${invoiceState(i) === "paid" && i.paid_date ? " " + fmtDate(i.paid_date) : ""}</span>${isOverdue(i) ? ' <span class="pill overdue">overdue</span>' : ""}${mailPill(i)}${i.created_by === "auto" ? ' <span class="small muted">auto</span>' : ""}</td>
      <td class="acts"><button class="ghost small" data-pdf="${i.id}">PDF</button> <button class="ghost small" data-mail="${i.id}">Email</button>${(!["draft", "cancelled"].includes(invoiceState(i)) || invoicePayments(i).length) ? ` <button class="ghost small" data-payments="${i.id}">Payments</button>` : ""} <button class="ghost small" data-edit="${i.id}">Edit</button></td>
    </tr>`).join("") : `<tr><td colspan="9" class="empty">No invoices in ${fyLabel(S.fy)} for this filter.</td></tr>`;
    $("invBody").querySelectorAll("[data-pdf]").forEach(b => b.onclick = () => downloadPdf(S.invoices.find(i => i.id === b.dataset.pdf)));
    $("invBody").querySelectorAll("[data-mail]").forEach(b => b.onclick = () => openMail(S.invoices.find(i => i.id === b.dataset.mail)));
    $("invBody").querySelectorAll("[data-edit]").forEach(b => b.onclick = () => openInvoice(S.invoices.find(i => i.id === b.dataset.edit)));
    $("invBody").querySelectorAll("[data-payments]").forEach(b => b.onclick = () => openPayments(S.invoices.find(i => i.id === b.dataset.payments)));
  }
  $("newRegular").addEventListener("click", () => openInvoice(null, "regular"));
  $("newSpecial").addEventListener("click", () => openInvoice(null, "special"));
  $("invCsv").addEventListener("click", () => {
    const rows = filteredInvoices();
    csvDownload(`invoices_${fyLabel(S.fy).replace(" ", "_")}.csv`, [["Invoice No", "Date", "Due date", "Client", "Type", "Service month", "Currency", "Rate to INR", "Gross", "TDS", "Net", "Gross INR", "Net INR", "Status", "Paid on", "Payment ref", "Received INR", "Balance INR", "Payment count", "Payment details"],
      ...rows.map(i => [i.invoice_no, i.invoice_date, ["draft", "cancelled"].includes(i.status) ? "" : dueOf(i), clientName(i.client_id), i.kind, i.service_month ? monthLabel(i.service_month) : "", i.currency || "INR", i.fx_rate || 1, i.subtotal, i.tds_amount, i.net_amount, invINR(i, "subtotal"), invINR(i, "net"), invoiceState(i) === "partial" ? "partially paid" : invoiceState(i), i.paid_date || "", i.payment_ref || "", receivedINR(i), balanceINR(i), invoicePayments(i).length, invoicePayments(i).map(p => `${p.alloc_date}: ${money(p.amount_inr)} from ${allocSource(p).label}`).join("; ")])]);
  });

  /* invoice → its settlement history (receipts, credit notes, adjustments applied to it) */
  function openPayments(inv) {
    if (!inv) return;
    inv = S.invoices.find(i => i.id === inv.id) || inv;
    S.paymentInv = inv;
    const received = receivedINR(inv), balance = balanceINR(inv);
    $("paymentTitle").textContent = `Settlement of #${inv.invoice_no}`;
    $("paymentSummary").innerHTML = `${esc(clientName(inv.client_id))} · Net: <b>${money(invINR(inv, "net"))}</b> · Settled: <b>${money(received)}</b> · Balance: <b>${money(balance)}</b>` +
      (["issued", "partial"].includes(invoiceState(inv)) ? ` · Due ${fmtDate(dueOf(inv))}${isOverdue(inv) ? ` <span class="pill overdue">${daysLate(dueOf(inv))} days late</span>` : ""}` : "");
    const rows = invoicePayments(inv);
    $("paymentRows").innerHTML = rows.length ? rows.map(a => { const src = allocSource(a); return `<tr>
      <td>${fmtDate(a.alloc_date)}</td><td>${esc(src.label)}</td><td class="small muted">${esc(src.ref || "—")}</td><td class="num">${money(a.amount_inr)}</td>
      <td class="acts"><button type="button" class="danger small" data-unalloc="${a.id}">Remove</button></td></tr>`; }).join("")
      : `<tr><td colspan="5" class="empty">Nothing applied to this invoice yet.</td></tr>`;
    $("paymentRows").querySelectorAll("[data-unalloc]").forEach(b => b.onclick = () => unallocate(b.dataset.unalloc, () => openPayments(inv)));
    const open = !["draft", "cancelled"].includes(invoiceState(inv)) && balance > 0.005;
    const credit = window.Ledger.credits(ledgerData(), inv.client_id).filter(c => c.unapplied > 0.005);
    $("paymentNew").hidden = !open;
    $("paymentApply").hidden = !open || !credit.length;
    $("paymentApply").textContent = `Apply an existing credit (${money(credit.reduce((t, c) => t + c.unapplied, 0))})…`;
    if (!$("paymentDlg").open) $("paymentDlg").showModal();
  }
  async function unallocate(id, then) {
    const a = S.allocs.find(x => x.id === id);
    if (!a || !confirm(`Un-apply ${money(a.amount_inr)} from ${allocTarget(a)}? The ${allocSource(a).label.toLowerCase()} stays on the client's account.`)) return;
    const { error } = await sb.from("allocations").delete().eq("id", id);
    if (error) return fail(error, "Couldn't remove the settlement");
    toast("Settlement removed"); await loadAll(); if (then) then();
  }
  $("paymentForm").addEventListener("submit", e => e.preventDefault());
  $("paymentNew").addEventListener("click", () => { const inv = S.paymentInv; $("paymentDlg").close(); openReceipt(null, { clientId: inv.client_id, invoiceId: inv.id }); });
  $("paymentApply").addEventListener("click", () => { const inv = S.paymentInv; $("paymentDlg").close(); openSettle(inv.client_id); });

  function pdfData(inv) {
    const notes = [...(inv.notes || [])];
    if (invoiceState(inv) === "paid" && inv.paid_date) notes.push(`Paid on ${fmtDate(inv.paid_date)}${inv.payment_ref ? ", ref. " + inv.payment_ref : ""}.`);
    return { profile: S.profile || {}, client: S.clients.find(c => c.id === inv.client_id) || {}, invoice: { ...inv, notes } };
  }
  function downloadPdf(inv) {
    if (!S.profile || !S.profile.name) toast("Add your details in Settings first — the invoice header is empty.", true);
    savePdf(window.InvoicePDF.buildInvoicePdf(window.jspdf.jsPDF, pdfData(inv)), `${String(inv.invoice_no).replace(/[^\w.-]+/g, "-")}.pdf`);
  }

  /* ---------------- email (manual) ---------------- */
  const lastReq = inv => S.mailReqs.find(r => r.invoice_id === inv.id);
  const STALE_MIN = 15;   // keep in step with CLAIM_STALE_MIN in automation/recurring.js
  // a request the job claimed but never finished: the run was cancelled or timed out mid-send
  const reqStuck = r => !!r && r.status === "sending" && Date.now() - Date.parse(r.claimed_at || r.requested_at) > STALE_MIN * 60000;
  const reqPending = r => !!r && (r.status === "queued" || (r.status === "sending" && !reqStuck(r)));
  function mailPill(i) {
    const r = lastReq(i);
    if (reqStuck(r)) return ` <span class="pill failed" title="A run stopped mid-send. The mail job frees it within ${STALE_MIN} minutes, or cancel it and send again.">✉ stuck</span>`;
    if (reqPending(r)) return ` <span class="pill queued" title="To ${esc(r.send_to)}">✉ queued</span>`;
    if (r && r.status === "failed" && (!i.emailed_at || r.requested_at > i.emailed_at)) return ` <span class="pill failed" title="${esc(r.error)}">✉ failed</span>`;
    return i.emailed_at ? ` <span class="pill draft" title="Emailed to ${esc(i.emailed_to)}">✉ ${fmtDate(i.emailed_at.slice(0, 10))}</span>` : "";
  }
  function mailVars(inv, client) {
    const p = S.profile || {}, cur = inv.currency || "INR", m = n => window.InvoicePDF.inr(n, cur);
    const ym = (inv.service_month || inv.invoice_date).slice(0, 7);
    const bank = [p.account_name && `Account name: ${p.account_name}`, p.bank_name && `Bank: ${p.bank_name}`,
      p.account_no && `Account no.: ${p.account_no}`, p.ifsc && `IFSC: ${p.ifsc}`].filter(Boolean).join("\n");
    return { invoice_no: inv.invoice_no, invoice_date: fmtDate(inv.invoice_date), month: monthLabel(ym),
      description: (inv.items && inv.items[0] && inv.items[0].title) || "services", currency: cur,
      gross: m(inv.subtotal), tds: m(inv.tds_amount), tds_pct: Number(inv.tds_pct) || 0, net: m(inv.net_amount),
      client: client.name || "", name: p.name || "", contact: p.contact || "", bank_details: bank };
  }
  const fillTpl = (t, v) => String(t || "").replace(/\{(\w+)\}/g, (mm, k) => (k in v ? v[k] : mm));
  function openMail(inv) {
    if (!inv) return;
    S.mailInv = inv; S.mailSoa = null;
    $("mailHint").textContent = "\"Send\" queues it: the mail job emails the PDF from your address within about 10–15 minutes, with a copy to you. \"Use my email app\" downloads the PDF and opens a ready draft so you can attach it and send it yourself.";
    const c = S.clients.find(x => x.id === inv.client_id) || {}, v = mailVars(inv, c), r = lastReq(inv);
    $("mailTitle").textContent = `Email #${inv.invoice_no}`;
    $("mTo").value = c.email_to || ""; $("mCc").value = c.email_cc || "";
    $("mSubj").value = fillTpl(c.email_subject || DEFAULT_SUBJECT, v);
    $("mBody").value = fillTpl(c.email_body || DEFAULT_BODY, v);
    const pending = reqPending(r), stuck = reqStuck(r);
    $("mailInfo").innerHTML = stuck ? `<span style="color:var(--bad)">A previous run stopped before sending this. The mail job frees it and sends it within about ${STALE_MIN} minutes — or cancel it below and send again now.</span>`
      : pending ? `<b>Already queued</b> at ${new Date(r.requested_at).toLocaleString()} — sending soon.`
      : r && r.status === "failed" ? `<span style="color:var(--bad)">Last attempt failed: ${esc(r.error)}</span>`
      : inv.emailed_at ? `Already emailed to ${esc(inv.emailed_to)} on ${fmtDate(inv.emailed_at.slice(0, 10))}. Sending again is fine.`
      : inv.status === "draft" ? `This invoice is a draft — it will be marked issued when you send.` : "";
    $("mailCancelQ").hidden = !(r && (r.status === "queued" || stuck));
    $("mailSend").disabled = !!pending;
    $("mailDlg").showModal();
  }
  $("mailForm").addEventListener("submit", async e => {
    e.preventDefault();
    const to = $("mTo").value.trim();
    if (!/\S+@\S+\.\S+/.test(to)) return toast("Enter at least one valid 'To' address.", true);
    if (S.mailSoa) {
      const m = S.mailSoa; $("mailSend").disabled = true;
      try {
        const { error } = await sb.from("email_requests").insert({ doc_type: "soa", client_id: m.clientId, period_from: m.from, period_to: m.to,
          send_to: to, send_cc: $("mCc").value.trim(), subject: $("mSubj").value.trim(), body: $("mBody").value });
        if (error) throw error;
        $("mailDlg").close(); toast("Statement queued — it will go out within about 10–15 minutes."); loadAll();
      } catch (err) { fail(err, "Couldn't queue statement"); } finally { $("mailSend").disabled = false; }
      return;
    }
    const inv = S.mailInv; if (!inv) return;
    $("mailSend").disabled = true;
    try {
      if (inv.status === "draft") { const { error } = await sb.from("invoices").update({ status: "issued" }).eq("id", inv.id); if (error) throw error; }
      const { error } = await sb.from("email_requests").insert({ invoice_id: inv.id, send_to: to, send_cc: $("mCc").value.trim(), subject: $("mSubj").value.trim(), body: $("mBody").value });
      if (error) throw error;
      $("mailDlg").close(); toast(`#${inv.invoice_no} queued — it will go out within about 10–15 minutes.`); loadAll();
    } catch (err) { fail(err, "Couldn't queue email"); } finally { $("mailSend").disabled = false; }
  });
  $("mailSelf").addEventListener("click", () => {
    if (canShareFiles()) {
      const m = S.mailSoa, inv = S.mailInv;
      const doc = m ? soaPdf(m.clientId, m.from, m.to) : inv ? window.InvoicePDF.buildInvoicePdf(window.jspdf.jsPDF, pdfData(inv)) : null;
      if (!doc) return;
      const name = m ? soaFile(m.clientId, m.to) : String(inv.invoice_no).replace(/[^\w.-]+/g, "-") + ".pdf";
      savePdf(doc, name, $("mSubj").value + "\n\n" + $("mBody").value);
      toast(`Pick your mail app, then send to ${$("mTo").value || "the client"}.`);
      return;
    }
    let file;
    if (S.mailSoa) { const m = S.mailSoa; file = soaFile(m.clientId, m.to); soaPdf(m.clientId, m.from, m.to).save(file); }
    else { const inv = S.mailInv; if (!inv) return; downloadPdf(inv); file = String(inv.invoice_no).replace(/[^\w.-]+/g, "-") + ".pdf"; }
    const q = [$("mCc").value.trim() && "cc=" + encodeURIComponent($("mCc").value.trim()), "subject=" + encodeURIComponent($("mSubj").value),
      "body=" + encodeURIComponent($("mBody").value + "\n\n[Attach " + file + " from your Downloads]")].filter(Boolean).join("&");
    window.location.href = `mailto:${$("mTo").value.split(/[,;]/).map(x => x.trim()).filter(Boolean).join(",")}?${q}`;
    toast("PDF downloaded — attach it to the email draft that just opened.");
  });
  $("mailCancelQ").addEventListener("click", async () => {
    const r = S.mailSoa ? lastSoaReq(S.mailSoa.clientId) : S.mailInv && lastReq(S.mailInv); if (!r) return;
    const { error } = await sb.from("email_requests").update({ status: "cancelled", processed_at: new Date().toISOString() })
      .eq("id", r.id).in("status", reqStuck(r) ? ["queued", "sending"] : ["queued"]);
    if (error) return fail(error, "Couldn't cancel");
    $("mailDlg").close(); toast("Queued email cancelled"); loadAll();
  });

  /* ---------------- expense bills on invoices ---------------- */
  async function syncExpenseLinks(invoiceId, ids) {
    const was = S.expenses.filter(x => x.invoice_id === invoiceId).map(x => x.id);
    const drop = was.filter(id => !ids.includes(id));
    if (ids.length) { const { error } = await sb.from("expenses").update({ invoice_id: invoiceId }).in("id", ids); if (error) throw error; }
    if (drop.length) { const { error } = await sb.from("expenses").update({ invoice_id: null }).in("id", drop); if (error) throw error; }
  }
  const invNoOf = id => (S.invoices.find(i => i.id === id) || {}).invoice_no;
  // one invoice line for a re-billed expense, at cost, in the invoice's currency
  function expenseLine(x, cur, fx) {
    const amt = x.currency === cur ? +x.amount : Math.round(expINR(x) / fx * 100) / 100;
    const conv = x.currency !== cur ? ` (${money(x.amount, x.currency)} @ ${+x.fx_rate})` : "";
    return { expense_id: x.id, tds: false, title: `Reimbursement – ${x.category}`,
      detail: `${x.description ? x.description + ", " : ""}${fmtDate(x.expense_date)}${conv}${x.receipt_path ? ". Bill attached." : ""}`,
      qty: 1, rate: amt };
  }
  function dropBlankFirstLine() {
    const first = $("items").children[0];
    if (first && !first.dataset.exp && !first.querySelector('[data-f="title"]').value.trim() && !+first.querySelector('[data-f="rate"]').value) first.remove();
  }
  function pickable() {
    const onForm = new Set(readItems().map(i => i.expense_id).filter(Boolean));
    const me = S.editInv?.id, cid = $("fClient").value, scope = $("pickScope").value;
    return S.expenses.filter(x => !onForm.has(x.id) && (!x.invoice_id || x.invoice_id === me) &&
      (scope === "all" || !x.client_id || x.client_id === cid));
  }
  function renderPick() {
    const rows = pickable();
    $("pickBody").innerHTML = rows.length ? rows.map(x => `<tr>
      <td><input type="checkbox" data-pick="${x.id}" style="width:auto" aria-label="Select"></td>
      <td>${fmtDate(x.expense_date)}</td><td>${esc(x.category)}</td>
      <td>${esc(x.description)}${x.client_id ? `<div class="small muted">${esc(clientName(x.client_id))}</div>` : ""}</td>
      <td class="num">${money(x.amount, x.currency)}${x.currency !== "INR" ? `<div class="small muted">${money(expINR(x))}</div>` : ""}</td>
      <td>${x.receipt_path ? "📎" : '<span class="muted small">none</span>'}</td></tr>`).join("")
      : `<tr><td colspan="6" class="empty">No unbilled expenses${$("pickScope").value === "client" ? " for this client — try “All unbilled expenses”" : ""}.</td></tr>`;
    const upd = () => {
      const sel = [...$("pickBody").querySelectorAll("[data-pick]:checked")].map(c => S.expenses.find(x => x.id === c.dataset.pick));
      $("pickSum").textContent = sel.length ? `${sel.length} selected · ${money(sel.reduce((t, x) => t + expINR(x), 0))}` : "";
      $("pickAdd").disabled = !sel.length;
    };
    $("pickBody").querySelectorAll("[data-pick]").forEach(c => c.addEventListener("change", upd)); upd();
  }
  $("addExp").addEventListener("click", () => { $("pickScope").value = "client"; renderPick(); $("pickDlg").showModal(); });
  $("pickScope").addEventListener("change", renderPick);
  $("pickForm").addEventListener("submit", e => {
    e.preventDefault();
    const cur = $("fCur").value || "INR", fx = cur === "INR" ? 1 : (+$("fFx").value || 0);
    if (cur !== "INR" && !fx) return toast(`Enter the ${cur} → INR rate on the invoice first.`, true);
    const sel = [...$("pickBody").querySelectorAll("[data-pick]:checked")].map(c => S.expenses.find(x => x.id === c.dataset.pick));
    dropBlankFirstLine();   // replace an empty first line instead of leaving it blank
    sel.forEach(x => $("items").appendChild(itemRow(expenseLine(x, cur, fx))));
    $("pickDlg").close(); calcSums(); toast(`${sel.length} expense${sel.length > 1 ? "s" : ""} added`);
  });

  /* ---------------- invoice editor ---------------- */
  const kindNow = () => document.querySelector('#invForm input[name="kind"]:checked').value;
  function itemRow(it = {}) {
    const d = document.createElement("div"); d.className = "item";
    if (it.expense_id) d.dataset.exp = it.expense_id;
    d.innerHTML = (it.expense_id ? `<span class="xtag">Expense bill${S.expenses.find(x => x.id === it.expense_id)?.receipt_path ? " · receipt attached to email" : ""}</span>` : "") + `<label>Service title</label><input data-f="title" value="${esc(it.title)}" required>
      <label>Detail</label><textarea data-f="detail" rows="2">${esc(it.detail)}</textarea>
      <div class="row"><div></div>
        <div><label>Qty</label><input data-f="qty" type="number" step="0.01" min="0" value="${esc(it.qty ?? 1)}"></div>
        <div><label>Rate (INR)</label><input data-f="rate" type="number" step="0.01" min="0" value="${esc(it.rate ?? "")}"></div>
        <div><button type="button" class="danger small" data-rm>Remove</button></div></div>
      <label class="tdschk"><input type="checkbox" data-f="tds" ${it.tds === false ? "" : "checked"}> TDS applies to this line</label>`;
    d.querySelector("[data-rm]").onclick = () => { if ($("items").children.length > 1 || d.dataset.exp) { d.remove(); if (!$("items").children.length) $("items").appendChild(itemRow({ qty: 1 })); calcSums(); } };
    d.querySelectorAll("input,textarea").forEach(x => x.addEventListener("input", calcSums));
    d.querySelector('[data-f="tds"]').addEventListener("change", calcSums);
    return d;
  }
  const readItems = () => [...$("items").children].map(d => Object.assign({
    title: d.querySelector('[data-f="title"]').value.trim(),
    detail: d.querySelector('[data-f="detail"]').value.trim(),
    qty: Number(d.querySelector('[data-f="qty"]').value) || 0,
    rate: Number(d.querySelector('[data-f="rate"]').value) || 0
  }, d.querySelector('[data-f="tds"]').checked ? {} : { tds: false }, d.dataset.exp ? { expense_id: d.dataset.exp } : {}));
  function calcSums() {
    const t = window.InvoicePDF.totals({ items: readItems(), tds_pct: $("fTds").value });
    const cur = $("fCur").value || "INR", fx = cur === "INR" ? 1 : (+$("fFx").value || 0);
    $("sums").innerHTML = `<span>Invoice total</span><span class="num">${money(t.subtotal, cur)}</span>
      <span>Less TDS @ ${t.tdsPct}%${t.tdsPct > 0 && Math.abs(t.tdsBase - t.subtotal) > 0.004 ? ` on ${money(t.tdsBase, cur)}` : ""}</span><span class="num">(${money(t.tds, cur)})</span>
      <span class="t">Net receivable</span><span class="num t">${money(t.net, cur)}</span>` +
      (cur !== "INR" ? `<span class="muted">In INR @ ${fx || "?"}</span><span class="num muted">${fx ? money(t.net * fx) : "set a rate"}</span>` : "");
    updateNumBox();
  }
  function updateNumBox() {
    const k = kindNow(), d = $("fDate").value, e = S.editInv;
    const same = e && e.kind === k && e.invoice_date === d;
    const no = same ? e.invoice_no : previewNo(k, d, e?.id);
    const sr = seriesFor(k);
    $("numBox").innerHTML = no ? `${same ? "Invoice number" : "Will be numbered"} <b class="mono">#${esc(no)}</b> <span class="small">· ${esc(sr.name || k)} series${e?.emailed_at ? ` · emailed to ${esc(e.emailed_to)} on ${fmtDate(e.emailed_at.slice(0, 10))}` : ""}</span>` : "";
  }
  function fillFx(force) {
    const cur = $("fCur").value, info = rateOn(cur, $("fDate").value);
    $("fxWrap").hidden = cur === "INR"; $("fCurLbl").textContent = cur;
    if (cur === "INR") { $("fFx").value = 1; $("fxInfo").textContent = ""; return; }
    if ((force || S.fxAuto) && info) $("fFx").value = info.rate;
    if ((force || S.fxAuto) && !info) $("fFx").value = "";
    $("fxInfo").textContent = info ? `Rate on file: ${info.rate} from ${fmtDate(info.date)}` : `No ${cur} rate on file yet — enter one, or add it in Settings.`;
  }
  $("fCur").addEventListener("change", () => { S.fxAuto = true; fillFx(true); calcSums(); });
  $("fFx").addEventListener("input", () => { S.fxAuto = false; calcSums(); });
  function syncKind() {
    const reg = kindNow() === "regular";
    $("svcWrap").style.visibility = reg ? "visible" : "hidden";
    updateNumBox();
  }
  function regularDefaults(client, ym) {
    const mL = monthLabel(ym);
    const tds = Number(client.tds_pct) || 0;
    return {
      date: monthEnd(ym),
      items: [{ title: client.monthly_title || "IT Support Services", detail: (client.monthly_detail || "").replace(/\{month\}/g, mL), qty: 1, rate: Number(client.monthly_rate) || 0 }],
      tds, currency: client.currency || "INR",
      notes: [`Monthly IT support invoice for ${mL}.`].concat(tds ? [`TDS @ ${tds}% to be deducted at source.`] : [])
    };
  }
  function openInvoice(inv, kind = "regular", clientId) {
    if (!S.clients.length) { toast("Add a client first.", true); return; }
    S.editInv = inv || null;
    const k = inv ? inv.kind : kind;
    document.querySelectorAll('#invForm input[name="kind"]').forEach(r => r.checked = r.value === k);
    $("fClient").innerHTML = S.clients.filter(c => c.active || (inv && c.id === inv.client_id)).map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
    $("items").innerHTML = "";
    $("fCur").innerHTML = curOptions(inv ? inv.currency || "INR" : "INR");
    if (inv) {
      $("invDlgTitle").textContent = "Edit invoice";
      $("fClient").value = inv.client_id; $("fDate").value = inv.invoice_date; $("fSvc").value = inv.service_month ? inv.service_month.slice(0, 7) : "";
      (inv.items || []).forEach(it => $("items").appendChild(itemRow(it)));
      $("fTds").value = inv.tds_pct; $("fTax").value = inv.tax_note || "As applicable";
      $("fStatus").querySelector('option[value="paid"]').disabled = inv.status !== "paid"; $("fStatus").value = inv.status;
      $("fNotes").value = (inv.notes || []).join("\n");
      $("fCur").value = inv.currency || "INR"; $("fFx").value = inv.fx_rate || 1; S.fxAuto = false; fillFx(false);
      $("fDue").value = dueOf(inv); S.dueAuto = false; fillDue();
    } else {
      $("invDlgTitle").textContent = k === "regular" ? "New regular invoice" : "New special invoice";
      const client = S.clients.find(c => c.id === clientId) || S.clients.find(c => c.active && Number(c.monthly_rate) > 0) || S.clients[0];
      $("fClient").value = client.id;
      $("fTax").value = "As applicable"; $("fStatus").value = "issued";
      $("fStatus").querySelector('option[value="paid"]').disabled = true;
      if (k === "regular") applyRegular(client, nextRegularFor(client));
      else {
        $("fSvc").value = ""; $("fDate").value = todayISO(); $("fTds").value = client.tds_pct || 0;
        $("items").appendChild(itemRow({ qty: 1 })); $("fNotes").value = "";
      }
      $("fCur").value = client.currency || "INR"; S.fxAuto = true; fillFx(true);
      S.dueAuto = true; fillDue(true);
    }
    if (!$("items").children.length) $("items").appendChild(itemRow({ qty: 1 }));
    $("invDelete").hidden = !inv; $("invMail").hidden = !inv; $("invDup").hidden = !inv;
    $("invCn").hidden = !inv || !["issued", "paid"].includes(inv.status);
    syncKind(); calcSums();
    $("invDlg").showModal();
  }
  function applyRegular(client, ym) {
    const d = regularDefaults(client, ym);
    $("fSvc").value = ym; $("fDate").value = d.date; $("fTds").value = d.tds;
    $("items").innerHTML = ""; d.items.forEach(it => $("items").appendChild(itemRow(it)));
    $("fNotes").value = d.notes.join("\n");
    $("fCur").value = d.currency; S.fxAuto = true; fillFx(true);
    fillDue();
  }
  // due date = invoice date + the client's payment terms, until you type your own
  function fillDue(force) {
    const c = S.clients.find(x => x.id === $("fClient").value) || {}, terms = c.payment_terms_days ?? 30;
    if ((force || S.dueAuto) && $("fDate").value) $("fDue").value = addDays($("fDate").value, terms);
    const d = $("fDue").value && $("fDate").value ? window.Ledger.daysBetween($("fDate").value, $("fDue").value) : null;
    $("fDueHint").textContent = `${c.name || "Client"}'s terms: ${terms} days` + (d != null && d !== terms ? ` · this invoice: ${d} days` : "") + (S.dueAuto ? "" : " · set by hand");
  }
  $("fDue").addEventListener("input", () => { S.dueAuto = false; fillDue(); });
  document.querySelectorAll('#invForm input[name="kind"]').forEach(r => r.addEventListener("change", () => {
    if (!S.editInv && kindNow() === "regular") { const c = S.clients.find(x => x.id === $("fClient").value); if (c) applyRegular(c, nextRegularFor(c)); calcSums(); }
    syncKind();
  }));
  $("fSvc").addEventListener("change", () => {
    if (!$("fSvc").value) return;
    const c = S.clients.find(x => x.id === $("fClient").value);
    if (!S.editInv && c) { applyRegular(c, $("fSvc").value); calcSums(); }
    else { $("fDate").value = monthEnd($("fSvc").value); fillDue(); updateNumBox(); }
  });
  $("fClient").addEventListener("change", () => {
    const c = S.clients.find(x => x.id === $("fClient").value); if (!c || S.editInv) return;
    if (kindNow() === "regular") applyRegular(c, nextRegularFor(c)); else { $("fTds").value = c.tds_pct || 0; $("fCur").value = c.currency || "INR"; S.fxAuto = true; fillFx(true); }
    fillDue(); calcSums();
  });
  $("fDate").addEventListener("input", () => { fillFx(false); fillDue(); calcSums(); });
  $("fTds").addEventListener("input", calcSums);
  $("addItem").addEventListener("click", () => { $("items").appendChild(itemRow({ qty: 1 })); });

  function formInvoice() {
    const k = kindNow();
    return {
      kind: k, client_id: $("fClient").value, invoice_date: $("fDate").value, due_date: $("fDue").value || null,
      service_month: k === "regular" && $("fSvc").value ? $("fSvc").value + "-01" : null,
      items: readItems().filter(i => i.title || i.rate),
      tds_pct: Number($("fTds").value) || 0, tax_note: $("fTax").value.trim() || "As applicable",
      currency: $("fCur").value || "INR", fx_rate: $("fCur").value === "INR" ? 1 : Number($("fFx").value) || 0,
      notes: $("fNotes").value.split("\n").map(s => s.trim()).filter(Boolean),
      status: $("fStatus").value
    };
  }
  $("invDup").addEventListener("click", () => {
    const src = formInvoice(); if (!S.editInv) return;
    $("invDlg").close();
    openInvoice(null, src.kind, src.client_id);
    if (src.kind === "special") {
      $("items").innerHTML = "";
      src.items.filter(i => !i.expense_id).forEach(it => $("items").appendChild(itemRow(it)));   // an expense can be billed once only
      if (!$("items").children.length) $("items").appendChild(itemRow({ qty: 1 }));
      $("fTds").value = src.tds_pct; $("fNotes").value = src.notes.join("\n");
    }
    $("fTax").value = src.tax_note; $("fCur").value = src.currency; S.fxAuto = true; fillFx(true); calcSums();
    $("invDlgTitle").textContent = "New invoice (copy)";
    toast("Copied as a new invoice — check the date and lines, then Save.");
  });
  $("invCn").addEventListener("click", () => { const i = S.editInv; if (!i) return; $("invDlg").close(); openCreditNote(null, { invoiceId: i.id }); });
  $("invMail").addEventListener("click", () => {
    if (!S.editInv) return toast("Save the invoice first, then email it.", true);
    $("invDlg").close(); openMail(S.invoices.find(i => i.id === S.editInv.id) || S.editInv);
  });
  $("invPreview").addEventListener("click", () => {
    const f = formInvoice(), t = window.InvoicePDF.totals(f);
    const no = S.editInv && S.editInv.kind === f.kind && S.editInv.invoice_date === f.invoice_date ? S.editInv.invoice_no : previewNo(f.kind, f.invoice_date, S.editInv?.id);
    const doc = window.InvoicePDF.buildInvoicePdf(window.jspdf.jsPDF, pdfData({ ...f, invoice_no: no, net_amount: t.net }));
    window.open(doc.output("bloburl"), "_blank");
  });
  $("invForm").addEventListener("submit", async e => {
    e.preventDefault();
    const f = formInvoice();
    if (!f.items.length) return toast("Add at least one line.", true);
    if (f.currency !== "INR" && !(f.fx_rate > 0)) return toast(`Enter the ${f.currency} → INR exchange rate.`, true);
    if (S.editInv && receivedINR(S.editInv) > Math.round(window.InvoicePDF.totals(f).net * f.fx_rate * 100) / 100 + 0.005) {
      return toast("The invoice total cannot be reduced below the amount already settled. Remove a settlement first (Payments on the invoice).", true);
    }
    if (S.editInv && invoicePayments(S.editInv).length && ["draft", "cancelled"].includes(f.status)) {
      return toast(`Remove this invoice's settlements before making it ${f.status} (Payments on the invoice).`, true);
    }
    if (f.due_date && f.due_date < f.invoice_date) return toast("The due date is before the invoice date.", true);
    if (f.kind === "regular" && !f.service_month) return toast("Pick the service month for a regular invoice.", true);
    if (f.kind === "regular") {
      const dup = S.invoices.find(i => i.kind === "regular" && i.client_id === f.client_id && i.status !== "cancelled" && i.service_month === f.service_month && (!S.editInv || i.id !== S.editInv.id));
      if (dup && !confirm(`#${dup.invoice_no} already covers ${monthLabel(f.service_month)} for this client. Save anyway?`)) return;
    }
    $("invSave").disabled = true;
    try {
      const q = S.editInv ? sb.from("invoices").update(f).eq("id", S.editInv.id) : sb.from("invoices").insert({ ...f, invoice_no: "auto" });
      const { data, error } = await q.select().single();
      if (error) throw error;
      await syncExpenseLinks(data.id, f.items.map(i => i.expense_id).filter(Boolean));
      $("invDlg").close(); toast(`Saved #${data.invoice_no}`);
      await loadAll();
    } catch (err) { fail(err, "Couldn't save invoice"); }
    finally { $("invSave").disabled = false; }
  });
  $("invDelete").addEventListener("click", async () => {
    const i = S.editInv; if (!i) return;
    const settled = invoicePayments(i).length;
    if (i.status !== "draft" && !confirm(`#${i.invoice_no} has been issued. Usually you should mark it cancelled instead, so the number stays accounted for.${settled ? ` Its ${settled} settlement(s) will be removed and the receipts left on account.` : ""} Delete anyway?`)) return;
    if (i.status === "draft" && !confirm(`Delete draft #${i.invoice_no}?`)) return;
    const { error } = await sb.from("invoices").delete().eq("id", i.id);
    if (error) return fail(error, "Couldn't delete");
    $("invDlg").close(); toast("Deleted"); loadAll();
  });

  /* =====================================================================
     RECEIVABLES: receipts, credit notes, adjustments, settlement, ledger, SOA
     ===================================================================== */
  const ADJ = () => window.Ledger.ADJ_KINDS;
  const adjLabel = a => (ADJ()[a.kind] || ADJ().other).label;
  const bankText = () => { const p = S.profile || {}; return [p.account_name && `Account name: ${p.account_name}`, p.bank_name && `Bank: ${p.bank_name}`,
    p.account_no && `Account no.: ${p.account_no}`, p.ifsc && `IFSC: ${p.ifsc}`].filter(Boolean).join("\n"); };
  const appliedOf = (type, id) => S.allocs.filter(a => a[srcKey[type]] === id);
  const sumAmt = rows => rows.reduce((t, a) => t + Number(a.amount_inr), 0);
  const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const sg = n => n < -0.005 ? `${money(-n)} Cr` : `${money(n)}${n > 0.005 ? " Dr" : ""}`;   // ledger balance, debit / credit

  /* ----- apply grid: spread one credit over the client's open items ----- */
  // ctx: { el, clientId, sourceType, sourceId, date(): iso, amount(): INR available, preset: { [debitId]: amount } }
  function applyGrid(ctx) {
    const mine = a => !!ctx.sourceId && a[srcKey[ctx.sourceType]] === ctx.sourceId;
    const existing = S.allocs.filter(mine);
    const cur = new Map(existing.map(a => [a.invoice_id || a.dr_adjustment_id, Number(a.amount_inr)]));
    Object.entries(ctx.preset || {}).forEach(([k, v]) => cur.set(k, v));
    const items = ctx.clientId ? window.Ledger.openDebits(ledgerData(), ctx.clientId, { skip: mine }).filter(d => d.balance > 0.005 || cur.has(d.id)) : [];
    if (!items.length) {
      ctx.el.innerHTML = `<p class="empty">${ctx.clientId ? "No open invoices for this client. Anything not applied stays on account as an advance." : "Pick a client first."}</p>`;
      return { read: () => [], applied: () => 0, refresh() {} };
    }
    ctx.el.innerHTML = `<div class="tablewrap"><table class="list apply"><thead><tr><th>Item</th><th>Date</th><th>Due</th><th class="num">Open</th><th class="num">Apply (INR)</th><th></th></tr></thead><tbody>${items.map(d => `
      <tr data-id="${d.id}" data-kind="${d.kind}" data-date="${d.date}" data-bal="${d.balance}">
        <td class="mono">${esc(d.ref)}</td><td>${fmtDate(d.date)}</td><td class="${d.days > 0 ? "bad" : ""}">${fmtDate(d.due)}${d.days > 0 ? `<div class="small">${d.days} days late</div>` : ""}</td>
        <td class="num">${money(d.balance)}</td>
        <td class="num"><input type="number" min="0" step="0.01" max="${d.balance}" value="${cur.get(d.id) ? cur.get(d.id).toFixed(2) : ""}" aria-label="Apply to ${esc(d.ref)}"></td>
        <td><button type="button" class="ghost small" data-full>Full</button></td></tr>`).join("")}</tbody></table></div>
      <div class="applysum"><button type="button" class="ghost small" data-auto>Auto: oldest first</button><button type="button" class="ghost small" data-clear>Clear</button>
        <span>Applied <b data-applied></b></span><span>Left on account <b data-left></b></span></div>`;
    const rows = [...ctx.el.querySelectorAll("tr[data-id]")];
    const inp = tr => tr.querySelector("input");
    const applied = () => r2(rows.reduce((t, tr) => t + (+inp(tr).value || 0), 0));
    const refresh = () => {
      const a = applied(), left = r2(ctx.amount() - a);
      ctx.el.querySelector("[data-applied]").textContent = money(a);
      const l = ctx.el.querySelector("[data-left]"); l.textContent = money(left); l.className = left < -0.005 ? "bad" : "";
      rows.forEach(tr => inp(tr).classList.toggle("bad", (+inp(tr).value || 0) > +tr.dataset.bal + 0.005));
    };
    rows.forEach(tr => {
      inp(tr).addEventListener("input", refresh);
      tr.querySelector("[data-full]").onclick = () => {
        const others = applied() - (+inp(tr).value || 0);
        inp(tr).value = Math.max(0, Math.min(+tr.dataset.bal, r2(ctx.amount() - others))).toFixed(2); refresh();
      };
    });
    ctx.el.querySelector("[data-clear]").onclick = () => { rows.forEach(tr => inp(tr).value = ""); refresh(); };
    ctx.el.querySelector("[data-auto]").onclick = () => {
      let left = ctx.amount();
      rows.forEach(tr => { const v = Math.max(0, Math.min(+tr.dataset.bal, r2(left))); inp(tr).value = v > 0 ? v.toFixed(2) : ""; left = r2(left - v); });
      refresh();
    };
    refresh();
    return {
      applied, refresh,
      invalid: () => rows.some(tr => (+inp(tr).value || 0) > +tr.dataset.bal + 0.005),
      read: () => rows.filter(tr => (+inp(tr).value || 0) > 0).map(tr => {
        const d = ctx.date() > tr.dataset.date ? ctx.date() : tr.dataset.date;
        return { [tr.dataset.kind === "invoice" ? "invoice_id" : "dr_adjustment_id"]: tr.dataset.id, amount_inr: r2(+inp(tr).value), alloc_date: d };
      })
    };
  }
  async function saveAllocs(type, id, allocs) {
    const { error } = await sb.rpc("apply_allocations", { p_source_type: type, p_source_id: id, p_allocs: allocs, p_replace: true });
    if (error) throw error;
  }

  /* ----- receipts ----- */
  function openReceipt(r, opts = {}) {
    if (!S.clients.length) return toast("Add a client first.", true);
    S.editRcpt = r || null;
    const inv = opts.invoiceId && S.invoices.find(i => i.id === opts.invoiceId);
    const clientId = r ? r.client_id : opts.clientId || (S.clients.find(c => c.active) || S.clients[0]).id;
    $("rClient").innerHTML = clientOptions(clientId);
    $("rClient").disabled = !!(r && appliedOf("receipt", r.id).length);
    $("rcDate").value = r ? r.receipt_date : todayISO();
    $("rcAmt").value = r ? r.amount_inr : inv ? balanceINR(inv).toFixed(2) : "";
    $("rcMode").value = r ? r.mode || "" : "Bank transfer"; $("rcRef").value = r ? r.reference || "" : "";
    $("rcCur").innerHTML = curOptions(r ? r.currency || "INR" : (clientOf(clientId).currency || "INR"));
    $("rcFcAmt").value = r && r.amount_fc != null ? r.amount_fc : ""; $("rcNotes").value = r ? r.notes || "" : "";
    $("rcptTitle").textContent = r ? `Receipt ${r.doc_no}` : "Record receipt";
    $("rcVoid").hidden = !r || r.status === "void"; $("rcPdf").hidden = !r;
    $("rcSave").disabled = !!(r && r.status === "void");
    rcptNumber();
    buildRcptGrid(inv ? { [inv.id]: balanceINR(inv) } : null);
    $("rcptDlg").showModal();
  }
  function rcptNumber() {
    const r = S.editRcpt;
    $("rcptNo").innerHTML = r ? `Receipt <b class="mono">${esc(r.doc_no)}</b>${r.status === "void" ? ' <span class="pill void">void</span>' : ""}${r.legacy_payment_id ? ' <span class="small muted">· converted from an earlier invoice payment</span>' : ""}`
      : `Will be numbered <b class="mono">${esc(previewNo("receipt", $("rcDate").value))}</b> <span class="small">· ${esc(seriesFor("receipt").name)} series</span>`;
  }
  function buildRcptGrid(preset) {
    const r = S.editRcpt;
    if (r && r.status === "void") { $("rcApply").innerHTML = `<p class="empty">This receipt is void.</p>`; S.rcGrid = null; return; }
    S.rcGrid = applyGrid({ el: $("rcApply"), clientId: $("rClient").value, sourceType: "receipt", sourceId: r?.id,
      date: () => $("rcDate").value, amount: () => +$("rcAmt").value || 0, preset });
  }
  $("rClient").addEventListener("change", () => { $("rcCur").value = clientOf($("rClient").value).currency || "INR"; buildRcptGrid(null); });
  $("rcAmt").addEventListener("input", () => S.rcGrid && S.rcGrid.refresh());
  $("rcDate").addEventListener("input", rcptNumber);
  $("rcptForm").addEventListener("submit", async e => {
    e.preventDefault();
    const amt = r2($("rcAmt").value), g = S.rcGrid;
    if (!(amt > 0)) return toast("Enter the amount received.", true);
    if (g && g.invalid()) return toast("An amount is more than that item's open balance.", true);
    if (g && g.applied() > amt + 0.005) return toast(`You've applied ${money(g.applied())}, more than the ${money(amt)} received.`, true);
    const rec = { client_id: $("rClient").value, receipt_date: $("rcDate").value, amount_inr: amt, mode: $("rcMode").value.trim(),
      reference: $("rcRef").value.trim(), notes: $("rcNotes").value.trim(), currency: $("rcCur").value || "INR",
      amount_fc: $("rcCur").value !== "INR" && +$("rcFcAmt").value > 0 ? +$("rcFcAmt").value : null };
    $("rcSave").disabled = true;
    try {
      const r = S.editRcpt;
      // shrinking a receipt below what it has applied is refused by the database, so clear first when needed
      if (r && amt < sumAmt(appliedOf("receipt", r.id)) - 0.005) await saveAllocs("receipt", r.id, []);
      const q = r ? sb.from("receipts").update(rec).eq("id", r.id) : sb.from("receipts").insert({ ...rec, doc_no: "auto" });
      const { data, error } = await q.select().single();
      if (error) throw error;
      try { if (g) await saveAllocs("receipt", data.id, g.read()); }
      catch (err) { await loadAll(); return fail(err, `Receipt ${data.doc_no} saved, but it couldn't be applied`); }
      $("rcptDlg").close();
      const left = r2(amt - (g ? g.applied() : 0));
      toast(`Receipt ${data.doc_no} saved${left > 0.005 ? ` · ${money(left)} on account` : ""}`);
      await loadAll();
    } catch (err) { fail(err, "Couldn't save receipt"); }
    finally { $("rcSave").disabled = false; }
  });
  $("rcVoid").addEventListener("click", async () => {
    const r = S.editRcpt; if (!r) return;
    const ap = appliedOf("receipt", r.id);
    if (!confirm(`Void receipt ${r.doc_no} for ${money(r.amount_inr)}?${ap.length ? ` Its ${ap.length} settlement${ap.length > 1 ? "s" : ""} will be removed and those invoices reopened.` : ""} The number stays used.`)) return;
    try {
      if (ap.length) await saveAllocs("receipt", r.id, []);
      const { error } = await sb.from("receipts").update({ status: "void" }).eq("id", r.id); if (error) throw error;
      $("rcptDlg").close(); toast(`Receipt ${r.doc_no} voided`); await loadAll();
    } catch (err) { fail(err, "Couldn't void receipt"); }
  });
  function receiptPdf(r) {
    const ap = appliedOf("receipt", r.id);
    return window.StatementPDF.buildReceiptPdf(window.jspdf.jsPDF, { profile: S.profile || {}, client: clientOf(r.client_id), receipt: r,
      applied: ap.map(a => ({ ref: allocTarget(a), date: a.alloc_date, amount: a.amount_inr })), unapplied: r2(r.amount_inr - sumAmt(ap)) });
  }
  $("rcPdf").addEventListener("click", () => { const r = S.editRcpt; if (r) savePdf(receiptPdf(r), `Receipt-${safeName(r.doc_no)}.pdf`); });
  const safeName = no => String(no).replace(/[^\w.-]+/g, "-");

  /* ----- credit notes ----- */
  function openCreditNote(n, opts = {}) {
    if (!S.clients.length) return toast("Add a client first.", true);
    S.editCn = n || null;
    const inv = opts.invoiceId && S.invoices.find(i => i.id === opts.invoiceId);
    const clientId = n ? n.client_id : inv ? inv.client_id : opts.clientId || (S.clients.find(c => c.active) || S.clients[0]).id;
    const locked = !!(n && appliedOf("credit_note", n.id).length);
    $("cnClient").innerHTML = clientOptions(clientId); $("cnClient").disabled = locked;
    $("cnDate").value = n ? n.note_date : todayISO();
    fillCnInvoices(n ? n.invoice_id : inv ? inv.id : "");
    const cur = n ? n.currency : inv ? inv.currency || "INR" : clientOf(clientId).currency || "INR";
    $("cnCur").innerHTML = curOptions(cur);
    $("cnFx").value = n ? n.fx_rate : inv ? inv.fx_rate : (rateOn(cur, todayISO()) || {}).rate || "";
    $("cnAmt").value = n ? n.amount : ""; $("cnReason").value = n ? n.reason || "" : "";
    $("cnTitle").textContent = n ? `Credit note ${n.doc_no}` : "New credit note";
    $("cnCancel").hidden = !n || n.status === "cancelled"; $("cnPdf").hidden = !n;
    $("cnSave").disabled = !!(n && n.status === "cancelled");
    cnNumber(); syncCnFx(); buildCnGrid();
    $("cnDlg").showModal();
  }
  function fillCnInvoices(sel) {
    const cid = $("cnClient").value;
    $("cnInv").innerHTML = `<option value="">— none —</option>` + S.invoices.filter(i => i.client_id === cid && ["issued", "paid"].includes(i.status))
      .map(i => `<option value="${i.id}" ${i.id === sel ? "selected" : ""}>#${esc(i.invoice_no)} · ${fmtDate(i.invoice_date)} · ${money(invINR(i, "net"))}${balanceINR(i) > 0.005 ? ` · open ${money(balanceINR(i))}` : " · paid"}</option>`).join("");
  }
  const cnInrNow = () => r2((+$("cnAmt").value || 0) * ($("cnCur").value === "INR" ? 1 : +$("cnFx").value || 0));
  function cnNumber() {
    const n = S.editCn;
    $("cnNo").innerHTML = n ? `Credit note <b class="mono">${esc(n.doc_no)}</b>${n.status === "cancelled" ? ' <span class="pill cancelled">cancelled</span>' : ""}`
      : `Will be numbered <b class="mono">${esc(previewNo("credit", $("cnDate").value))}</b> <span class="small">· ${esc(seriesFor("credit").name)} series</span>`;
  }
  function syncCnFx() {
    const cur = $("cnCur").value; $("cnFxWrap").hidden = cur === "INR"; $("cnCurLbl").textContent = cur;
    if (cur === "INR") $("cnFx").value = 1;
    $("cnInr").textContent = cur === "INR" ? "" : (+$("cnFx").value ? `= ${money(cnInrNow())} in the ledger` : `No ${cur} rate — enter one.`);
    S.cnGrid && S.cnGrid.refresh();
  }
  function buildCnGrid() {
    const n = S.editCn, invId = $("cnInv").value;
    if (n && n.status === "cancelled") { $("cnApply").innerHTML = `<p class="empty">This credit note is cancelled.</p>`; S.cnGrid = null; return; }
    const preset = !n && invId ? { [invId]: Math.min(balanceINR(S.invoices.find(i => i.id === invId)), cnInrNow() || Infinity) } : null;
    if (preset && !isFinite(preset[invId])) preset[invId] = balanceINR(S.invoices.find(i => i.id === invId));
    S.cnGrid = applyGrid({ el: $("cnApply"), clientId: $("cnClient").value, sourceType: "credit_note", sourceId: n?.id,
      date: () => $("cnDate").value, amount: cnInrNow, preset });
  }
  $("cnClient").addEventListener("change", () => { fillCnInvoices(""); $("cnCur").value = clientOf($("cnClient").value).currency || "INR"; $("cnCur").dispatchEvent(new Event("change")); buildCnGrid(); });
  $("cnInv").addEventListener("change", () => {
    const inv = S.invoices.find(i => i.id === $("cnInv").value);
    if (inv && !S.editCn) { $("cnCur").value = inv.currency || "INR"; $("cnFx").value = inv.fx_rate || 1; syncCnFx(); }
    buildCnGrid();
  });
  $("cnCur").addEventListener("change", () => { const r = rateOn($("cnCur").value, $("cnDate").value); $("cnFx").value = r ? r.rate : ""; syncCnFx(); });
  ["cnAmt", "cnFx"].forEach(id => $(id).addEventListener("input", syncCnFx));
  $("cnAmt").addEventListener("change", () => { if (!S.editCn && $("cnInv").value) buildCnGrid(); });
  $("cnDate").addEventListener("input", cnNumber);
  $("cnForm").addEventListener("submit", async e => {
    e.preventDefault();
    const amt = r2($("cnAmt").value), cur = $("cnCur").value || "INR", fx = cur === "INR" ? 1 : +$("cnFx").value || 0, g = S.cnGrid;
    if (!(amt > 0)) return toast("Enter the credit amount.", true);
    if (!(fx > 0)) return toast(`Enter the ${cur} → INR rate.`, true);
    if (g && g.invalid()) return toast("An amount is more than that item's open balance.", true);
    if (g && g.applied() > cnInrNow() + 0.005) return toast(`You've applied ${money(g.applied())}, more than the note's ${money(cnInrNow())}.`, true);
    const rec = { client_id: $("cnClient").value, note_date: $("cnDate").value, invoice_id: $("cnInv").value || null, currency: cur, fx_rate: fx, amount: amt, reason: $("cnReason").value.trim() };
    $("cnSave").disabled = true;
    try {
      const n = S.editCn;
      if (n && cnInrNow() < sumAmt(appliedOf("credit_note", n.id)) - 0.005) await saveAllocs("credit_note", n.id, []);
      const q = n ? sb.from("credit_notes").update(rec).eq("id", n.id) : sb.from("credit_notes").insert({ ...rec, doc_no: "auto" });
      const { data, error } = await q.select().single(); if (error) throw error;
      try { if (g) await saveAllocs("credit_note", data.id, g.read()); }
      catch (err) { await loadAll(); return fail(err, `Credit note ${data.doc_no} saved, but it couldn't be applied`); }
      $("cnDlg").close(); toast(`Credit note ${data.doc_no} saved`); await loadAll();
    } catch (err) { fail(err, "Couldn't save credit note"); }
    finally { $("cnSave").disabled = false; }
  });
  $("cnCancel").addEventListener("click", async () => {
    const n = S.editCn; if (!n) return;
    const ap = appliedOf("credit_note", n.id);
    if (!confirm(`Cancel credit note ${n.doc_no}?${ap.length ? " Its settlements will be removed and those invoices reopened." : ""} The number stays used.`)) return;
    try {
      if (ap.length) await saveAllocs("credit_note", n.id, []);
      const { error } = await sb.from("credit_notes").update({ status: "cancelled" }).eq("id", n.id); if (error) throw error;
      $("cnDlg").close(); toast(`Credit note ${n.doc_no} cancelled`); await loadAll();
    } catch (err) { fail(err, "Couldn't cancel credit note"); }
  });
  function creditNotePdf(n) {
    return window.StatementPDF.buildCreditNotePdf(window.jspdf.jsPDF, { profile: S.profile || {}, client: clientOf(n.client_id), note: n, invoiceNo: n.invoice_id ? invNoOf(n.invoice_id) : null });
  }
  $("cnPdf").addEventListener("click", () => { const n = S.editCn; if (n) savePdf(creditNotePdf(n), `CreditNote-${safeName(n.doc_no)}.pdf`); });

  /* ----- adjustments ----- */
  const ADJ_HINTS = {
    opening: "Balance brought forward from your earlier books. Debit if the client owed you, credit if you owed them (an advance).",
    writeoff: "A small short-payment or bad debt you won't collect. Apply it to the invoice it closes.",
    tds: "TDS deducted differently from the invoice (e.g. on GST, or at a different rate). Apply it to that invoice.",
    bank_charges: "Bank or wire charges deducted from the client's payment. Apply it to the invoice it short-paid.",
    fx: "Exchange difference on a foreign-currency invoice: credit when less INR arrived than booked, debit when more.",
    refund: "Money you paid back to the client, e.g. out of an advance. Settle it later with the advance receipt.",
    debit_note: "An extra charge to the client outside an invoice.",
    other: "Any other correction."
  };
  function openAdjustment(a, opts = {}) {
    if (!S.clients.length) return toast("Add a client first.", true);
    S.editAdj = a || null;
    const clientId = a ? a.client_id : opts.clientId || (S.clients.find(c => c.active) || S.clients[0]).id;
    const locked = !!(a && S.allocs.some(x => x.cr_adjustment_id === a.id || x.dr_adjustment_id === a.id));
    $("adClient").innerHTML = clientOptions(clientId); $("adClient").disabled = locked;
    $("adKind").innerHTML = Object.entries(ADJ()).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join("");
    $("adKind").value = a ? a.kind : opts.kind || "writeoff";
    $("adDate").value = a ? a.adj_date : todayISO();
    $("adAmt").value = a ? a.amount_inr : ""; $("adMemo").value = a ? a.memo || "" : "";
    fillAdjInvoices(a ? a.invoice_id : opts.invoiceId || "");
    $("adSide").value = a ? a.side : (ADJ()[$("adKind").value].side || "dr");
    $("adSide").dataset.locked = locked ? "1" : "";
    $("adjTitle").textContent = a ? `${adjLabel(a)} · ${fmtDate(a.adj_date)}` : "Ledger adjustment";
    $("adDelete").hidden = !a;
    syncAdj(); $("adjDlg").showModal();
  }
  function fillAdjInvoices(sel) {
    const cid = $("adClient").value;
    $("adInv").innerHTML = `<option value="">— none —</option>` + S.invoices.filter(i => i.client_id === cid && ["issued", "paid"].includes(i.status))
      .map(i => `<option value="${i.id}" ${i.id === sel ? "selected" : ""}>#${esc(i.invoice_no)} · ${fmtDate(i.invoice_date)}</option>`).join("");
  }
  function syncAdj(rebuild = true) {
    const k = $("adKind").value, fixed = ADJ()[k].side;
    if (fixed) $("adSide").value = fixed;
    $("adSide").disabled = !!fixed || !!$("adSide").dataset.locked;
    $("adHint").textContent = ADJ_HINTS[k] || "";
    const cr = $("adSide").value === "cr";
    $("adApplyWrap").hidden = !cr;
    if (cr && rebuild) {
      const a = S.editAdj, invId = $("adInv").value;
      const preset = !a && invId && balanceINR(S.invoices.find(i => i.id === invId)) > 0.005 ? { [invId]: Math.min(balanceINR(S.invoices.find(i => i.id === invId)), +$("adAmt").value || balanceINR(S.invoices.find(i => i.id === invId))) } : null;
      S.adGrid = applyGrid({ el: $("adApply"), clientId: $("adClient").value, sourceType: "adjustment", sourceId: a && a.side === "cr" ? a.id : null,
        date: () => $("adDate").value, amount: () => +$("adAmt").value || 0, preset });
    } else if (!cr) S.adGrid = null;
  }
  $("adKind").addEventListener("change", () => syncAdj());
  $("adSide").addEventListener("change", () => syncAdj());
  $("adClient").addEventListener("change", () => { fillAdjInvoices(""); syncAdj(); });
  $("adInv").addEventListener("change", () => syncAdj());
  $("adAmt").addEventListener("input", () => S.adGrid && S.adGrid.refresh());
  $("adjForm").addEventListener("submit", async e => {
    e.preventDefault();
    const amt = r2($("adAmt").value), g = $("adSide").value === "cr" ? S.adGrid : null;
    if (!(amt > 0)) return toast("Enter the amount.", true);
    if (g && g.invalid()) return toast("An amount is more than that item's open balance.", true);
    if (g && g.applied() > amt + 0.005) return toast(`You've applied ${money(g.applied())}, more than the ${money(amt)} adjustment.`, true);
    const rec = { client_id: $("adClient").value, adj_date: $("adDate").value, kind: $("adKind").value, side: $("adSide").value, amount_inr: amt,
      memo: $("adMemo").value.trim(), invoice_id: $("adInv").value || null };
    $("adSave").disabled = true;
    try {
      const a = S.editAdj;
      if (a && a.side === "cr" && amt < sumAmt(appliedOf("adjustment", a.id)) - 0.005) await saveAllocs("adjustment", a.id, []);
      const q = a ? sb.from("adjustments").update(rec).eq("id", a.id) : sb.from("adjustments").insert(rec);
      const { data, error } = await q.select().single(); if (error) throw error;
      try { if (g) await saveAllocs("adjustment", data.id, g.read()); }
      catch (err) { await loadAll(); return fail(err, "Adjustment saved, but it couldn't be applied"); }
      $("adjDlg").close(); toast(`${adjLabel(data)} of ${money(amt)} saved`); await loadAll();
    } catch (err) { fail(err, "Couldn't save adjustment"); }
    finally { $("adSave").disabled = false; }
  });
  $("adDelete").addEventListener("click", async () => {
    const a = S.editAdj; if (!a) return;
    if (!confirm(`Delete this ${adjLabel(a).toLowerCase()} of ${money(a.amount_inr)}? Any settlements made with it are removed too.`)) return;
    const { error } = await sb.from("adjustments").delete().eq("id", a.id);
    if (error) return fail(error, "Couldn't delete");
    $("adjDlg").close(); toast("Adjustment deleted"); loadAll();
  });

  /* ----- settle a client's account ----- */
  function openSettle(clientId) {
    S.settleClient = clientId;
    const data = ledgerData();
    const cr = window.Ledger.credits(data, clientId).filter(c => c.unapplied > 0.005);
    const dr = window.Ledger.openDebits(data, clientId).filter(d => d.balance > 0.005);
    $("settleTitle").textContent = `Settle — ${clientName(clientId)}`;
    $("stCredits").innerHTML = cr.length ? cr.map(c => `<tr><td>${esc({ receipt: "Receipt ", credit_note: "Credit note ", adjustment: "" }[c.kind] + c.ref)}</td><td>${fmtDate(c.date)}</td>
      <td class="num">${money(c.unapplied)}</td><td class="acts"><button type="button" class="ghost small" data-src="${c.kind}:${c.id}">Apply…</button></td></tr>`).join("")
      : `<tr><td colspan="4" class="empty">No unapplied credits.</td></tr>`;
    $("stDebits").innerHTML = dr.length ? dr.map(d => `<tr><td class="mono">${esc(d.ref)}</td><td class="${d.days > 0 ? "bad" : ""}">${fmtDate(d.due)}</td><td class="num">${money(d.balance)}</td></tr>`).join("")
      : `<tr><td colspan="3" class="empty">Nothing open.</td></tr>`;
    const plan = window.Ledger.autoSettlePlan(data, clientId);
    $("stPlan").innerHTML = plan.length ? `<b>Auto-settle would apply:</b><br>` + plan.map(p => `${esc(p.source.ref)} → ${p.allocs.map(a => `${esc(a._ref)} ${money(a.amount_inr)}`).join(", ")}`).join("<br>")
      : "Nothing to settle automatically.";
    $("stAuto").disabled = !plan.length;
    $("stCredits").querySelectorAll("[data-src]").forEach(b => b.onclick = () => {
      const [kind, id] = b.dataset.src.split(":"); $("settleDlg").close();
      if (kind === "receipt") openReceipt(S.receipts.find(x => x.id === id));
      else if (kind === "credit_note") openCreditNote(S.creditNotes.find(x => x.id === id));
      else openAdjustment(S.adjustments.find(x => x.id === id));
    });
    if (!$("settleDlg").open) $("settleDlg").showModal();
  }
  $("settleForm").addEventListener("submit", async e => {
    e.preventDefault();
    const plan = window.Ledger.autoSettlePlan(ledgerData(), S.settleClient);
    if (!plan.length) return;
    $("stAuto").disabled = true;
    try {
      for (const p of plan) {
        const allocs = p.allocs.map(({ _ref, ...a }) => a);
        const { error } = await sb.rpc("apply_allocations", { p_source_type: p.source.kind, p_source_id: p.source.id, p_allocs: allocs, p_replace: false });
        if (error) throw error;
      }
      toast(`Settled: ${plan.reduce((t, p) => t + p.allocs.length, 0)} item(s) applied`);
      await loadAll(); openSettle(S.settleClient);
    } catch (err) { fail(err, "Couldn't settle"); await loadAll(); }
    finally { $("stAuto").disabled = false; }
  });

  /* ----- Payments tab ----- */
  $("payTabs").addEventListener("click", e => {
    const b = e.target.closest("[data-pt]"); if (!b) return;
    S.payTab = b.dataset.pt;
    $("payTabs").querySelectorAll("[data-pt]").forEach(x => x.setAttribute("aria-pressed", String(x === b)));
    renderPayments();
  });
  $("payClient").addEventListener("change", renderPayments);
  $("newRcpt").addEventListener("click", () => openReceipt(null, { clientId: $("payClient").value || undefined }));
  $("newCn").addEventListener("click", () => openCreditNote(null, { clientId: $("payClient").value || undefined }));
  $("newAdj").addEventListener("click", () => openAdjustment(null, { clientId: $("payClient").value || undefined }));
  function payRows() {
    const cl = $("payClient").value, y = S.fy, mine = x => !cl || x.client_id === cl;
    if (S.payTab === "rcpt") return S.receipts.filter(r => mine(r) && inFY(r.receipt_date, y));
    if (S.payTab === "cn") return S.creditNotes.filter(n => mine(n) && inFY(n.note_date, y));
    if (S.payTab === "adj") return S.adjustments.filter(a => mine(a) && inFY(a.adj_date, y));
    const data = ledgerData();
    return S.clients.filter(c => !cl || c.id === cl).map(c => {
      const cr = window.Ledger.credits(data, c.id).filter(x => x.unapplied > 0.005), dr = window.Ledger.openDebits(data, c.id).filter(x => x.balance > 0.005);
      return { client: c, credit: cr.reduce((t, x) => t + x.unapplied, 0), open: dr.reduce((t, x) => t + x.balance, 0), overdue: dr.filter(x => x.days > 0).reduce((t, x) => t + x.balance, 0), nCr: cr.length, nDr: dr.length };
    }).filter(r => r.nCr || r.nDr);
  }
  function renderPayments() {
    $("payClient").innerHTML = clientOptions($("payClient").value, "All clients");
    const cl = $("payClient").value, y = S.fy, mine = x => !cl || x.client_id === cl;
    const rc = S.receipts.filter(r => mine(r) && r.status === "posted" && inFY(r.receipt_date, y));
    const cn = S.creditNotes.filter(n => mine(n) && n.status === "issued" && inFY(n.note_date, y));
    const data = ledgerData();
    const unapp = S.clients.filter(c => !cl || c.id === cl).reduce((t, c) => t + window.Ledger.credits(data, c.id).reduce((u, x) => u + Math.max(0, x.unapplied), 0), 0);
    const open = S.clients.filter(c => !cl || c.id === cl).reduce((t, c) => t + window.Ledger.openDebits(data, c.id).reduce((u, x) => u + Math.max(0, x.balance), 0), 0);
    $("payKpis").innerHTML = [
      ["Received", money0(rc.reduce((t, r) => t + Number(r.amount_inr), 0)), `${rc.length} receipt${rc.length === 1 ? "" : "s"} · ${fyLabel(y)}`],
      ["Credit notes", money0(cn.reduce((t, n) => t + window.Ledger.cnInr(n), 0)), `${cn.length} issued · ${fyLabel(y)}`],
      ["On account, unapplied", money0(unapp), "advances and credits not yet set off"],
      ["Open to collect", money0(open), "all unpaid invoice balances"]
    ].map(([k, v, s]) => `<div class="card kpi"><div class="k">${k}</div><div class="v">${v}</div><div class="small muted">${esc(s)}</div></div>`).join("");

    const rows = payRows(), t = S.payTab;
    $("payInfo").textContent = t === "open" ? "Clients with money on account and invoices still open — settle them against each other." : `${rows.length} in ${fyLabel(y)}`;
    if (t === "rcpt") {
      $("payHead").innerHTML = `<tr><th>Receipt</th><th>Date</th><th>Client</th><th>Mode / ref.</th><th class="num">Amount</th><th>Applied to</th><th class="num">On account</th><th></th></tr>`;
      $("payBody").innerHTML = rows.length ? rows.map(r => { const ap = appliedOf("receipt", r.id), left = r2(r.amount_inr - sumAmt(ap)); return `<tr>
        <td class="mono">${esc(r.doc_no)}${r.status === "void" ? ' <span class="pill void">void</span>' : ""}</td><td>${fmtDate(r.receipt_date)}</td><td>${esc(clientName(r.client_id))}</td>
        <td class="small">${esc(r.mode || "")}${r.reference ? `<div class="muted">${esc(r.reference)}</div>` : ""}</td>
        <td class="num">${money(r.amount_inr)}${r.currency !== "INR" && r.amount_fc ? `<div class="small muted">${money(r.amount_fc, r.currency)}</div>` : ""}</td>
        <td class="small">${ap.map(a => `${esc(allocTarget(a))} <span class="muted">${money(a.amount_inr)}</span>`).join("<br>") || '<span class="muted">—</span>'}</td>
        <td class="num ${left > 0.005 && r.status === "posted" ? "neg" : "muted"}">${r.status === "posted" ? money(left) : "—"}</td>
        <td class="acts"><button class="ghost small" data-rpdf="${r.id}">PDF</button> <button class="ghost small" data-redit="${r.id}">${left > 0.005 && r.status === "posted" ? "Apply / edit" : "Edit"}</button></td></tr>`; }).join("")
        : `<tr><td colspan="8" class="empty">No receipts in ${fyLabel(y)}. Use “Record receipt” when money arrives.</td></tr>`;
    } else if (t === "cn") {
      $("payHead").innerHTML = `<tr><th>Credit note</th><th>Date</th><th>Client</th><th>Reason</th><th class="num">Amount</th><th>Applied to</th><th class="num">Unapplied</th><th></th></tr>`;
      $("payBody").innerHTML = rows.length ? rows.map(n => { const ap = appliedOf("credit_note", n.id), left = r2(window.Ledger.cnInr(n) - sumAmt(ap)); return `<tr>
        <td class="mono">${esc(n.doc_no)}${n.status === "cancelled" ? ' <span class="pill cancelled">cancelled</span>' : ""}</td><td>${fmtDate(n.note_date)}</td><td>${esc(clientName(n.client_id))}</td>
        <td class="small">${esc(n.reason || "")}${n.invoice_id ? `<div class="muted">re #${esc(invNoOf(n.invoice_id) || "?")}</div>` : ""}</td>
        <td class="num">${money(n.amount, n.currency)}${n.currency !== "INR" ? `<div class="small muted">${money(window.Ledger.cnInr(n))}</div>` : ""}</td>
        <td class="small">${ap.map(a => `${esc(allocTarget(a))} <span class="muted">${money(a.amount_inr)}</span>`).join("<br>") || '<span class="muted">—</span>'}</td>
        <td class="num">${n.status === "issued" ? money(left) : "—"}</td>
        <td class="acts"><button class="ghost small" data-npdf="${n.id}">PDF</button> <button class="ghost small" data-nedit="${n.id}">Edit</button></td></tr>`; }).join("")
        : `<tr><td colspan="8" class="empty">No credit notes in ${fyLabel(y)}.</td></tr>`;
    } else if (t === "adj") {
      $("payHead").innerHTML = `<tr><th>Date</th><th>Client</th><th>Type</th><th>Memo</th><th class="num">Debit</th><th class="num">Credit</th><th>Settled with</th><th></th></tr>`;
      $("payBody").innerHTML = rows.length ? rows.map(a => { const ap = S.allocs.filter(x => x.cr_adjustment_id === a.id || x.dr_adjustment_id === a.id); return `<tr>
        <td>${fmtDate(a.adj_date)}</td><td>${esc(clientName(a.client_id))}</td><td>${esc(adjLabel(a))}</td>
        <td class="small">${esc(a.memo || "")}${a.invoice_id ? `<div class="muted">re #${esc(invNoOf(a.invoice_id) || "?")}</div>` : ""}</td>
        <td class="num">${a.side === "dr" ? money(a.amount_inr) : ""}</td><td class="num">${a.side === "cr" ? money(a.amount_inr) : ""}</td>
        <td class="small">${ap.map(x => `${esc(a.side === "cr" ? allocTarget(x) : allocSource(x).label)} <span class="muted">${money(x.amount_inr)}</span>`).join("<br>") || '<span class="muted">—</span>'}</td>
        <td class="acts"><button class="ghost small" data-aedit="${a.id}">Edit</button></td></tr>`; }).join("")
        : `<tr><td colspan="8" class="empty">No adjustments in ${fyLabel(y)}. Use them for opening balances, write-offs, bank charges and exchange differences.</td></tr>`;
    } else {
      $("payHead").innerHTML = `<tr><th>Client</th><th class="num">Unapplied credits</th><th class="num">Open items</th><th class="num">Overdue</th><th></th></tr>`;
      $("payBody").innerHTML = rows.length ? rows.map(r => `<tr>
        <td><b>${esc(r.client.name)}</b></td><td class="num neg">${money(r.credit)}<div class="small muted">${r.nCr} credit${r.nCr === 1 ? "" : "s"}</div></td>
        <td class="num">${money(r.open)}<div class="small muted">${r.nDr} item${r.nDr === 1 ? "" : "s"}</div></td><td class="num ${r.overdue > 0.005 ? "bad" : ""}">${money(r.overdue)}</td>
        <td class="acts">${r.nCr && r.nDr ? `<button class="small" data-settle="${r.client.id}">Settle…</button>` : `<button class="ghost small" data-rnew="${r.client.id}">Record receipt</button>`}</td></tr>`).join("")
        : `<tr><td colspan="5" class="empty">Everything is settled.</td></tr>`;
    }
    const on = (sel, fn) => $("payBody").querySelectorAll(sel).forEach(b => b.onclick = () => fn(b.dataset[Object.keys(b.dataset)[0]]));
    on("[data-rpdf]", id => { const r = S.receipts.find(x => x.id === id); savePdf(receiptPdf(r), `Receipt-${safeName(r.doc_no)}.pdf`); });
    on("[data-redit]", id => openReceipt(S.receipts.find(x => x.id === id)));
    on("[data-npdf]", id => { const n = S.creditNotes.find(x => x.id === id); savePdf(creditNotePdf(n), `CreditNote-${safeName(n.doc_no)}.pdf`); });
    on("[data-nedit]", id => openCreditNote(S.creditNotes.find(x => x.id === id)));
    on("[data-aedit]", id => openAdjustment(S.adjustments.find(x => x.id === id)));
    on("[data-settle]", id => openSettle(id));
    on("[data-rnew]", id => openReceipt(null, { clientId: id }));
  }
  $("payCsv").addEventListener("click", () => {
    const rows = payRows(), t = S.payTab, tag = `${t}_${fyLabel(S.fy).replace(" ", "_")}.csv`;
    if (t === "rcpt") csvDownload("receipts_" + tag, [["Receipt", "Date", "Client", "Status", "Mode", "Reference", "Amount INR", "Paid currency", "Paid amount", "Applied INR", "On account INR", "Applied to", "Notes"],
      ...rows.map(r => { const ap = appliedOf("receipt", r.id); return [r.doc_no, r.receipt_date, clientName(r.client_id), r.status, r.mode, r.reference, r.amount_inr, r.currency, r.amount_fc ?? "", sumAmt(ap), r2(r.amount_inr - sumAmt(ap)), ap.map(a => `${allocTarget(a)} ${a.amount_inr}`).join("; "), r.notes]; })]);
    else if (t === "cn") csvDownload("credit_notes_" + tag, [["Credit note", "Date", "Client", "Status", "Invoice", "Reason", "Currency", "Amount", "Rate", "Amount INR", "Applied INR"],
      ...rows.map(n => [n.doc_no, n.note_date, clientName(n.client_id), n.status, n.invoice_id ? invNoOf(n.invoice_id) : "", n.reason, n.currency, n.amount, n.fx_rate, window.Ledger.cnInr(n), sumAmt(appliedOf("credit_note", n.id))])]);
    else if (t === "adj") csvDownload("adjustments_" + tag, [["Date", "Client", "Type", "Side", "Amount INR", "Memo", "Invoice"],
      ...rows.map(a => [a.adj_date, clientName(a.client_id), adjLabel(a), a.side, a.amount_inr, a.memo, a.invoice_id ? invNoOf(a.invoice_id) : ""])]);
    else csvDownload(`to_settle_${todayISO()}.csv`, [["Client", "Unapplied credits INR", "Open items INR", "Overdue INR"], ...rows.map(r => [r.client.name, r2(r.credit), r2(r.open), r2(r.overdue)])]);
  });

  /* ----- Ledger & SOA tab ----- */
  function ledPeriod() {
    if (!$("ledFrom").value) $("ledFrom").value = `${fyOf(todayISO())}-04-01`;
    if (!$("ledTo").value) $("ledTo").value = todayISO();
    return { from: $("ledFrom").value, to: $("ledTo").value };
  }
  $("ledPreset").addEventListener("change", () => {
    const v = $("ledPreset").value, t = todayISO(), fy = fyOf(t); if (!v) return;
    const set = (f, to) => { $("ledFrom").value = f; $("ledTo").value = to; };
    if (v === "fy") set(`${fy}-04-01`, t);
    else if (v === "lfy") set(`${fy - 1}-04-01`, `${fy}-03-31`);
    else if (v === "m") set(`${t.slice(0, 7)}-01`, t);
    else if (v === "lm") { const ym = addMonth(t, -1); set(`${ym}-01`, monthEnd(ym)); }
    else set("2000-01-01", t);
    $("ledPreset").value = ""; renderLedger();
  });
  ["ledFrom", "ledTo"].forEach(id => $(id).addEventListener("change", renderLedger));
  $("ledClient").addEventListener("change", () => { S.ledClient = $("ledClient").value; renderLedger(); });
  function showLedger(clientId) {
    S.ledClient = clientId;
    document.querySelector('#nav [data-tab="led"]').click();
    renderLedger();
  }
  function renderLedger() {
    const { from, to } = ledPeriod();
    $("ledClient").innerHTML = clientOptions(S.ledClient, "All clients — summary");
    $("ledAll").hidden = !!S.ledClient; $("ledOne").hidden = !S.ledClient;
    const data = ledgerData();
    if (!S.ledClient) {
      $("ledTitle").textContent = "Receivables";
      const rows = window.Ledger.receivables(data, to);
      const tot = k => rows.reduce((t, r) => t + (k === "closing" ? r.closing : k === "unapplied" ? r.unapplied : r.ageing[k]), 0);
      $("recBody").innerHTML = rows.length ? rows.map(r => `<tr class="click" data-cl="${r.client.id}">
        <td><b>${esc(r.client.name)}</b>${r.client.active ? "" : ' <span class="small muted">inactive</span>'}</td>
        <td class="num"><b class="${r.closing < -0.005 ? "neg" : ""}">${sg(r.closing)}</b></td><td class="num">${r.unapplied > 0.005 ? money(r.unapplied) : "—"}</td>
        ${["notDue", "d30", "d60", "d90", "d90p"].map(k => `<td class="num ${k !== "notDue" && r.ageing[k] > 0.005 ? "bad" : ""}">${r.ageing[k] > 0.005 ? money(r.ageing[k]) : "—"}</td>`).join("")}
        <td class="small">${r.lastReceipt ? fmtDate(r.lastReceipt) : '<span class="muted">—</span>'}</td>
        <td class="acts"><button class="ghost small" data-soa="${r.client.id}">SOA PDF</button></td></tr>`).join("")
        : `<tr><td colspan="10" class="empty">No clients yet.</td></tr>`;
      $("recFoot").innerHTML = rows.length ? `<tr><td>Total</td><td class="num">${sg(tot("closing"))}</td><td class="num">${money(tot("unapplied"))}</td>${["notDue", "d30", "d60", "d90", "d90p"].map(k => `<td class="num">${money(tot(k))}</td>`).join("")}<td colspan="2"></td></tr>` : "";
      $("recBody").querySelectorAll("tr[data-cl]").forEach(tr => tr.onclick = e => { if (e.target.closest("button")) return; S.ledClient = tr.dataset.cl; renderLedger(); });
      $("recBody").querySelectorAll("[data-soa]").forEach(b => b.onclick = () => savePdf(soaPdf(b.dataset.soa, "2000-01-01", to), soaFile(b.dataset.soa, to)));
      return;
    }
    const L = window.Ledger.clientLedger(data, S.ledClient, { from, to }), c = L.client;
    $("ledTitle").textContent = `Ledger — ${c.name || ""}`;
    $("ledInfo").innerHTML = `${fmtDate(from)} to ${fmtDate(to)} · terms ${c.payment_terms_days ?? 30} days · all amounts INR${c.email_to ? ` · statements go to ${esc(c.email_to)}` : ""}`;
    $("ledKpis").innerHTML = [
      ["Opening balance", sg(L.opening), `as at ${fmtDate(addDays(from, -1))}`],
      ["Debits", money(L.debits), "invoices and charges"],
      ["Credits", money(L.credits), "TDS, receipts, credit notes"],
      ["Closing balance", sg(L.closing), L.closing < -0.005 ? "you owe the client / advance" : `as at ${fmtDate(to)}`],
      ["Overdue", money(L.overdue), `${L.openItems.filter(i => i.days > 0).length} item(s) past due`],
      ["Unapplied credits", money(L.unappliedTotal), L.unappliedTotal > 0.005 && L.openItems.length ? "settle them against open items" : ""]
    ].map(([k, v, s]) => `<div class="card kpi"><div class="k">${k}</div><div class="v">${v}</div><div class="small muted">${esc(s)}</div></div>`).join("");
    $("ledBody").innerHTML = `<tr><td>${fmtDate(from)}</td><td colspan="3"><b>Opening balance</b></td><td></td><td></td><td class="num"><b>${sg(L.opening)}</b></td></tr>` +
      L.entries.map(e => `<tr class="click" data-k="${e.kind}" data-id="${e.id}"><td>${fmtDate(e.date)}</td><td>${esc(e.type)}</td><td class="mono">${esc(e.ref)}</td><td class="small muted">${esc(e.desc)}</td>
        <td class="num">${e.dr ? money(e.dr) : ""}</td><td class="num">${e.cr ? money(e.cr) : ""}</td><td class="num">${sg(e.balance)}</td></tr>`).join("") +
      `<tr><td>${fmtDate(to)}</td><td colspan="3"><b>Closing balance</b></td><td class="num"><b>${money(L.debits)}</b></td><td class="num"><b>${money(L.credits)}</b></td><td class="num"><b>${sg(L.closing)}</b></td></tr>`;
    $("ledBody").querySelectorAll("tr[data-k]").forEach(tr => tr.onclick = () => {
      const id = tr.dataset.id, k = tr.dataset.k;
      if (k === "invoice") openPayments(S.invoices.find(i => i.id === id));
      else if (k === "receipt") openReceipt(S.receipts.find(x => x.id === id));
      else if (k === "credit_note") openCreditNote(S.creditNotes.find(x => x.id === id));
      else openAdjustment(S.adjustments.find(x => x.id === id));
    });
    $("ledOpen").innerHTML = L.openItems.length ? `<table class="list"><tr><th>Item</th><th>Due</th><th class="num">Balance</th><th class="num">Late</th></tr>${L.openItems.map(i => `<tr>
      <td class="mono">${esc(i.ref)}</td><td>${fmtDate(i.due)}</td><td class="num">${money(i.balance)}</td><td class="num ${i.days > 0 ? "bad" : "muted"}">${i.days > 0 ? i.days + " d" : "—"}</td></tr>`).join("")}</table>`
      : `<p class="empty">Nothing outstanding at ${fmtDate(to)}.</p>`;
    $("ledAge").innerHTML = `<div class="ageing">${window.Ledger.AGEING_LABELS.map(([k, l]) => `<div><div class="k">${l}</div><div class="v ${k !== "notDue" && L.ageing[k] > 0.005 ? "bad" : ""}">${money0(L.ageing[k])}</div></div>`).join("")}</div>`;
    $("ledCredits").innerHTML = L.unapplied.length ? `<table class="list">${L.unapplied.map(u => `<tr><td>${esc({ receipt: "Receipt ", credit_note: "Credit note ", adjustment: "" }[u.kind] + u.ref)}</td><td>${fmtDate(u.date)}</td><td class="num neg">${money(u.unapplied)}</td></tr>`).join("")}</table>`
      : `<p class="empty">None.</p>`;
    $("ledSettle").disabled = !(L.unapplied.length && L.openItems.length);
  }
  const soaFile = (cid, to) => `SOA-${safeName(clientName(cid))}-${to}.pdf`;
  function soaPdf(clientId, from, to) {
    const L = window.Ledger.clientLedger(ledgerData(), clientId, { from, to });
    return window.StatementPDF.buildStatementPdf(window.jspdf.jsPDF, { profile: S.profile || {}, client: clientOf(clientId), ledger: L, issued: todayISO() });
  }
  $("ledPdf").addEventListener("click", () => { const { from, to } = ledPeriod(); savePdf(soaPdf(S.ledClient, from, to), soaFile(S.ledClient, to)); });
  $("ledSettle").addEventListener("click", () => openSettle(S.ledClient));
  $("ledAdj").addEventListener("click", () => openAdjustment(null, { clientId: S.ledClient, kind: "opening" }));
  $("ledMail").addEventListener("click", () => { const { from, to } = ledPeriod(); openMailSoa(S.ledClient, from, to); });
  $("ledCsv").addEventListener("click", () => {
    const { from, to } = ledPeriod(), L = window.Ledger.clientLedger(ledgerData(), S.ledClient, { from, to });
    csvDownload(`ledger_${safeName(clientName(S.ledClient))}_${from}_${to}.csv`, [["Date", "Type", "Document", "Particulars", "Debit INR", "Credit INR", "Balance INR"],
      [from, "", "", "Opening balance", "", "", L.opening],
      ...L.entries.map(e => [e.date, e.type, e.ref, e.desc, e.dr || "", e.cr || "", e.balance]),
      [to, "", "", "Closing balance", L.debits, L.credits, L.closing]]);
  });

  /* ----- statement of account by email ----- */
  const SOA_SUBJECT = "Statement of account – {client} – as at {to_date}";
  const SOA_BODY = "Dear Accounts Team,\n\nPlease find attached our statement of account for {period}.\n\nBalance as at {to_date}: INR {closing}\nOf which overdue: INR {overdue}\n\n{open_items}\n\nPayment details:\n{bank_details}\n\nKindly review it and arrange payment of the overdue amount. Please let us know if anything differs from your records.\n\nRegards,\n{name}\n{contact}";
  const lastSoaReq = cid => S.mailReqs.find(r => r.doc_type === "soa" && r.client_id === cid);
  function openMailSoa(clientId, from, to) {
    const c = clientOf(clientId), L = window.Ledger.clientLedger(ledgerData(), clientId, { from, to }), p = S.profile || {};
    S.mailInv = null; S.mailSoa = { clientId, from, to };
    const open = L.openItems.map(i => `${i.ref} dated ${fmtDate(i.date)}, due ${fmtDate(i.due)}: INR ${money(i.balance).slice(1)}${i.days > 0 ? ` (${i.days} days overdue)` : ""}`);
    const v = { client: c.name || "", period: `${fmtDate(from)} to ${fmtDate(to)}`, to_date: fmtDate(to), closing: money(L.closing).slice(1), overdue: money(L.overdue).slice(1),
      open_items: open.length ? "Open items:\n" + open.join("\n") : "There are no open items.", bank_details: bankText(), name: p.name || "", contact: p.contact || "" };
    $("mailTitle").textContent = `Email statement — ${c.name || ""}`;
    $("mTo").value = c.email_to || ""; $("mCc").value = c.email_cc || "";
    $("mSubj").value = fillTpl(SOA_SUBJECT, v); $("mBody").value = fillTpl(SOA_BODY, v);
    const r = lastSoaReq(clientId), pending = reqPending(r), stuck = reqStuck(r);
    $("mailInfo").innerHTML = stuck ? `<span style="color:var(--bad)">A previous run stopped before sending a statement. Cancel it below and send again.</span>`
      : pending ? `<b>A statement is already queued</b> for this client (${new Date(r.requested_at).toLocaleString()}).`
      : r && r.status === "failed" ? `<span style="color:var(--bad)">Last statement email failed: ${esc(r.error)}</span>`
      : r && r.status === "sent" ? `Last statement emailed on ${fmtDate((r.processed_at || r.requested_at).slice(0, 10))}.` : "";
    $("mailHint").textContent = "\"Send\" queues it: the mail job builds this statement (same period) and emails it from your address within about 10–15 minutes, with a copy to you. \"Use my email app\" downloads the PDF and opens a draft.";
    $("mailCancelQ").hidden = !(r && (r.status === "queued" || stuck));
    $("mailSend").disabled = !!pending;
    $("mailDlg").showModal();
  }

  /* ---------------- expenses ---------------- */
  function renderExpenses() {
    const cats = new Set(DEFAULT_CATS); S.expenses.forEach(x => cats.add(x.category));
    const cur = $("expCat").value;
    $("expCat").innerHTML = `<option value="">All categories</option>` + [...cats].sort().map(c => `<option ${c === cur ? "selected" : ""}>${esc(c)}</option>`).join("");
    $("catList").innerHTML = [...cats].sort().map(c => `<option value="${esc(c)}">`).join("");
    const vias = new Set(["Card", "UPI", "Cash", "Bank transfer"]); S.expenses.forEach(x => x.paid_via && vias.add(x.paid_via));
    $("viaList").innerHTML = [...vias].map(v => `<option value="${esc(v)}">`).join("");

    const rows = filteredExpenses();
    const tot = {}; rows.forEach(x => tot[x.currency] = (tot[x.currency] || 0) + +x.amount);
    const totINR = rows.reduce((s, x) => s + expINR(x), 0);
    $("expTotals").textContent = rows.length ? `${rows.length} entries · ${money(totINR)} in INR` + (Object.keys(tot).some(k => k !== "INR") ? " (" + Object.entries(tot).map(([k, v]) => money(v, k)).join(" + ") + ")" : "") : "";
    pruneExpSel();
    $("expBody").innerHTML = rows.length ? rows.map(x => `<tr>
      <td>${billable(x) ? `<input type="checkbox" data-xsel="${x.id}" style="width:auto" aria-label="Select for invoice"${S.expSel.has(x.id) ? " checked" : ""}>` : ""}</td>
      <td>${fmtDate(x.expense_date)}</td><td>${esc(x.category)}</td><td>${esc(x.description)}${x.paid_via ? `<div class="small muted">${esc(x.paid_via)}</div>` : ""}${x.invoice_id ? `<div class="small"><span class="pill paid">billed on #${esc(invNoOf(x.invoice_id) || "?")}</span></div>` : ""}</td>
      <td>${x.client_id ? esc(clientName(x.client_id)) : '<span class="muted">—</span>'}</td>
      <td class="num">${money(x.amount, x.currency)}${x.currency !== "INR" ? `<div class="small muted">${money(expINR(x))} @ ${+x.fx_rate}</div>` : ""}</td>
      <td>${x.receipt_path ? `<button class="ghost small" data-rcpt="${x.id}">View</button>` : '<span class="muted small">none</span>'}</td>
      <td class="acts"><button class="ghost small" data-xcopy="${x.id}" title="New expense with the same details">Copy</button> <button class="ghost small" data-xedit="${x.id}">Edit</button></td></tr>`).join("")
      : `<tr><td colspan="8" class="empty">No expenses for this filter.</td></tr>`;
    $("expBody").querySelectorAll("[data-xedit]").forEach(b => b.onclick = () => openExpense(S.expenses.find(x => x.id === b.dataset.xedit)));
    $("expBody").querySelectorAll("[data-xcopy]").forEach(b => b.onclick = () => openExpense(S.expenses.find(x => x.id === b.dataset.xcopy), true));
    $("expBody").querySelectorAll("[data-rcpt]").forEach(b => b.onclick = () => viewReceipt(S.expenses.find(x => x.id === b.dataset.rcpt)));
    $("expBody").querySelectorAll("[data-xsel]").forEach(c => c.addEventListener("change", () => {
      if (c.checked) S.expSel.add(c.dataset.xsel); else S.expSel.delete(c.dataset.xsel);
      renderExpSel();
    }));
    renderExpSel();
  }
  function filteredExpenses() {
    const m = $("expMonth").value, c = $("expCat").value, b = $("expBilled").value;
    return S.expenses.filter(x => (m ? x.expense_date.startsWith(m) : inFY(x.expense_date, S.fy)) && (!c || x.category === c)
      && (!b || (b === "billable" ? billable(x) : b === "billed" ? !!x.invoice_id : !x.client_id)));
  }

  /* ----- billable expenses → a new special invoice ----- */
  // billable = booked against a client and not yet on an invoice
  const billable = x => !!x.client_id && !x.invoice_id;
  const selectedExpenses = () => S.expenses.filter(x => S.expSel.has(x.id));
  // forget anything that has since been billed, deleted, or unassigned from its client
  function pruneExpSel() { [...S.expSel].forEach(id => { const x = S.expenses.find(e => e.id === id); if (!billable(x || {})) S.expSel.delete(id); }); }
  function renderExpSel() {
    const sel = selectedExpenses(), boxes = [...$("expBody").querySelectorAll("[data-xsel]")];
    $("expAll").disabled = !boxes.length;
    $("expAll").checked = boxes.length > 0 && boxes.every(b => b.checked);
    $("expInvoice").disabled = !sel.length;
    $("expInvoice").textContent = sel.length ? `Create invoice (${sel.length})` : "Create invoice";
    const names = [...new Set(sel.map(x => clientName(x.client_id)))];
    $("expSelInfo").textContent = sel.length
      ? `${sel.length} selected · ${money(sel.reduce((t, x) => t + expINR(x), 0))} · ${names.join(", ")}${names.length > 1 ? " — one invoice covers one client" : ""}`
      : "";
  }
  $("expAll").addEventListener("change", () => {
    [...$("expBody").querySelectorAll("[data-xsel]")].forEach(b => {
      b.checked = $("expAll").checked;
      if (b.checked) S.expSel.add(b.dataset.xsel); else S.expSel.delete(b.dataset.xsel);
    });
    renderExpSel();
  });
  $("expInvoice").addEventListener("click", () => {
    const sel = selectedExpenses();
    if (!sel.length) return;
    const ids = [...new Set(sel.map(x => x.client_id))];
    if (ids.length > 1) return toast(`One invoice covers one client. You've picked expenses for ${ids.map(clientName).join(" and ")} — tick just one client's.`, true);
    const client = S.clients.find(c => c.id === ids[0]);
    if (!client) return toast("That client no longer exists.", true);
    if (!client.active) return toast(`${client.name} is inactive — make the client active first.`, true);
    const cur = client.currency || "INR", info = cur === "INR" ? { rate: 1 } : rateOn(cur, todayISO());
    if (!info) return toast(`No ${cur} → INR rate on file for today — add one in Settings first.`, true);
    openInvoice(null, "special", client.id);
    $("fTds").value = 0;   // reimbursements only, so nothing for the client to deduct
    dropBlankFirstLine();
    sel.forEach(x => $("items").appendChild(itemRow(expenseLine(x, cur, info.rate))));
    if (!$("fNotes").value.trim()) $("fNotes").value = "Reimbursement of expenses incurred on your behalf. Supporting bills attached.";
    calcSums();
    toast(`${sel.length} expense${sel.length > 1 ? "s" : ""} added — check the lines and Save.`);
  });

  $("expMonth").addEventListener("change", renderExpenses);
  $("expCat").addEventListener("change", renderExpenses);
  $("expBilled").addEventListener("change", renderExpenses);
  $("newExp").addEventListener("click", () => openExpense(null));
  $("expCsv").addEventListener("click", () => {
    const rows = filteredExpenses();
    csvDownload(`expenses_${$("expMonth").value || fyLabel(S.fy).replace(" ", "_")}.csv`, [["Date", "Category", "Description", "Paid via", "Client", "Amount", "Currency", "Rate to INR", "Amount INR", "Receipt"],
      ...rows.map(x => [x.expense_date, x.category, x.description, x.paid_via, x.client_id ? clientName(x.client_id) : "", x.amount, x.currency, x.fx_rate || 1, expINR(x), x.receipt_path ? "yes" : ""])]);
  });
  function openExpense(x, clone) {
    S.editExp = clone ? null : (x || null);
    $("expDlgTitle").textContent = clone ? "New expense (copy)" : x ? "Edit expense" : "Add expense";
    $("eClient").innerHTML = `<option value="">— none —</option>` + S.clients.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
    $("eDate").value = x && !clone ? x.expense_date : todayISO(); $("eCat").value = x ? x.category : "";
    $("eVia").value = x ? x.paid_via || "" : ""; $("eDesc").value = x ? x.description || "" : "";
    $("eCur").innerHTML = curOptions(x ? x.currency : "INR");
    $("eAmt").value = x ? x.amount : ""; $("eClient").value = x?.client_id || "";
    $("eFx").value = x ? x.fx_rate || 1 : 1; S.eFxAuto = !x || !!clone; syncEFx(!x || !!clone);
    $("eFile").value = "";
    $("eFileNow").textContent = clone ? "Copied from an existing expense — dated today, attach this bill's receipt." :
      x?.receipt_path ? "A receipt is attached. Choosing a new file replaces it." : "";
    if (x && !clone && x.invoice_id) $("eFileNow").textContent += ` Billed on invoice #${invNoOf(x.invoice_id) || "?"}.`;
    $("expDelete").hidden = !x || !!clone; $("expDup").hidden = !x || !!clone;
    $("expDlg").dataset.src = x ? x.id : "";
    $("expDlg").showModal();
  }
  function syncEFx(force) {
    const cur = $("eCur").value; $("eFxWrap").hidden = cur === "INR"; $("eCurLbl").textContent = cur;
    if (cur === "INR") $("eFx").value = 1;
    else if (force || S.eFxAuto) { const r = rateOn(cur, $("eDate").value); $("eFx").value = r ? r.rate : ""; }
    const amt = +$("eAmt").value || 0, fx = +$("eFx").value || 0;
    $("eInr").textContent = cur === "INR" ? "" : (fx ? `= ${money(amt * fx)}` : `No ${cur} rate on file — enter one.`);
  }
  $("eCur").addEventListener("change", () => { S.eFxAuto = true; syncEFx(true); });
  $("eDate").addEventListener("change", () => syncEFx(false));
  $("eAmt").addEventListener("input", () => syncEFx(false));
  $("eFx").addEventListener("input", () => { S.eFxAuto = false; syncEFx(false); });
  $("expForm").addEventListener("submit", async e => {
    e.preventDefault(); $("expSave").disabled = true;
    try {
      const rec = {
        expense_date: $("eDate").value, category: $("eCat").value.trim(), description: $("eDesc").value.trim(),
        amount: Number($("eAmt").value), currency: $("eCur").value, paid_via: $("eVia").value.trim(), client_id: $("eClient").value || null,
        fx_rate: $("eCur").value === "INR" ? 1 : Number($("eFx").value) || 0
      };
      if (rec.currency !== "INR" && !(rec.fx_rate > 0)) throw new Error(`enter the ${rec.currency} → INR rate`);
      const file = $("eFile").files[0];
      if (file) {
        if (file.size > 10 * 1024 * 1024) throw new Error("Receipt is over 10 MB");
        const path = `${S.user.id}/${Date.now()}-${file.name.replace(/[^\w.\-]+/g, "_")}`;
        const up = await sb.storage.from("receipts").upload(path, file, { upsert: false });
        if (up.error) throw up.error;
        if (S.editExp?.receipt_path) await sb.storage.from("receipts").remove([S.editExp.receipt_path]);
        rec.receipt_path = path;
      }
      const q = S.editExp ? sb.from("expenses").update(rec).eq("id", S.editExp.id) : sb.from("expenses").insert(rec);
      const { error } = await q; if (error) throw error;
      $("expDlg").close(); toast("Expense saved"); await loadAll();
    } catch (err) { fail(err, "Couldn't save expense"); }
    finally { $("expSave").disabled = false; }
  });
  $("expDup").addEventListener("click", () => { const x = S.editExp; if (!x) return; $("expDlg").close(); openExpense(x, true); });
  $("expDelete").addEventListener("click", async () => {
    const x = S.editExp; if (!x || !confirm(x.invoice_id ? `This expense is billed on #${invNoOf(x.invoice_id)}. Delete it anyway? (Remove its line from that invoice too.)` : "Delete this expense?")) return;
    if (x.receipt_path) await sb.storage.from("receipts").remove([x.receipt_path]);
    const { error } = await sb.from("expenses").delete().eq("id", x.id);
    if (error) return fail(error, "Couldn't delete");
    $("expDlg").close(); toast("Deleted"); loadAll();
  });
  async function viewReceipt(x) {
    const { data, error } = await sb.storage.from("receipts").createSignedUrl(x.receipt_path, 300);
    if (error) return fail(error, "Couldn't open receipt");
    window.open(data.signedUrl, "_blank", "noopener");
  }

  /* ---------------- clients ---------------- */
  function renderClients() {
    $("cliBody").innerHTML = S.clients.length ? S.clients.map(c => `<tr>
      <td><b>${esc(c.name)}</b><div class="small muted">${esc(c.address)}</div></td>
      <td>${Number(c.monthly_rate) > 0 ? money(c.monthly_rate, c.currency || "INR") : '<span class="muted">—</span>'}</td>
      <td>${Number(c.tds_pct) || 0}%</td>
      <td>${c.payment_terms_days ?? 30} days</td>
      <td class="num">${(() => { const b = window.Ledger.clientLedger(ledgerData(), c.id, { to: todayISO() }); return `${sg(b.closing)}${b.overdue > 0.005 ? `<div class="small bad">${money(b.overdue)} overdue</div>` : ""}`; })()}</td>
      <td>${c.active ? "Active" : '<span class="muted">Inactive</span>'}${c.auto_invoice && c.active ? ' <span class="pill paid">auto-email</span>' : ""}</td>
      <td class="acts"><button class="ghost small" data-cled="${c.id}">Ledger</button> <button class="ghost small" data-cedit="${c.id}">Edit</button></td></tr>`).join("")
      : `<tr><td colspan="7" class="empty">No clients yet.</td></tr>`;
    $("cliBody").querySelectorAll("[data-cedit]").forEach(b => b.onclick = () => openClient(S.clients.find(c => c.id === b.dataset.cedit)));
    $("cliBody").querySelectorAll("[data-cled]").forEach(b => b.onclick = () => showLedger(b.dataset.cled));
  }
  $("newCli").addEventListener("click", () => openClient(null));
  const DEFAULT_SUBJECT = "Invoice {invoice_no} – {description} – {month}";
  const DEFAULT_BODY = "Dear Accounts Team,\n\nPlease find attached invoice {invoice_no} dated {invoice_date} for {description} for {month}.\n\nInvoice value: {currency} {gross}\nLess TDS @ {tds_pct}%: {currency} {tds}\nNet payable: {currency} {net}\n\nPayment details:\n{bank_details}\n\nKindly process the payment at your earliest convenience.\n\nRegards,\n{name}\n{contact}";
  function syncAuto() {
    $("autoFields").hidden = !$("cAuto").checked;
    const ym = $("cAutoFrom").value;
    $("cAutoHint").textContent = ym ? `First automatic invoice: ${monthLabel(ym)}, dated ${fmtDate(monthEnd(ym))}, emailed on 1 ${MONTHS[+addMonth(ym, 1).slice(5) - 1]} ${addMonth(ym, 1).slice(0, 4)}.` : "";
  }
  $("cAuto").addEventListener("change", syncAuto);
  $("cAutoFrom").addEventListener("change", syncAuto);
  function openClient(c) {
    S.editCli = c || null;
    $("cliDlgTitle").textContent = c ? "Edit client" : "Add client";
    $("cName").value = c?.name || ""; $("cAddr").value = c?.address || ""; $("cGst").value = c?.gstin || "";
    $("cTds").value = c?.tds_pct ?? 0; $("cRate").value = c?.monthly_rate ?? ""; $("cTerms").value = c?.payment_terms_days ?? 30;
    $("cCur").innerHTML = curOptions(c?.currency || "INR");
    $("cTitle").value = c?.monthly_title ?? "IT Support Services – ERP (Oracle APEX)";
    $("cDetail").value = c?.monthly_detail ?? "Monthly ERP support, maintenance and development for {month}.";
    $("cActive").checked = c ? c.active : true;
    $("cAuto").checked = !!c?.auto_invoice;
    $("cAutoFrom").value = c?.auto_from_month ? c.auto_from_month.slice(0, 7) : addMonth(todayISO(), 0);
    $("cTo").value = c?.email_to || ""; $("cCc").value = c?.email_cc || "";
    $("cSubj").value = c?.email_subject ?? DEFAULT_SUBJECT; $("cBody").value = c?.email_body ?? DEFAULT_BODY;
    syncAuto();
    $("cliDlg").showModal();
  }
  $("cliForm").addEventListener("submit", async e => {
    e.preventDefault();
    const rec = { name: $("cName").value.trim(), address: $("cAddr").value.trim(), gstin: $("cGst").value.trim(),
      tds_pct: Number($("cTds").value) || 0, currency: $("cCur").value || "INR", payment_terms_days: Math.max(0, Math.round(Number($("cTerms").value) || 0)), monthly_rate: $("cRate").value === "" ? null : Number($("cRate").value),
      monthly_title: $("cTitle").value.trim(), monthly_detail: $("cDetail").value.trim(), active: $("cActive").checked,
      auto_invoice: $("cAuto").checked, auto_from_month: $("cAutoFrom").value ? $("cAutoFrom").value + "-01" : null,
      email_to: $("cTo").value.trim(), email_cc: $("cCc").value.trim(), email_subject: $("cSubj").value, email_body: $("cBody").value };
    if (rec.auto_invoice && !rec.email_to) return toast("Add an 'Email to' address for automatic invoices.", true);
    if (rec.auto_invoice && !(rec.monthly_rate > 0)) return toast("Set the monthly fee for automatic invoices.", true);
    const q = S.editCli ? sb.from("clients").update(rec).eq("id", S.editCli.id) : sb.from("clients").insert(rec);
    const { error } = await q; if (error) return fail(error, "Couldn't save client");
    $("cliDlg").close(); toast("Client saved"); loadAll();
  });

  /* ---------------- settings ---------------- */
  const PF = { pfName: "name", pfTitle: "title", pfAddress: "address", pfContact: "contact", pfPan: "pan", pfAccName: "account_name", pfBank: "bank_name", pfAccNo: "account_no", pfIfsc: "ifsc", pfFooter: "footer" };
  function renderSettings() {
    const p = S.profile || {}; Object.entries(PF).forEach(([id, k]) => $(id).value = p[k] ?? (k === "footer" ? "Invoice for professional consultancy services" : ""));
    renderSeries(); renderRates();
  }
  function renderSeries() {
    const today = todayISO();
    $("seriesBody").innerHTML = SERIES_KINDS.map(k => { const s = seriesFor(k); return `<tr data-k="${k}">
      <td><input data-s="name" value="${esc(s.name)}" style="min-width:140px"><div class="small muted">${k}</div></td>
      <td><input data-s="prefix" value="${esc(s.prefix)}" style="width:90px"></td>
      <td><input data-s="pattern" value="${esc(s.pattern)}" style="min-width:220px"></td>
      <td><input data-s="next_seq" type="number" min="1" value="${esc(s.next_seq)}" style="width:80px"></td>
      <td><select data-s="reset_every">${[["never", "Never"], ["fy", "Each financial year"], ["year", "Each calendar year"], ["month", "Each month"]].map(([v, l]) => `<option value="${v}" ${s.reset_every === v ? "selected" : ""}>${l}</option>`).join("")}</select></td>
      <td class="mono" data-preview></td>
      <td class="acts"><button class="small" type="button" data-save>Save</button></td></tr>`; }).join("");
    $("seriesBody").querySelectorAll("tr").forEach(tr => {
      const read = () => { const o = { ...seriesFor(tr.dataset.k) }; tr.querySelectorAll("[data-s]").forEach(i => o[i.dataset.s] = i.type === "number" ? +i.value || 1 : i.value); return o; };
      const prev = () => {
        const o = read(), orig = seriesFor(tr.dataset.k);
        if (o.next_seq !== +orig.next_seq || o.reset_every !== orig.reset_every || o.pattern !== orig.pattern) o.last_reset_key = null;
        tr.querySelector("[data-preview]").textContent = "#" + previewNo(tr.dataset.k, today, null, o) + (usesSeq(o.pattern) ? "" : "");
      };
      tr.querySelectorAll("[data-s]").forEach(i => i.addEventListener("input", prev)); prev();
      tr.querySelector("[data-save]").onclick = async () => {
        const o = read(), orig = seriesFor(tr.dataset.k);
        if (!o.pattern.trim()) return toast("Pattern can't be empty.", true);
        if (!/\{(SEQ|DD)/.test(o.pattern) && !confirm("This pattern has no {SEQ} or {DD}, so most invoices will need a -2, -3 suffix. Save anyway?")) return;
        const rec = { kind: o.kind, name: o.name.trim(), prefix: o.prefix, pattern: o.pattern.trim(), next_seq: +o.next_seq || 1, reset_every: o.reset_every, updated_at: new Date().toISOString() };
        if (rec.next_seq !== +orig.next_seq || rec.reset_every !== orig.reset_every || rec.pattern !== orig.pattern) rec.last_reset_key = null;
        const { error } = await sb.from("number_series").upsert({ user_id: S.user.id, ...rec }, { onConflict: "user_id,kind" });
        if (error) return fail(error, "Couldn't save series");
        toast(`${rec.name} saved`); loadAll();
      };
    });
  }
  function renderRates() {
    $("rCur").innerHTML = currencyList().filter(c => c !== "INR").map(c => `<option>${c}</option>`).join("");
    if (!$("rDate").value) $("rDate").value = todayISO();
    $("rateBody").innerHTML = S.rates.length ? S.rates.map(r => {
      const latest = rateOn(r.currency, todayISO());
      return `<tr><td><b>${esc(r.currency)}</b>${latest && latest.date === r.rate_date ? ' <span class="pill paid">current</span>' : ""}</td>
      <td>${fmtDate(r.rate_date)}</td><td class="num">${(+r.rate).toLocaleString("en-IN", { maximumFractionDigits: 6 })}</td><td class="small muted">${esc(r.note)}</td>
      <td class="acts"><button class="danger small" type="button" data-rdel="${r.id}">Delete</button></td></tr>`; }).join("")
      : `<tr><td colspan="5" class="empty">No exchange rates yet. Add one above to bill or record expenses in another currency.</td></tr>`;
    $("rateBody").querySelectorAll("[data-rdel]").forEach(b => b.onclick = async () => {
      if (!confirm("Delete this rate? Documents already saved keep the rate they used.")) return;
      const { error } = await sb.from("exchange_rates").delete().eq("id", b.dataset.rdel);
      if (error) return fail(error, "Couldn't delete rate"); loadAll();
    });
  }
  $("rateForm").addEventListener("submit", async e => {
    e.preventDefault();
    const rec = { currency: $("rCur").value, rate_date: $("rDate").value, rate: Number($("rRate").value), note: $("rNote").value.trim() };
    if (!(rec.rate > 0)) return toast("Rate must be more than zero.", true);
    const { error } = await sb.from("exchange_rates").upsert({ user_id: S.user.id, ...rec }, { onConflict: "user_id,currency,rate_date" });
    if (error) return fail(error, "Couldn't save rate");
    $("rRate").value = ""; $("rNote").value = ""; toast(`1 ${rec.currency} = ${rec.rate} INR from ${fmtDate(rec.rate_date)}`); loadAll();
  });
  $("profileForm").addEventListener("submit", async e => {
    e.preventDefault();
    const rec = { user_id: S.user.id, updated_at: new Date().toISOString() };
    Object.entries(PF).forEach(([id, k]) => rec[k] = $(id).value.trim());
    const { error } = await sb.from("profile").upsert(rec);
    if (error) return fail(error, "Couldn't save settings");
    toast("Settings saved"); loadAll();
  });
})();
