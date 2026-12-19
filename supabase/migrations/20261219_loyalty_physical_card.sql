-- Support physical stamp card loyalty redemptions and upfront booked-hour credit
-- without creating a digital stamp deficit, while recording every redemption in loyalty_rewards.
begin;

alter table public.loyalty_rewards
  add column if not exists source text not null default 'digital';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'loyalty_rewards_source_check'
      and conrelid = 'public.loyalty_rewards'::regclass
  ) then
    alter table public.loyalty_rewards
      add constraint loyalty_rewards_source_check check (source in ('digital', 'physical_card'));
  end if;
end $$;

alter table public.loyalty_rewards
  add column if not exists note text;

create table if not exists public.loyalty_carryforward (
  phone text primary key,
  customer_name text not null,
  stamps bigint not null default 0,
  played_seconds bigint not null default 0,
  visits bigint not null default 0
);

create or replace function public.loyalty_balance(p_phone text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  with s as (
    select coalesce(sum(stamps), 0)::bigint stamps,
           coalesce(sum(played_seconds), 0)::bigint seconds
    from (
      select stamps, played_seconds from public.loyalty_visits where phone = public.loyalty_phone(p_phone)
      union all
      select stamps, played_seconds from public.loyalty_carryforward where phone = public.loyalty_phone(p_phone)
    ) v
  ),
  r as (
    select count(*) filter (where coalesce(source, 'digital') <> 'physical_card')::bigint digital_redeemed,
           count(*) filter (where source = 'physical_card')::bigint physical_redeemed,
           count(*)::bigint redeemed
    from public.loyalty_rewards
    where phone = public.loyalty_phone(p_phone) and voided_at is null
  )
  select jsonb_build_object(
    'stamps', stamps,
    'played_seconds', seconds,
    'redeemed', redeemed,
    'digital_redeemed', digital_redeemed,
    'physical_redeemed', physical_redeemed,
    'available', greatest(0, floor(stamps / 10.0)::bigint - digital_redeemed),
    'progress', greatest(0, stamps - digital_redeemed * 10) % 10,
    'deficit', greatest(0, digital_redeemed * 10 - stamps)
  ) from s, r
$$;

create or replace function public.loyalty_quote(p_session_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  r public.sessions;
  slot jsonb;
  seconds numeric;
  choices jsonb := '[]';
  credit numeric;
  booked_mins numeric;
  booked_credit numeric;
begin
  select * into r from public.sessions where id = p_session_id;
  if not found then raise exception 'Session not found'; end if;

  for slot in select * from jsonb_array_elements(public.loyalty_slots(to_jsonb(r))) loop
    select coalesce(sum(extract(epoch from upper(x) - lower(x))), 0)
      into seconds
      from unnest(public.loyalty_play_ranges(to_jsonb(r), now(), slot->>'name')) x;
    booked_mins := least(60, coalesce((slot->>'minutes')::numeric, 0));
    credit := round(least(booked_mins, seconds / 60) / 60 * coalesce((slot->>'rate')::numeric, 0));
    booked_credit := round(booked_mins / 60 * coalesce((slot->>'rate')::numeric, 0));
    if booked_credit > 0 then
      choices := choices || jsonb_build_array(jsonb_build_object(
        'name', slot->>'name',
        'credit', greatest(0, credit),
        'minutes', greatest(0, least(booked_mins, seconds / 60)),
        'booked_credit', booked_credit,
        'booked_minutes', booked_mins
      ));
    end if;
  end loop;

  return public.loyalty_balance(r.customer_phone)
    || jsonb_build_object(
      'phone', public.loyalty_phone(r.customer_phone),
      'choices', choices,
      'session_seconds', public.loyalty_seconds(to_jsonb(r), now())
    );
end $$;

-- Drop old 4-arg signature so PostgREST resolves the 6-arg defaulted function unambiguously.
drop function if exists public.loyalty_checkout(uuid, uuid, jsonb, text);

create or replace function public.loyalty_checkout(
  p_staff_id uuid,
  p_session_id uuid,
  p_update jsonb,
  p_station text,
  p_source text default 'digital',
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r public.sessions;
  slot jsonb;
  seconds numeric;
  credit numeric;
  reward public.loyalty_rewards;
  actor text;
  v_source text := coalesce(nullif(trim(p_source), ''), 'digital');
  v_note text := nullif(trim(coalesce(p_note, '')), '');
  allowed text[] := array[
    'status', 'end_time', 'paid', 'payment_method', 'cash_amount', 'online_amount',
    'paid_amount', 'due_amount', 'paid_at', 'amount', 'overtime_amount',
    'discount_amount', 'discount_type', 'discount_value', 'notes', 'extra_stations'
  ];
  k text;
begin
  if v_source not in ('digital', 'physical_card') then
    raise exception 'Unsupported loyalty reward source: %', v_source;
  end if;

  select name into actor from public.staff where id = p_staff_id and active;
  if actor is null then raise exception 'An active staff member is required'; end if;

  select * into r from public.sessions where id = p_session_id for update;
  if not found then raise exception 'Session not found'; end if;

  perform pg_advisory_xact_lock(hashtextextended('loyalty:' || public.loyalty_phone(r.customer_phone), 0));

  select * into reward from public.loyalty_rewards where session_id = r.id and voided_at is null;
  if found then
    if r.status = 'Completed'
       and lower(reward.station_name) = lower(p_station)
       and coalesce(reward.source, 'digital') = v_source
       and reward.checkout_payload = p_update then
      return to_jsonb(r);
    end if;
    raise exception 'This session already redeemed a reward';
  end if;

  if exists(select 1 from public.loyalty_rewards where session_id = r.id) then
    raise exception 'This returned reward belongs to an earlier checkout; start a new session to redeem it again';
  end if;

  if r.status <> 'Active' or public.loyalty_phone(r.customer_phone) = '' then
    raise exception 'An active gaming session with a customer phone is required';
  end if;

  if v_source = 'digital' and (public.loyalty_balance(r.customer_phone)->>'available')::int < 1 then
    raise exception 'No free-hour reward is available';
  end if;

  if p_update->>'status' is distinct from 'Completed'
     or coalesce(p_update->>'notes', '') ilike '%[Payment: Waived%'
     or coalesce(p_update->>'notes', '') ilike '%[Internal Sale]%' then
    raise exception 'Complete a regular session to redeem a reward';
  end if;

  for k in select jsonb_object_keys(p_update) loop
    if not k = any(allowed) then
      raise exception 'Unsupported checkout field: %', k;
    end if;
  end loop;

  select x into slot from jsonb_array_elements(public.loyalty_slots(to_jsonb(r))) x where lower(x->>'name') = lower(p_station);
  if slot is null then raise exception 'Select a station in this session'; end if;

  if v_source = 'physical_card' then
    -- Physical stamp cards have already been earned offline; allow up to 1 free booked hour on the selected station.
    credit := round(least(60, coalesce((slot->>'minutes')::numeric, 0)) / 60 * coalesce((slot->>'rate')::numeric, 0));
  else
    select coalesce(sum(extract(epoch from upper(x) - lower(x))), 0)
      into seconds
      from unnest(public.loyalty_play_ranges(to_jsonb(r), clock_timestamp(), p_station)) x;
    -- Digital credit cannot exceed one hour, the selected station's booked charge, or its elapsed play.
    credit := round(least(60, coalesce((slot->>'minutes')::numeric, 0), seconds / 60) / 60 * coalesce((slot->>'rate')::numeric, 0));
  end if;

  if credit <= 0 then raise exception 'The selected station has no eligible playing time'; end if;

  if coalesce((p_update->>'discount_value')::numeric, 0) <> 0
     or coalesce((p_update->>'discount_amount')::numeric, 0) > credit
     or coalesce((p_update->>'discount_amount')::numeric, 0) <= 0 then
    raise exception 'Reward amount changed; reopen checkout and try again';
  end if;

  credit := (p_update->>'discount_amount')::numeric;

  if p_update->>'amount' is null
     or (p_update->>'amount')::numeric <> greatest(0, public.loyalty_bill_base(to_jsonb(r)) + coalesce((p_update->>'overtime_amount')::numeric, 0) - credit) then
    raise exception 'Bill changed; reopen checkout to refresh the free-hour credit';
  end if;

  if coalesce((p_update->>'overtime_amount')::numeric, 0) < 0
     or coalesce((p_update->>'paid_amount')::numeric, 0) < 0
     or coalesce((p_update->>'due_amount')::numeric, 0) < 0
     or coalesce((p_update->>'paid_amount')::numeric, 0) + coalesce((p_update->>'due_amount')::numeric, 0) <> (p_update->>'amount')::numeric then
    raise exception 'Invalid reward checkout payment totals';
  end if;

  if coalesce((p_update->>'cash_amount')::numeric, 0) < 0
     or coalesce((p_update->>'online_amount')::numeric, 0) < 0
     or coalesce((p_update->>'cash_amount')::numeric, 0) + coalesce((p_update->>'online_amount')::numeric, 0) <> coalesce((p_update->>'paid_amount')::numeric, 0) then
    raise exception 'Invalid reward checkout cash/bank totals';
  end if;

  if (p_update->>'amount')::numeric < r.food_total then
    raise exception 'A loyalty reward cannot discount food';
  end if;

  insert into public.loyalty_rewards(session_id, phone, station_name, discount, staff_name, checkout_payload, source, note)
  values (r.id, public.loyalty_phone(r.customer_phone), slot->>'name', credit, actor, p_update, v_source, v_note);

  p_update := p_update || jsonb_build_object('loyalty_discount', credit);
  r := jsonb_populate_record(r, p_update);

  update public.sessions
  set status = r.status,
      end_time = r.end_time,
      paid = r.paid,
      payment_method = r.payment_method,
      cash_amount = r.cash_amount,
      online_amount = r.online_amount,
      paid_amount = r.paid_amount,
      due_amount = r.due_amount,
      paid_at = r.paid_at,
      amount = r.amount,
      overtime_amount = r.overtime_amount,
      discount_amount = r.discount_amount,
      discount_type = r.discount_type,
      discount_value = r.discount_value,
      notes = r.notes,
      extra_stations = r.extra_stations,
      loyalty_discount = credit
  where id = r.id
  returning * into r;

  return to_jsonb(r);
end $$;

revoke all on function public.loyalty_balance(text), public.loyalty_quote(uuid), public.loyalty_checkout(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated;
grant execute on function public.loyalty_balance(text), public.loyalty_quote(uuid), public.loyalty_checkout(uuid, uuid, jsonb, text, text, text) to anon, authenticated;
notify pgrst, 'reload schema';
commit;
