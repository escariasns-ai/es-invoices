/*
 * statement-pdf.js — Statement of Account, payment receipt and credit note PDFs,
 * in the same green template as invoice-pdf.js. Browser (window.StatementPDF) and Node (require).
 *
 * buildStatementPdf(jsPDF, { profile, client, ledger })          ledger = Ledger.clientLedger(...)
 * buildReceiptPdf(jsPDF,   { profile, client, receipt, applied: [{ ref, date, amount }], unapplied })
 * buildCreditNotePdf(jsPDF,{ profile, client, note, invoiceNo })
 */
(function (root) {
  "use strict";
  const IP = typeof module !== "undefined" && module.exports ? require("./invoice-pdf.js") : root.InvoicePDF;
  const GREEN = [31, 91, 79], TINT = [234, 243, 240], PANEL = [248, 250, 251], RED = [180, 35, 24];
  const INK = [38, 50, 56], MUTED = [102, 112, 133], BORDER = [208, 216, 222], WHITE = [255, 255, 255];
  const SM = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const PAGE_W = 612, PAGE_H = 792, L = 43.2, R = PAGE_W - 43.2, W = R - L;
  const sd = iso => iso ? `${iso.slice(8, 10)}-${SM[+iso.slice(5, 7) - 1]}-${iso.slice(0, 4)}` : "";
  const amt = n => IP.inr(Math.round(Number(n || 0) * 100) / 100, "INR");
  const amt2 = n => Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const signed = n => (n < 0 ? "(" + amt2(-n) + ") Cr" : amt2(n) + (n > 0 ? " Dr" : ""));

  function kit(doc) {
    const font = (style, size, color) => { doc.setFont("helvetica", style); doc.setFontSize(size); doc.setTextColor(...color); };
    const lines = (txt, width) => doc.splitTextToSize(String(txt || ""), width);
    return { font, lines, lh: s => s * 1.28 };
  }

  // letterhead + title + right-hand meta lines; returns the y below the rule
  function header(doc, p, title, meta) {
    const { font, lines } = kit(doc);
    let y = 52;
    font("bold", 17, GREEN); doc.text((p.name || "").toUpperCase(), L, y);
    font("bold", title.length > 14 ? 18 : 23, GREEN); doc.text(title, R, y + 2, { align: "right" });
    y += 14;
    font("normal", 9.5, MUTED); if (p.title) doc.text(p.title, L, y);
    let ly = y + 10;
    font("normal", 8, MUTED);
    if (p.address) lines("Address: " + p.address, W / 2).forEach(s => { doc.text(s, L, ly); ly += 10; });
    if (p.contact) lines("Email / Phone: " + p.contact, W / 2).forEach(s => { doc.text(s, L, ly); ly += 10; });
    let ry = y;
    meta.forEach(([k, v, bold]) => {
      font("bold", 8.5, bold ? RED : INK);
      doc.text(v, R, ry, { align: "right" });
      const vw = doc.getStringUnitWidth(v) * 8.5;
      font("normal", 8.5, MUTED); doc.text(k + " ", R - vw, ry, { align: "right" });
      ry += 11;
    });
    y = Math.max(ly, ry) + 2;
    doc.setDrawColor(...GREEN); doc.setLineWidth(1); doc.line(L, y, R, y);
    return y;
  }

  // two boxes: client on the left, a label/value panel on the right
  function partyBoxes(doc, leftLabel, c, rightLabel, rightRows, y) {
    const { font, lines, lh } = kit(doc);
    const half = W / 2, billLines = lines(c.address || "", half - 16);
    if (c.gstin) billLines.push("GSTIN: " + c.gstin);
    const boxH = Math.max(22 + lh(9.5) + billLines.length * lh(8.5), 26 + rightRows.length * lh(8.5));
    doc.setLineWidth(0.6); doc.setDrawColor(...BORDER);
    doc.setFillColor(...TINT); doc.rect(L, y, half, boxH, "FD");
    doc.setFillColor(...PANEL); doc.rect(L + half, y, half, boxH, "FD");
    font("bold", 7.5, GREEN); doc.text(leftLabel, L + 7, y + 12); doc.text(rightLabel, L + half + 7, y + 12);
    font("bold", 9.5, INK); doc.text(lines(c.name || "", half - 14)[0] || "", L + 7, y + 25);
    font("normal", 8, MUTED);
    billLines.forEach((s, i) => doc.text(s, L + 7, y + 25 + lh(9.5) - 1 + i * lh(8.5)));
    rightRows.forEach(([k, v], i) => {
      font("normal", 8, MUTED); doc.text(k, L + half + 7, y + 25 + i * lh(8.5));
      font("bold", 8, INK); doc.text(v, R - 7, y + 25 + i * lh(8.5), { align: "right" });
    });
    return y + boxH;
  }

  function bankLines(p) {
    return [p.account_name && "Account Name: " + p.account_name, p.bank_name && "Bank: " + p.bank_name,
      p.account_no && "Account No.: " + p.account_no, p.ifsc && "IFSC: " + p.ifsc].filter(Boolean);
  }

  function footer(doc, p, text) {
    const { font } = kit(doc);
    const n = doc.getNumberOfPages();
    for (let i = 1; i <= n; i++) {
      doc.setPage(i);
      font("normal", 7, MUTED);
      doc.text(text || p.footer || "", PAGE_W / 2, PAGE_H - 26, { align: "center" });
      if (n > 1) doc.text(`Page ${i} of ${n}`, R, PAGE_H - 26, { align: "right" });
    }
  }

  /* generic table with page breaks; cols: [{ h, w, align, bold }] (w as fraction of W) */
  function table(doc, cols, rows, y, opts = {}) {
    const { font, lines, lh } = kit(doc);
    const xs = []; let x = L; cols.forEach(c => { xs.push(x); x += c.w * W; });
    const head = () => {
      doc.setFillColor(...GREEN); doc.rect(L, y, W, 18, "F");
      font("bold", 7.8, WHITE);
      cols.forEach((c, i) => {
        const cx = c.align === "right" ? xs[i] + c.w * W - 5 : xs[i] + 5;
        doc.text(c.h, cx, y + 12, { align: c.align === "right" ? "right" : "left" });
      });
      y += 18;
    };
    head();
    rows.forEach(row => {
      font("normal", 8, INK);
      const cells = row.cells.map((v, i) => cols[i].wrap ? lines(v, cols[i].w * W - 10) : [String(v ?? "")]);
      const h = Math.max(16, 6 + Math.max(...cells.map(c => c.length)) * lh(8));
      if (y + h > PAGE_H - 60) { doc.addPage(); y = 50; head(); }
      if (row.fill) { doc.setFillColor(...row.fill); doc.rect(L, y, W, h, "F"); }
      doc.setDrawColor(...BORDER); doc.setLineWidth(0.5); doc.line(L, y + h, R, y + h);
      cells.forEach((cl, i) => {
        const c = cols[i];
        font(row.bold || c.bold ? "bold" : "normal", 8, row.color || (c.muted ? MUTED : INK));
        cl.forEach((s, k) => {
          const cx = c.align === "right" ? xs[i] + c.w * W - 5 : xs[i] + 5;
          doc.text(s, cx, y + 11 + k * lh(8), { align: c.align === "right" ? "right" : "left" });
        });
      });
      y += h;
    });
    if (opts.border !== false) { doc.setDrawColor(...BORDER); doc.setLineWidth(0.6); }
    return y;
  }

  function ensure(doc, y, need) { if (y + need > PAGE_H - 60) { doc.addPage(); return 50; } return y; }

  /* ---------------- Statement of Account ---------------- */
  function buildStatementPdf(jsPDF, data) {
    const p = data.profile || {}, c = data.client || {}, Lg = data.ledger;
    const doc = new jsPDF({ unit: "pt", format: "letter" });
    const { font, lines, lh } = kit(doc);
    // "all time" statements start at the first entry rather than an arbitrary early date
    const start = Math.abs(Lg.opening) < 0.005 && Lg.entries.length && Lg.entries[0].date > Lg.from ? Lg.entries[0].date : Lg.from;
    let y = header(doc, p, "STATEMENT OF ACCOUNT", [
      ["Period:", `${sd(start)} to ${sd(Lg.to)}`],
      ["Statement date:", sd(data.issued || Lg.to)],
      ["Currency:", "INR"]
    ]);
    y += 12;
    const due = Math.max(0, Lg.closing);
    y = partyBoxes(doc, "STATEMENT FOR", c, "ACCOUNT SUMMARY", [
      ["Opening balance", signed(Lg.opening)],
      ["Invoiced and other debits", amt2(Lg.debits)],
      ["Payments, TDS and credits", amt2(Lg.credits)],
      ["Closing balance", signed(Lg.closing)],
      ["Of which overdue", amt2(Lg.overdue)]
    ], y) + 14;

    // amount due banner
    doc.setFillColor(...(Lg.overdue > 0.005 ? [254, 243, 242] : TINT)); doc.setDrawColor(...BORDER);
    doc.rect(L, y, W, 26, "FD");
    font("bold", 10, Lg.overdue > 0.005 ? RED : GREEN);
    doc.text(Lg.closing < -0.005 ? "Credit balance in your favour" : "Total amount due", L + 8, y + 17);
    doc.text("INR " + amt2(Math.abs(Lg.closing)), R - 8, y + 17, { align: "right" });
    y += 40;

    // ledger
    font("bold", 9.5, GREEN); doc.text("ACCOUNT ACTIVITY", L, y); y += 8;
    const rows = [{ cells: [sd(start), "", "Opening balance", "", "", signed(Lg.opening)], bold: true, fill: PANEL }];
    Lg.entries.forEach(e => rows.push({ cells: [sd(e.date), e.type + (e.ref ? " " + e.ref : ""), e.desc,e.dr ? amt2(e.dr) : "", e.cr ? amt2(e.cr) : "", signed(e.balance)] }));
    rows.push({ cells: [sd(Lg.to), "", "Closing balance", amt2(Lg.debits), amt2(Lg.credits), signed(Lg.closing)], bold: true, fill: TINT, color: GREEN });
    const cols = [{ h: "Date", w: 0.11 }, { h: "Document", w: 0.2, wrap: true }, { h: "Particulars", w: 0.31, wrap: true, muted: true },
      { h: "Debit", w: 0.12, align: "right" }, { h: "Credit", w: 0.12, align: "right" }, { h: "Balance", w: 0.14, align: "right", bold: true }];
    y = table(doc, cols, rows, y) + 18;

    // open items
    if (Lg.openItems.length) {
      y = ensure(doc, y, 80);
      font("bold", 9.5, GREEN); doc.text("OUTSTANDING ITEMS", L, y); y += 8;
      y = table(doc, [{ h: "Document", w: 0.2 }, { h: "Date", w: 0.13 }, { h: "Due date", w: 0.13 }, { h: "Amount", w: 0.15, align: "right" },
        { h: "Settled", w: 0.14, align: "right" }, { h: "Balance", w: 0.14, align: "right", bold: true }, { h: "Overdue", w: 0.11, align: "right" }],
      Lg.openItems.map(i => ({ cells: [i.ref, sd(i.date), sd(i.due), amt2(i.total), amt2(i.settled), amt2(i.balance), i.days > 0 ? i.days + " days" : "—"], color: i.days > 0 ? RED : undefined })), y) + 14;
    }
    if (Lg.unapplied.length) {
      y = ensure(doc, y, 60);
      font("bold", 9.5, GREEN); doc.text("UNAPPLIED CREDITS (ON ACCOUNT)", L, y); y += 8;
      y = table(doc, [{ h: "Document", w: 0.3 }, { h: "Date", w: 0.16 }, { h: "Amount", w: 0.18, align: "right" }, { h: "Applied", w: 0.18, align: "right" }, { h: "Unapplied", w: 0.18, align: "right", bold: true }],
        Lg.unapplied.map(u => ({ cells: [({ receipt: "Receipt ", credit_note: "Credit note ", adjustment: "" }[u.kind] || "") + u.ref, sd(u.date), amt2(u.total), amt2(u.applied), amt2(u.unapplied)] })), y) + 14;
    }

    // ageing
    y = ensure(doc, y, 60);
    font("bold", 9.5, GREEN); doc.text("AGEING", L, y); y += 8;
    const A = Lg.ageing;
    y = table(doc, [{ h: "Not yet due", w: 1 / 6, align: "right" }, { h: "1–30 days", w: 1 / 6, align: "right" }, { h: "31–60 days", w: 1 / 6, align: "right" },
      { h: "61–90 days", w: 1 / 6, align: "right" }, { h: "Over 90 days", w: 1 / 6, align: "right" }, { h: "Total open", w: 1 / 6, align: "right", bold: true }],
    [{ cells: [amt2(A.notDue), amt2(A.d30), amt2(A.d60), amt2(A.d90), amt2(A.d90p), amt2(A.total)] }], y) + 18;

    // bank + note
    const bl = bankLines(p);
    const note = data.note || "Please check this statement against your records and let us know of any difference within 15 days. Payments received after the statement date are not shown.";
    font("normal", 7.8, MUTED);
    const nl = lines(note, W / 2 - 14);
    const h = Math.max(bl.length, nl.length, 2) * lh(7.8) + 24;
    y = ensure(doc, y, h);
    doc.setDrawColor(...BORDER); doc.setFillColor(...PANEL); doc.rect(L, y, W, h, "FD"); doc.line(L + W / 2, y, L + W / 2, y + h);
    font("bold", 7.5, GREEN); doc.text("PAYMENT / BANK DETAILS", L + 6, y + 11); doc.text("NOTE", L + W / 2 + 6, y + 11);
    font("normal", 7.8, MUTED);
    bl.forEach((s, i) => doc.text(s, L + 6, y + 22 + i * lh(7.8)));
    nl.forEach((s, i) => doc.text(s, L + W / 2 + 6, y + 22 + i * lh(7.8)));
    footer(doc, p, "Computer generated statement — no signature required");
    doc.setProperties({ title: `Statement of account — ${c.name || ""}`, author: p.name || "" });
    return doc;
  }

  /* ---------------- Payment receipt ---------------- */
  function buildReceiptPdf(jsPDF, data) {
    const p = data.profile || {}, c = data.client || {}, r = data.receipt || {};
    const doc = new jsPDF({ unit: "pt", format: "letter" });
    const { font, lines, lh } = kit(doc);
    const meta = [["Receipt No.:", "#" + (r.doc_no || "")], ["Date:", IP.longDate(r.receipt_date)]];
    if (r.status === "void") meta.push(["Status:", "VOID", true]);
    let y = header(doc, p, "PAYMENT RECEIPT", meta) + 12;
    const right = [["Amount received", "INR " + amt2(r.amount_inr)]];
    if (r.currency && r.currency !== "INR" && r.amount_fc) right.push(["Paid as", `${r.currency} ${Number(r.amount_fc).toLocaleString("en-US", { minimumFractionDigits: 2 })}`]);
    if (r.mode) right.push(["Mode", r.mode]);
    if (r.reference) right.push(["Reference", r.reference]);
    y = partyBoxes(doc, "RECEIVED FROM", c, "PAYMENT DETAILS", right, y) + 16;
    font("bold", 8.5, INK); doc.text("Amount in words:", L, y);
    const aw = doc.getStringUnitWidth("Amount in words: ") * 8.5;
    font("normal", 8.5, INK);
    const wl = lines(IP.amountWords(r.amount_inr, "INR") + " only.", W - aw);
    wl.forEach((s, i) => doc.text(s, L + aw, y + i * lh(8.5)));
    y += wl.length * lh(8.5) + 14;
    const applied = data.applied || [];
    font("bold", 9.5, GREEN); doc.text("APPLIED TO", L, y); y += 8;
    const rows = applied.map(a => ({ cells: [a.ref, sd(a.date), amt2(a.amount)] }));
    if (data.unapplied > 0.005) rows.push({ cells: ["Held on account (advance)", "", amt2(data.unapplied)], color: MUTED });
    if (!rows.length) rows.push({ cells: ["Held on account (advance)", "", amt2(r.amount_inr)], color: MUTED });
    rows.push({ cells: ["Total", "", amt2(r.amount_inr)], bold: true, fill: TINT, color: GREEN });
    y = table(doc, [{ h: "Invoice / item", w: 0.5 }, { h: "Applied on", w: 0.22 }, { h: "Amount (INR)", w: 0.28, align: "right" }], rows, y) + 18;
    if (r.notes) { font("normal", 8, MUTED); lines("Note: " + r.notes, W).forEach(s => { doc.text(s, L, y); y += lh(8); }); }
    font("bold", 8.5, INK); doc.text("Computer generated receipt — no signature required", R, y + 14, { align: "right" });
    footer(doc, p);
    doc.setProperties({ title: "Receipt " + (r.doc_no || ""), author: p.name || "" });
    return doc;
  }

  /* ---------------- Credit note ---------------- */
  function buildCreditNotePdf(jsPDF, data) {
    const p = data.profile || {}, c = data.client || {}, n = data.note || {};
    const doc = new jsPDF({ unit: "pt", format: "letter" });
    const { font, lines, lh } = kit(doc);
    const cur = n.currency || "INR";
    const meta = [["Credit Note No.:", "#" + (n.doc_no || "")], ["Date:", IP.longDate(n.note_date)]];
    if (data.invoiceNo) meta.push(["Against invoice:", "#" + data.invoiceNo]);
    if (n.status === "cancelled") meta.push(["Status:", "CANCELLED", true]);
    let y = header(doc, p, "CREDIT NOTE", meta) + 12;
    const right = []; if (p.pan) right.push(["PAN", p.pan]);
    right.push(["Credit amount", `${cur} ${IP.inr(n.amount, cur)}`]);
    if (cur !== "INR") right.push(["INR equivalent", `INR ${amt2(Number(n.amount) * Number(n.fx_rate))} @ ${Number(n.fx_rate)}`]);
    y = partyBoxes(doc, "ISSUED TO", c, "CREDIT DETAILS", right, y) + 16;
    y = table(doc, [{ h: "Reason / description", w: 0.7, wrap: true }, { h: `Amount (${cur})`, w: 0.3, align: "right" }],
      [{ cells: [n.reason || "Credit allowed", IP.inr(n.amount, cur)] }, { cells: ["Total credit", IP.inr(n.amount, cur)], bold: true, fill: TINT, color: GREEN }], y) + 14;
    font("bold", 8.5, INK); doc.text("Amount in words:", L, y);
    const aw = doc.getStringUnitWidth("Amount in words: ") * 8.5;
    font("normal", 8.5, INK);
    lines(IP.amountWords(n.amount, cur) + " only.", W - aw).forEach((s, i) => doc.text(s, L + aw, y + i * lh(8.5)));
    y += 30;
    font("normal", 8, MUTED);
    lines("This credit note reduces the amount payable on your account by the sum above. It may be adjusted against open or future invoices.", W).forEach(s => { doc.text(s, L, y); y += lh(8); });
    font("bold", 8.5, INK); doc.text("Computer generated credit note — no signature required", R, y + 16, { align: "right" });
    footer(doc, p);
    doc.setProperties({ title: "Credit note " + (n.doc_no || ""), author: p.name || "" });
    return doc;
  }

  const api = { buildStatementPdf, buildReceiptPdf, buildCreditNotePdf };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.StatementPDF = api;
})(typeof window !== "undefined" ? window : this);
