-- =====================================================================
--  ES Invoices & Expenses — Supabase schema  (v3: receivables ledger, receipts, settlement)
--  Run in Supabase → SQL Editor. Idempotent: safe to run again, and it
--  upgrades a v1 or v2 database in place (existing invoices keep their numbers;
--  v2 payments become receipts applied to their invoices).
--  Every row belongs to the signed-in user (RLS: user_id = auth.uid()).
--  Base currency is INR: every amount is also stored converted to INR.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- profile ----------
create table if not exists public.profile (
  user_id       uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  name          text not null default '',
  title         text default 'IT Consultant',
  address       text default '',
  contact       text default '',
  pan           text default '',
  account_name  text default '',
  bank_name     text default '',
  account_no    text default '',
  ifsc          text default '',
  footer        text default 'Invoice for professional consultancy services',
  updated_at    timestamptz not null default now()
);

-- ---------- clients ----------
create table if not exists public.clients (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name            text not null,
  address         text default '',
  gstin           text default '',
  tds_pct         numeric(5,2) not null default 0,
  monthly_rate    numeric(14,2),
  monthly_title   text default 'IT Support Services – ERP (Oracle APEX)',
  monthly_detail  text default 'Monthly ERP support, maintenance and development for {month}.',
  active          boolean not null default true,
  created_at      timestamptz not null default now()
);
alter table public.clients add column if not exists currency text not null default 'INR';

-- recurring: generate the monthly (regular) invoice automatically and email it
alter table public.clients add column if not exists auto_invoice    boolean not null default false;
alter table public.clients add column if not exists auto_from_month date;      -- first service month to automate
alter table public.clients add column if not exists email_to        text default '';   -- comma-separated
alter table public.clients add column if not exists email_cc        text default '';
alter table public.clients add column if not exists email_subject   text default 'Invoice {invoice_no} – {description} – {month}';
alter table public.clients add column if not exists email_body      text default
'Dear Accounts Team,

Please find attached invoice {invoice_no} dated {invoice_date} for {description} for {month}.

Invoice value: {currency} {gross}
Less TDS @ {tds_pct}%: {currency} {tds}
Net payable: {currency} {net}

Payment details:
{bank_details}

Kindly process the payment at your earliest convenience.

Regards,
{name}
{contact}';

-- ---------- number series (one per invoice kind) ----------
-- pattern tokens: {PREFIX} {DD} {MM} {YY} {YYYY} {FY} (e.g. 26-27) {SEQ} {SEQ:4} (zero-padded running number)
-- reset_every: never | year | fy | month   (only matters when the pattern uses {SEQ})
create table if not exists public.number_series (
  user_id        uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind           text not null check (kind in ('regular','special')),
  name           text not null default '',
  prefix         text not null default '',
  pattern        text not null default '{PREFIX}{DD}{MM}{YY}',
  next_seq       integer not null default 1 check (next_seq >= 1),
  reset_every    text not null default 'never' check (reset_every in ('never','year','fy','month')),
  last_reset_key text,
  updated_at     timestamptz not null default now(),
  primary key (user_id, kind)
);

create or replace function public.fy_label(d date) returns text language sql immutable as $$
  select lpad((s % 100)::text, 2, '0') || '-' || lpad(((s + 1) % 100)::text, 2, '0')
  from (select case when extract(month from d) >= 4 then extract(year from d)::int else extract(year from d)::int - 1 end as s) x
$$;

create or replace function public.format_doc_no(p_pattern text, p_prefix text, p_date date, p_seq int)
returns text language plpgsql immutable as $$
declare r text := p_pattern; m text[]; w int;
begin
  r := replace(r, '{PREFIX}', coalesce(p_prefix, ''));
  r := replace(r, '{YYYY}', to_char(p_date, 'YYYY'));
  r := replace(r, '{YY}',   to_char(p_date, 'YY'));
  r := replace(r, '{MM}',   to_char(p_date, 'MM'));
  r := replace(r, '{DD}',   to_char(p_date, 'DD'));
  r := replace(r, '{FY}',   public.fy_label(p_date));
  loop
    m := regexp_match(r, '\{SEQ(?::(\d+))?\}');
    exit when m is null;
    w := coalesce(m[1]::int, 1);
    r := regexp_replace(r, '\{SEQ(:\d+)?\}', lpad(p_seq::text, greatest(w, length(p_seq::text)), '0'));
  end loop;
  return r;
end $$;

create or replace function public.series_reset_key(p_reset text, p_date date) returns text language sql immutable as $$
  select case p_reset when 'year' then to_char(p_date,'YYYY') when 'fy' then public.fy_label(p_date)
                      when 'month' then to_char(p_date,'YYYY-MM') else 'all' end
$$;

-- ---------- exchange rates (1 unit of currency = rate INR) ----------
create table if not exists public.exchange_rates (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  currency   text not null check (currency ~ '^[A-Z]{3}$' and currency <> 'INR'),
  rate_date  date not null,
  rate       numeric(18,6) not null check (rate > 0),
  note       text default '',
  created_at timestamptz not null default now(),
  constraint exchange_rates_unique unique (user_id, currency, rate_date)
);

-- latest rate on or before a date (1 for INR, null if none set up)
create or replace function public.rate_on(p_currency text, p_date date) returns numeric
language sql stable as $$
  select case when p_currency = 'INR' then 1 else
    (select rate from public.exchange_rates
      where user_id = auth.uid() and currency = p_currency and rate_date <= p_date
      order by rate_date desc limit 1) end
$$;

-- ---------- invoices ----------
create table if not exists public.invoices (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  client_id        uuid not null references public.clients(id) on delete restrict,
  kind             text not null check (kind in ('regular','special')),
  invoice_no       text not null,
  invoice_date     date not null,
  service_month    date,
  items            jsonb not null default '[]'::jsonb,
  subtotal         numeric(14,2) not null default 0,
  tds_pct          numeric(5,2)  not null default 0,
  tds_amount       numeric(14,2) not null default 0,
  net_amount       numeric(14,2) not null default 0,
  tax_note         text not null default 'As applicable',
  notes            text[] not null default '{}',
  status           text not null default 'issued' check (status in ('draft','issued','paid','cancelled')),
  paid_date        date,
  payment_ref      text,
  amount_received  numeric(14,2),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint invoices_no_unique unique (user_id, invoice_no)
);
alter table public.invoices add column if not exists currency text not null default 'INR';
alter table public.invoices add column if not exists fx_rate  numeric(18,6) not null default 1;
alter table public.invoices add column if not exists subtotal_inr numeric(16,2)
  generated always as (round(subtotal * fx_rate, 2)) stored;
alter table public.invoices add column if not exists net_inr numeric(16,2)
  generated always as (round(net_amount * fx_rate, 2)) stored;
alter table public.invoices add column if not exists tds_inr numeric(16,2)
  generated always as (round(tds_amount * fx_rate, 2)) stored;
-- received is entered in INR (what actually landed in your account)
alter table public.invoices add column if not exists created_by text not null default 'app';   -- 'app' | 'auto'
alter table public.invoices add column if not exists emailed_at timestamptz;
alter table public.invoices add column if not exists emailed_to text;
create index if not exists invoices_user_date_idx on public.invoices (user_id, invoice_date desc);

do $$ begin
  alter table public.invoices add constraint invoices_currency_chk check (currency ~ '^[A-Z]{3}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.invoices add constraint invoices_fx_chk check (fx_rate > 0 and (currency <> 'INR' or fx_rate = 1));
exception when duplicate_object then null; end $$;

-- =====================================================================
--  v3: receivables ledger — due dates, receipts, credit notes,
--  adjustments and settlement (allocations). All ledger amounts are INR.
-- =====================================================================

-- payment terms (days after the invoice date) and due dates
alter table public.clients  add column if not exists payment_terms_days integer not null default 30;
alter table public.invoices add column if not exists due_date date;

-- number series also cover payment receipts and credit notes
alter table public.number_series drop constraint if exists number_series_kind_check;
alter table public.number_series add constraint number_series_kind_check
  check (kind in ('regular','special','receipt','credit'));

-- receipts: money received from a client (what reached your bank, in INR).
-- Applied to invoices through allocations; whatever is not applied stays on account.
create table if not exists public.receipts (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null default auth.uid() references auth.users(id) on delete cascade,
  client_id         uuid not null references public.clients(id) on delete restrict,
  doc_no            text not null default 'auto',
  receipt_date      date not null default current_date,
  amount_inr        numeric(14,2) not null check (amount_inr > 0),
  currency          text not null default 'INR',      -- what the client paid in (for reference)
  amount_fc         numeric(14,2),                    -- the amount in that currency (for reference)
  mode              text default 'Bank transfer',
  reference         text default '',
  notes             text default '',
  status            text not null default 'posted' check (status in ('posted','void')),
  legacy_payment_id uuid unique,                      -- set when migrated from invoice_payments
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint receipts_no_unique unique (user_id, doc_no)
);
create index if not exists receipts_client_idx on public.receipts (client_id, receipt_date);

-- credit notes: reduce what a client owes (in the note's currency, kept in INR too)
create table if not exists public.credit_notes (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  client_id   uuid not null references public.clients(id) on delete restrict,
  invoice_id  uuid references public.invoices(id) on delete set null,   -- the invoice it relates to, if any
  doc_no      text not null default 'auto',
  note_date   date not null default current_date,
  currency    text not null default 'INR' check (currency ~ '^[A-Z]{3}$'),
  fx_rate     numeric(18,6) not null default 1 check (fx_rate > 0),
  amount      numeric(14,2) not null check (amount > 0),
  amount_inr  numeric(16,2) generated always as (round(amount * fx_rate, 2)) stored,
  reason      text default '',
  status      text not null default 'issued' check (status in ('issued','cancelled')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint credit_notes_no_unique unique (user_id, doc_no)
);
create index if not exists credit_notes_client_idx on public.credit_notes (client_id, note_date);

-- adjustments: manual ledger entries. dr = the client owes more, cr = the client owes less.
create table if not exists public.adjustments (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  client_id   uuid not null references public.clients(id) on delete restrict,
  adj_date    date not null default current_date,
  kind        text not null check (kind in ('opening','writeoff','tds','bank_charges','fx','refund','debit_note','other')),
  side        text not null check (side in ('dr','cr')),
  amount_inr  numeric(14,2) not null check (amount_inr > 0),
  memo        text default '',
  invoice_id  uuid references public.invoices(id) on delete set null,   -- for reference only
  created_at  timestamptz not null default now()
);
create index if not exists adjustments_client_idx on public.adjustments (client_id, adj_date);

-- allocations (settlement): a credit (receipt, credit note or cr adjustment) applied to a debit
-- (invoice or dr adjustment). An invoice is paid when its allocations cover its net amount.
create table if not exists public.allocations (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null default auth.uid() references auth.users(id) on delete cascade,
  client_id         uuid not null references public.clients(id) on delete cascade,
  alloc_date        date not null default current_date,
  amount_inr        numeric(14,2) not null check (amount_inr > 0),
  receipt_id        uuid references public.receipts(id)     on delete cascade,
  credit_note_id    uuid references public.credit_notes(id) on delete cascade,
  cr_adjustment_id  uuid references public.adjustments(id)  on delete cascade,
  invoice_id        uuid references public.invoices(id)     on delete cascade,
  dr_adjustment_id  uuid references public.adjustments(id)  on delete cascade,
  created_at        timestamptz not null default now(),
  constraint allocations_one_source check (num_nonnulls(receipt_id, credit_note_id, cr_adjustment_id) = 1),
  constraint allocations_one_target check (num_nonnulls(invoice_id, dr_adjustment_id) = 1)
);
create index if not exists allocations_invoice_idx on public.allocations (invoice_id);
create index if not exists allocations_receipt_idx on public.allocations (receipt_id);
create index if not exists allocations_cn_idx      on public.allocations (credit_note_id);
create index if not exists allocations_cradj_idx   on public.allocations (cr_adjustment_id);
create index if not exists allocations_dradj_idx   on public.allocations (dr_adjustment_id);

create or replace function public.invoices_before_write()
returns trigger language plpgsql as $$
declare
  s        public.number_series%rowtype;
  sub      numeric(14,2);
  tds_base numeric(14,2);
  seq      int;
  rkey     text;
  base     text;
  n        int := 1;
  uses_seq boolean;
  settled  numeric(14,2);
  net_inr_ numeric(16,2);
  last_dt  date;
  last_ref text;
begin
  -- totals
  -- lines with "tds": false (re-billed expenses) are excluded from the TDS base
  select coalesce(sum(coalesce((i->>'qty')::numeric,0) * coalesce((i->>'rate')::numeric,0)),0),
         coalesce(sum(coalesce((i->>'qty')::numeric,0) * coalesce((i->>'rate')::numeric,0))
                  filter (where coalesce((i->>'tds')::boolean, true)),0)
    into sub, tds_base from jsonb_array_elements(coalesce(new.items,'[]'::jsonb)) i;
  new.subtotal   := sub;
  new.tds_amount := round(tds_base * coalesce(new.tds_pct,0) / 100, 2);
  new.net_amount := sub - new.tds_amount;
  new.updated_at := now();
  new.currency   := upper(coalesce(new.currency,'INR'));
  if new.currency = 'INR' then new.fx_rate := 1; end if;

  -- due date: invoice date + the client's payment terms, unless set
  if new.due_date is null then
    select new.invoice_date + coalesce(c.payment_terms_days, 30) into new.due_date
      from public.clients c where c.id = new.client_id;
    new.due_date := coalesce(new.due_date, new.invoice_date + 30);
  end if;

  -- settlement: status follows the allocations (receipts, credit notes, adjustments)
  if tg_op = 'UPDATE' then
    select coalesce(sum(a.amount_inr),0), max(a.alloc_date) into settled, last_dt
      from public.allocations a where a.invoice_id = new.id;
    if settled > 0 and new.status in ('draft','cancelled') then
      raise exception 'This invoice has settlements of INR %. Remove them before making it %.', settled, new.status;
    end if;
    if new.status in ('issued','paid') then
      net_inr_ := round(new.net_amount * new.fx_rate, 2);
      select r.reference into last_ref from public.allocations a join public.receipts r on r.id = a.receipt_id
       where a.invoice_id = new.id order by a.alloc_date desc, a.created_at desc limit 1;
      new.amount_received := settled;
      if settled > 0 and settled >= net_inr_ - 0.005 then
        new.status := 'paid'; new.paid_date := last_dt; new.payment_ref := nullif(trim(last_ref), '');
      else
        new.status := 'issued'; new.paid_date := null; new.payment_ref := null;
      end if;
    end if;
  end if;

  -- keep the number once issued, unless the kind or the date changed
  if tg_op = 'UPDATE' and new.kind = old.kind and new.invoice_date = old.invoice_date then
    new.invoice_no := old.invoice_no;
    return new;
  end if;

  -- the series for this kind (created with defaults on first use)
  select * into s from public.number_series where user_id = new.user_id and kind = new.kind for update;
  if not found then
    insert into public.number_series (user_id, kind, name, prefix)
    values (new.user_id, new.kind,
            case new.kind when 'regular' then 'Regular invoices' else 'Special invoices' end,
            case new.kind when 'regular' then 'ESR-' else 'ESS-' end)
    on conflict (user_id, kind) do nothing;
    select * into s from public.number_series where user_id = new.user_id and kind = new.kind for update;
  end if;

  uses_seq := s.pattern ~ '\{SEQ';
  if uses_seq then
    rkey := public.series_reset_key(s.reset_every, new.invoice_date);
    -- restart only when moving into a new period; a hand-set next_seq (last_reset_key null) is honoured
    seq  := case when s.last_reset_key is not null and s.last_reset_key <> rkey then 1 else s.next_seq end;
    loop
      new.invoice_no := public.format_doc_no(s.pattern, s.prefix, new.invoice_date, seq);
      exit when not exists (select 1 from public.invoices
                            where user_id = new.user_id and invoice_no = new.invoice_no and id <> new.id);
      seq := seq + 1;
    end loop;
    update public.number_series set next_seq = seq + 1, last_reset_key = rkey, updated_at = now()
     where user_id = new.user_id and kind = new.kind;
  else
    base := public.format_doc_no(s.pattern, s.prefix, new.invoice_date, 0);
    new.invoice_no := base;
    while exists (select 1 from public.invoices
                  where user_id = new.user_id and invoice_no = new.invoice_no and id <> new.id) loop
      n := n + 1;
      new.invoice_no := base || '-' || n;
    end loop;
  end if;
  return new;
end $$;

drop trigger if exists trg_invoices_before_write on public.invoices;
create trigger trg_invoices_before_write
  before insert or update on public.invoices
  for each row execute function public.invoices_before_write();

-- ---------- invoice payments ----------
create table if not exists public.invoice_payments (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  invoice_id   uuid not null references public.invoices(id) on delete cascade,
  payment_date date not null default current_date,
  amount_inr   numeric(14,2) not null check (amount_inr > 0),
  payment_ref  text,
  is_legacy    boolean not null default false,
  created_at   timestamptz not null default now()
);
create index if not exists invoice_payments_invoice_date_idx
  on public.invoice_payments (invoice_id, payment_date desc);
create unique index if not exists invoice_payments_legacy_idx
  on public.invoice_payments (invoice_id) where is_legacy;

-- Preserve existing paid amounts as payment history. Earlier versions stored
-- amounts in INR and treated an invoice as paid even when the amount was short.
insert into public.invoice_payments (user_id, invoice_id, payment_date, amount_inr, payment_ref, is_legacy)
select i.user_id, i.id, coalesce(i.paid_date, i.invoice_date),
       greatest(coalesce(i.amount_received, i.net_inr), 0), i.payment_ref, true
  from public.invoices i
 where i.status = 'paid'
   and greatest(coalesce(i.amount_received, i.net_inr), 0) > 0
   and not exists (select 1 from public.invoice_payments p where p.invoice_id = i.id)
   and not exists (select 1 from public.allocations a where a.invoice_id = i.id)   -- v3: settled through receipts
on conflict (invoice_id) where is_legacy do nothing;

update public.invoices i
   set status = 'issued', paid_date = null, payment_ref = null
 where i.status = 'paid'
   and i.amount_received is not null
   and i.amount_received < i.net_inr;

-- ---------- v3: document numbers for receipts and credit notes ----------
-- Same series rules as invoices (Settings → Number series). p_table must have user_id, id and doc_no.
create or replace function public.take_doc_no(p_user uuid, p_kind text, p_date date, p_table regclass, p_id uuid)
returns text language plpgsql as $$
declare
  s     public.number_series%rowtype;
  seq   int;
  rkey  text;
  base  text;
  no    text;
  n     int := 1;
  taken boolean;
begin
  select * into s from public.number_series where user_id = p_user and kind = p_kind for update;
  if not found then
    insert into public.number_series (user_id, kind, name, prefix, pattern, reset_every)
    values (p_user, p_kind,
            case p_kind when 'receipt' then 'Payment receipts' when 'credit' then 'Credit notes'
                        when 'regular' then 'Regular invoices' else 'Special invoices' end,
            case p_kind when 'receipt' then 'RCT/' when 'credit' then 'CN/' when 'regular' then 'ESR-' else 'ESS-' end,
            case when p_kind in ('receipt','credit') then '{PREFIX}{FY}/{SEQ:3}' else '{PREFIX}{DD}{MM}{YY}' end,
            case when p_kind in ('receipt','credit') then 'fy' else 'never' end)
    on conflict (user_id, kind) do nothing;
    select * into s from public.number_series where user_id = p_user and kind = p_kind for update;
  end if;

  if s.pattern ~ '\{SEQ' then
    rkey := public.series_reset_key(s.reset_every, p_date);
    seq  := case when s.last_reset_key is not null and s.last_reset_key <> rkey then 1 else s.next_seq end;
    loop
      no := public.format_doc_no(s.pattern, s.prefix, p_date, seq);
      execute format('select exists (select 1 from %s where user_id = $1 and doc_no = $2 and id is distinct from $3)', p_table)
        into taken using p_user, no, p_id;
      exit when not taken;
      seq := seq + 1;
    end loop;
    update public.number_series set next_seq = seq + 1, last_reset_key = rkey, updated_at = now()
     where user_id = p_user and kind = p_kind;
  else
    base := public.format_doc_no(s.pattern, s.prefix, p_date, 0);
    no := base;
    loop
      execute format('select exists (select 1 from %s where user_id = $1 and doc_no = $2 and id is distinct from $3)', p_table)
        into taken using p_user, no, p_id;
      exit when not taken;
      n := n + 1;
      no := base || '-' || n;
    end loop;
  end if;
  return no;
end $$;

-- receipts: number on insert, never renumber; guard amount and void against existing settlements
create or replace function public.receipts_before_write()
returns trigger language plpgsql as $$
declare applied numeric(14,2);
begin
  new.updated_at := now();
  new.currency := upper(coalesce(nullif(trim(new.currency), ''), 'INR'));
  if tg_op = 'INSERT' then
    if new.doc_no is null or new.doc_no in ('', 'auto') then
      new.doc_no := public.take_doc_no(new.user_id, 'receipt', new.receipt_date, 'public.receipts'::regclass, new.id);
    end if;
    return new;
  end if;
  new.doc_no := old.doc_no;
  select coalesce(sum(amount_inr), 0) into applied from public.allocations where receipt_id = new.id;
  if new.status = 'void' and applied > 0 then
    raise exception 'Remove this receipt''s settlements (INR %) before voiding it.', applied;
  end if;
  if new.amount_inr < applied - 0.005 then
    raise exception 'The receipt amount cannot be less than the INR % already applied to invoices.', applied;
  end if;
  if new.client_id <> old.client_id and applied > 0 then
    raise exception 'Remove this receipt''s settlements before moving it to another client.';
  end if;
  return new;
end $$;
drop trigger if exists trg_receipts_before_write on public.receipts;
create trigger trg_receipts_before_write before insert or update on public.receipts
  for each row execute function public.receipts_before_write();

create or replace function public.credit_notes_before_write()
returns trigger language plpgsql as $$
declare applied numeric(14,2);
begin
  new.updated_at := now();
  new.currency := upper(coalesce(new.currency, 'INR'));
  if new.currency = 'INR' then new.fx_rate := 1; end if;
  if tg_op = 'INSERT' then
    if new.doc_no is null or new.doc_no in ('', 'auto') then
      new.doc_no := public.take_doc_no(new.user_id, 'credit', new.note_date, 'public.credit_notes'::regclass, new.id);
    end if;
    return new;
  end if;
  new.doc_no := old.doc_no;
  select coalesce(sum(amount_inr), 0) into applied from public.allocations where credit_note_id = new.id;
  if new.status = 'cancelled' and applied > 0 then
    raise exception 'Remove this credit note''s settlements (INR %) before cancelling it.', applied;
  end if;
  if round(new.amount * new.fx_rate, 2) < applied - 0.005 then
    raise exception 'The credit note cannot be less than the INR % already applied.', applied;
  end if;
  if new.client_id <> old.client_id and applied > 0 then
    raise exception 'Remove this credit note''s settlements before moving it to another client.';
  end if;
  return new;
end $$;
drop trigger if exists trg_credit_notes_before_write on public.credit_notes;
create trigger trg_credit_notes_before_write before insert or update on public.credit_notes
  for each row execute function public.credit_notes_before_write();

create or replace function public.adjustments_before_write()
returns trigger language plpgsql as $$
declare applied numeric(14,2);
begin
  if tg_op = 'UPDATE' then
    select coalesce(sum(amount_inr), 0) into applied from public.allocations
     where cr_adjustment_id = new.id or dr_adjustment_id = new.id;
    if applied > 0 and (new.side <> old.side or new.client_id <> old.client_id) then
      raise exception 'Remove this adjustment''s settlements before changing its side or client.';
    end if;
    if new.amount_inr < applied - 0.005 then
      raise exception 'The adjustment cannot be less than the INR % already settled.', applied;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_adjustments_before_write on public.adjustments;
create trigger trg_adjustments_before_write before insert or update on public.adjustments
  for each row execute function public.adjustments_before_write();

-- allocations: same client on both sides, live documents only, and never more than either side has left
create or replace function public.allocations_check()
returns trigger language plpgsql as $$
declare
  t_client uuid; t_total numeric(16,2); t_used numeric(16,2); t_label text;
  s_client uuid; s_total numeric(16,2); s_used numeric(16,2); s_label text;
  ok boolean;
begin
  if coalesce(current_setting('app.skip_alloc_check', true), '') = 'on' then return new; end if;
  new.amount_inr := round(new.amount_inr, 2);

  -- the debit being settled
  if new.invoice_id is not null then
    select i.client_id, round(i.net_amount * i.fx_rate, 2), i.status in ('issued','paid'), 'invoice #' || i.invoice_no
      into t_client, t_total, ok, t_label
      from public.invoices i where i.id = new.invoice_id for update;
    if not found then raise exception 'Invoice not found'; end if;
    if not ok then raise exception 'Only issued invoices can be settled (%).', t_label; end if;
    select coalesce(sum(amount_inr), 0) into t_used from public.allocations
     where invoice_id = new.invoice_id and id is distinct from new.id;
  else
    select a.client_id, a.amount_inr, a.side = 'dr', 'adjustment'
      into t_client, t_total, ok, t_label
      from public.adjustments a where a.id = new.dr_adjustment_id for update;
    if not found then raise exception 'Adjustment not found'; end if;
    if not ok then raise exception 'Only debit adjustments can be settled.'; end if;
    select coalesce(sum(amount_inr), 0) into t_used from public.allocations
     where dr_adjustment_id = new.dr_adjustment_id and id is distinct from new.id;
  end if;

  -- the credit being applied
  if new.receipt_id is not null then
    select r.client_id, r.amount_inr, r.status = 'posted', 'receipt ' || r.doc_no
      into s_client, s_total, ok, s_label
      from public.receipts r where r.id = new.receipt_id for update;
    if not found then raise exception 'Receipt not found'; end if;
    if not ok then raise exception 'A void receipt cannot be applied.'; end if;
    select coalesce(sum(amount_inr), 0) into s_used from public.allocations
     where receipt_id = new.receipt_id and id is distinct from new.id;
  elsif new.credit_note_id is not null then
    select c.client_id, c.amount_inr, c.status = 'issued', 'credit note ' || c.doc_no
      into s_client, s_total, ok, s_label
      from public.credit_notes c where c.id = new.credit_note_id for update;
    if not found then raise exception 'Credit note not found'; end if;
    if not ok then raise exception 'A cancelled credit note cannot be applied.'; end if;
    select coalesce(sum(amount_inr), 0) into s_used from public.allocations
     where credit_note_id = new.credit_note_id and id is distinct from new.id;
  else
    select a.client_id, a.amount_inr, a.side = 'cr', 'adjustment'
      into s_client, s_total, ok, s_label
      from public.adjustments a where a.id = new.cr_adjustment_id for update;
    if not found then raise exception 'Adjustment not found'; end if;
    if not ok then raise exception 'Only credit adjustments can be applied.'; end if;
    select coalesce(sum(amount_inr), 0) into s_used from public.allocations
     where cr_adjustment_id = new.cr_adjustment_id and id is distinct from new.id;
  end if;

  if s_client <> t_client then raise exception 'The % and the % belong to different clients.', s_label, t_label; end if;
  new.client_id := t_client;
  if new.amount_inr > t_total - t_used + 0.005 then
    raise exception 'INR % is more than the INR % still open on %.', new.amount_inr, greatest(t_total - t_used, 0), t_label;
  end if;
  if new.amount_inr > s_total - s_used + 0.005 then
    raise exception 'INR % is more than the INR % still unapplied on %.', new.amount_inr, greatest(s_total - s_used, 0), s_label;
  end if;
  return new;
end $$;
drop trigger if exists trg_allocations_check on public.allocations;
create trigger trg_allocations_check before insert or update on public.allocations
  for each row execute function public.allocations_check();

-- after any settlement change, let the invoice trigger recompute status / paid date / received
create or replace function public.allocations_refresh()
returns trigger language plpgsql as $$
begin
  if tg_op in ('UPDATE','DELETE') and old.invoice_id is not null then
    update public.invoices set updated_at = now() where id = old.invoice_id and status in ('issued','paid');
  end if;
  if tg_op in ('INSERT','UPDATE') and new.invoice_id is not null
     and (tg_op = 'INSERT' or new.invoice_id is distinct from old.invoice_id or new.amount_inr <> old.amount_inr) then
    update public.invoices set updated_at = now() where id = new.invoice_id and status in ('issued','paid');
  end if;
  return null;
end $$;
drop trigger if exists trg_allocations_refresh on public.allocations;
create trigger trg_allocations_refresh after insert or update or delete on public.allocations
  for each row execute function public.allocations_refresh();

-- apply a credit to one or more debits in one go (all or nothing).
-- p_source_type: receipt | credit_note | adjustment
-- p_allocs: [{ "invoice_id" | "dr_adjustment_id": uuid, "amount_inr": n, "alloc_date": "YYYY-MM-DD" }]
-- p_replace: true replaces this credit's existing allocations; false adds to them
create or replace function public.apply_allocations(p_source_type text, p_source_id uuid, p_allocs jsonb, p_replace boolean default true)
returns integer language plpgsql as $$
declare
  a   jsonb;
  n   int := 0;
  col text;
  src_date date;
begin
  col := case p_source_type when 'receipt' then 'receipt_id' when 'credit_note' then 'credit_note_id'
                            when 'adjustment' then 'cr_adjustment_id' end;
  if col is null then raise exception 'Unknown source type %', p_source_type; end if;
  src_date := case p_source_type
    when 'receipt'     then (select receipt_date from public.receipts where id = p_source_id)
    when 'credit_note' then (select note_date from public.credit_notes where id = p_source_id)
    else (select adj_date from public.adjustments where id = p_source_id) end;
  if p_replace then
    execute format('delete from public.allocations where %I = $1', col) using p_source_id;
  end if;
  for a in select * from jsonb_array_elements(coalesce(p_allocs, '[]'::jsonb)) loop
    continue when coalesce((a->>'amount_inr')::numeric, 0) <= 0;
    insert into public.allocations (alloc_date, amount_inr, receipt_id, credit_note_id, cr_adjustment_id, invoice_id, dr_adjustment_id)
    values (coalesce(nullif(a->>'alloc_date', '')::date, src_date, current_date), round((a->>'amount_inr')::numeric, 2),
            case when col = 'receipt_id' then p_source_id end,
            case when col = 'credit_note_id' then p_source_id end,
            case when col = 'cr_adjustment_id' then p_source_id end,
            nullif(a->>'invoice_id', '')::uuid, nullif(a->>'dr_adjustment_id', '')::uuid);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.apply_allocations(text, uuid, jsonb, boolean) from public;
grant execute on function public.apply_allocations(text, uuid, jsonb, boolean) to authenticated;

-- kept for older app versions: one payment against one invoice = a receipt applied in full to it
create or replace function public.record_invoice_payment(
  p_invoice_id uuid,
  p_payment_date date,
  p_amount_inr numeric,
  p_payment_ref text default null
) returns uuid
language plpgsql
as $$
declare
  inv public.invoices%rowtype;
  rid uuid;
begin
  select * into inv from public.invoices where id = p_invoice_id;
  if not found then raise exception 'Invoice not found'; end if;
  insert into public.receipts (client_id, receipt_date, amount_inr, reference)
  values (inv.client_id, coalesce(p_payment_date, current_date), round(p_amount_inr, 2), coalesce(nullif(trim(p_payment_ref), ''), ''))
  returning id into rid;
  insert into public.allocations (alloc_date, amount_inr, receipt_id, invoice_id)
  values (coalesce(p_payment_date, current_date), round(p_amount_inr, 2), rid, inv.id);
  return rid;
end $$;
revoke all on function public.record_invoice_payment(uuid, date, numeric, text) from public;
grant execute on function public.record_invoice_payment(uuid, date, numeric, text) to authenticated;

-- ---------- v3 migration: earlier per-invoice payments become receipts ----------
-- Each invoice_payments row becomes a posted receipt applied in full to its invoice.
-- Safe to run again: rows already converted are skipped (receipts.legacy_payment_id).
do $$
declare p record; rid uuid;
begin
  perform set_config('app.skip_alloc_check', 'on', true);   -- historical amounts are taken as they were
  for p in
    select ip.*, i.client_id from public.invoice_payments ip join public.invoices i on i.id = ip.invoice_id
     where not exists (select 1 from public.receipts r where r.legacy_payment_id = ip.id)
     order by ip.payment_date, ip.created_at
  loop
    insert into public.receipts (user_id, client_id, receipt_date, amount_inr, mode, reference, notes, legacy_payment_id)
    values (p.user_id, p.client_id, p.payment_date, p.amount_inr, '', coalesce(p.payment_ref, ''),
            'Recorded against the invoice before receipts were introduced', p.id)
    returning id into rid;
    insert into public.allocations (user_id, client_id, alloc_date, amount_inr, receipt_id, invoice_id)
    values (p.user_id, p.client_id, p.payment_date, p.amount_inr, rid, p.invoice_id);
  end loop;
  perform set_config('app.skip_alloc_check', 'off', true);
end $$;

-- due dates for invoices raised before v3 (invoice date + the client's payment terms)
update public.invoices i set due_date = i.invoice_date + coalesce(c.payment_terms_days, 30)
  from public.clients c where c.id = i.client_id and i.due_date is null;

-- ---------- expenses ----------
create table if not exists public.expenses (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  expense_date  date not null default current_date,
  category      text not null,
  description   text default '',
  amount        numeric(14,2) not null check (amount >= 0),
  currency      text not null default 'INR',
  paid_via      text default '',
  client_id     uuid references public.clients(id) on delete set null,
  receipt_path  text,
  created_at    timestamptz not null default now()
);
-- v1 limited currencies to INR/AED/USD; allow any ISO code now
alter table public.expenses drop constraint if exists expenses_currency_check;
do $$ begin
  alter table public.expenses add constraint expenses_currency_chk check (currency ~ '^[A-Z]{3}$');
exception when duplicate_object then null; end $$;
alter table public.expenses add column if not exists fx_rate numeric(18,6) not null default 1;
alter table public.expenses add column if not exists amount_inr numeric(16,2)
  generated always as (round(amount * fx_rate, 2)) stored;
do $$ begin
  alter table public.expenses add constraint expenses_fx_chk check (fx_rate > 0 and (currency <> 'INR' or fx_rate = 1));
exception when duplicate_object then null; end $$;
create index if not exists expenses_user_date_idx on public.expenses (user_id, expense_date desc);
-- an expense re-billed to a client: the invoice it was added to (one invoice per expense)
alter table public.expenses add column if not exists invoice_id uuid references public.invoices(id) on delete set null;
create index if not exists expenses_invoice_idx on public.expenses (invoice_id);

-- ---------- email log (written by the GitHub Actions job) ----------
create table if not exists public.invoice_emails (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  invoice_id  uuid not null references public.invoices(id) on delete cascade,
  sent_at     timestamptz not null default now(),
  sent_to     text,
  sent_cc     text,
  test_run    boolean not null default false,
  message_id  text,
  status      text not null default 'sent' check (status in ('sent','failed')),
  error       text
);
create index if not exists invoice_emails_invoice_idx on public.invoice_emails (invoice_id, sent_at desc);

-- ---------- manual "email this invoice" requests (queued by the app, sent by the GitHub job) ----------
create table if not exists public.email_requests (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users(id) on delete cascade,
  invoice_id    uuid not null references public.invoices(id) on delete cascade,
  send_to       text not null,
  send_cc       text default '',
  subject       text not null,
  body          text not null,
  status        text not null default 'queued' check (status in ('queued','sending','sent','failed','cancelled')),
  requested_at  timestamptz not null default now(),
  processed_at  timestamptz,
  error         text
);
create index if not exists email_requests_status_idx on public.email_requests (status, requested_at);
-- when the mail job claimed a request; lets a later run release a claim left behind by a
-- run that was cancelled or timed out, instead of the request sitting on 'sending' forever
alter table public.email_requests add column if not exists claimed_at timestamptz;

-- v3: the same queue (and send log) also carries statements of account for a client and period
alter table public.email_requests alter column invoice_id drop not null;
alter table public.email_requests add column if not exists doc_type    text not null default 'invoice';
alter table public.email_requests add column if not exists client_id   uuid references public.clients(id) on delete cascade;
alter table public.email_requests add column if not exists period_from date;
alter table public.email_requests add column if not exists period_to   date;
alter table public.email_requests drop constraint if exists email_requests_doc_chk;
alter table public.email_requests add constraint email_requests_doc_chk check (
  (doc_type = 'invoice' and invoice_id is not null) or
  (doc_type = 'soa' and client_id is not null and period_to is not null));
alter table public.invoice_emails alter column invoice_id drop not null;
alter table public.invoice_emails add column if not exists doc_type  text not null default 'invoice';
alter table public.invoice_emails add column if not exists client_id uuid references public.clients(id) on delete cascade;

-- ---------- row level security ----------
alter table public.profile        enable row level security;
alter table public.clients        enable row level security;
alter table public.invoices       enable row level security;
alter table public.expenses       enable row level security;
alter table public.number_series  enable row level security;
alter table public.exchange_rates enable row level security;
alter table public.invoice_payments enable row level security;
alter table public.invoice_emails enable row level security;
alter table public.email_requests enable row level security;
alter table public.receipts       enable row level security;
alter table public.credit_notes   enable row level security;
alter table public.adjustments    enable row level security;
alter table public.allocations    enable row level security;

do $$
declare t text;
begin
  foreach t in array array['profile','clients','invoices','invoice_payments','expenses','number_series','exchange_rates','invoice_emails','email_requests',
                           'receipts','credit_notes','adjustments','allocations'] loop
    execute format('drop policy if exists own_rows on public.%I', t);
    execute format('create policy own_rows on public.%I for all to authenticated
                    using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
  end loop;
end $$;

-- ---------- receipts storage ----------
insert into storage.buckets (id, name, public)
values ('receipts', 'receipts', false)
on conflict (id) do nothing;

drop policy if exists receipts_own on storage.objects;
create policy receipts_own on storage.objects for all to authenticated
  using      (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
