-- Auto-link food/drink inventory items to matching ChillPill menu items,
-- match unlinked/custom-entry sales by item name (preserving archive cleanup safeguards),
-- and backfill links/missing stock deductions safely without duplicating existing allocations.
begin;

-- Helper: resolve the best matching menu_item_id for a non-equipment inventory item by name & supplier.
create or replace function public.inventory_find_menu_match(p_name text, p_supplier text default null)
returns uuid language sql stable set search_path = public, pg_temp as $$
  select m.id
  from public.menu_items m
  where lower(trim(m.name)) = lower(trim(coalesce(p_name, '')))
    and (
      coalesce(nullif(lower(trim(coalesce(p_supplier, ''))), ''), 'chillpill') in ('chillpill', 'own', 'cafe', 'chillpill cafe', 'chillpill gaming cafe')
        and coalesce(m.supplier, 'chillpill') = 'chillpill'
      or (lower(coalesce(p_supplier, '')) like '%bro%' and m.supplier = 'bros_burger')
      or (lower(coalesce(p_supplier, '')) like '%bardali%' and m.supplier = 'bardali')
      or nullif(trim(coalesce(p_supplier, '')), '') is null
    )
  order by case when coalesce(m.supplier, 'chillpill') = 'chillpill' then 0 else 1 end, m.created_at asc
  limit 1
$$;

-- Helper: determine whether a food_items JSON entry matches an inventory_items row.
-- Exact menu_item_id always wins; name fallback applies only when no active inventory item
-- already owns that line's menu_item_id (so partner items & duplicate names never double-deduct).
create or replace function public.inventory_food_matches_item(p_food jsonb, p_item public.inventory_items)
returns boolean language sql stable set search_path = public, pg_temp as $$
  select case
    when coalesce(p_food->>'id', '') = '_extra_ctrl' then false
    when p_item.menu_item_id is not null and p_food->>'id' = p_item.menu_item_id::text then true
    when p_item.category = 'Gaming equipment' then false
    when lower(trim(coalesce(p_food->>'name', ''))) = '' then false
    when lower(trim(p_food->>'name')) <> lower(trim(p_item.name)) then false
    when exists (
      select 1 from public.inventory_items other_inv
      where other_inv.active
        and other_inv.menu_item_id is not null
        and other_inv.menu_item_id::text = p_food->>'id'
    ) then false
    when (
      coalesce(nullif(lower(trim(coalesce(p_food->>'supplier', p_food->>'source', ''))), ''), 'chillpill') = 'chillpill'
      and lower(coalesce(p_item.supplier, '')) not like '%bro%'
      and lower(coalesce(p_item.supplier, '')) not like '%bardali%'
    )
    or (
      lower(coalesce(p_food->>'supplier', p_food->>'source', '')) = 'bros_burger'
      and lower(coalesce(p_item.supplier, '')) like '%bro%'
    )
    or (
      lower(coalesce(p_food->>'supplier', p_food->>'source', '')) = 'bardali'
      and lower(coalesce(p_item.supplier, '')) like '%bardali%'
    ) then
      -- If multiple unlinked inventory rows share the exact same name, only match the first one deterministically.
      not exists (
        select 1 from public.inventory_items earlier_inv
        where earlier_inv.active
          and earlier_inv.id < p_item.id
          and earlier_inv.category <> 'Gaming equipment'
          and lower(trim(earlier_inv.name)) = lower(trim(p_item.name))
          and (
            coalesce(earlier_inv.supplier, '') = coalesce(p_item.supplier, '')
            or (
              lower(coalesce(earlier_inv.supplier, '')) not like '%bro%'
              and lower(coalesce(earlier_inv.supplier, '')) not like '%bardali%'
              and lower(coalesce(p_item.supplier, '')) not like '%bro%'
              and lower(coalesce(p_item.supplier, '')) not like '%bardali%'
            )
          )
      )
    else false
  end
$$;

-- Updated save function: auto-links menu_item_id by exact name for non-equipment items if left blank.
create or replace function public.inventory_save_item(p_staff_id uuid, p_item jsonb)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_opening numeric;
  v_staff text;
  v_existing public.inventory_items;
  v_category text := coalesce(nullif(trim(p_item->>'category'), ''), 'Food & drinks');
  v_menu_id uuid := nullif(p_item->>'menu_item_id', '')::uuid;
begin
  select name into v_staff from public.staff where id = p_staff_id and active and role = 'admin';
  if not found then raise exception 'An active admin is required to manage inventory items.'; end if;
  if nullif(trim(p_item->>'name'), '') is null then raise exception 'Item name is required.'; end if;
  if v_category = 'Gaming equipment' and v_menu_id is not null then
    raise exception 'Gaming equipment uses issue/return movements, not menu sales.';
  end if;

  if v_category <> 'Gaming equipment' and v_menu_id is null then
    v_menu_id := public.inventory_find_menu_match(p_item->>'name', p_item->>'supplier');
  end if;

  if nullif(p_item->>'id', '') is null then
    v_opening := coalesce((p_item->>'opening_stock')::numeric, 0);
    if v_opening < 0 then raise exception 'Opening stock cannot be negative.'; end if;
    insert into public.inventory_items(name, sku, category, unit, reorder_level, unit_cost, supplier, menu_item_id, units_per_sale)
    values(
      trim(p_item->>'name'),
      nullif(trim(p_item->>'sku'), ''),
      v_category,
      coalesce(nullif(trim(p_item->>'unit'), ''), 'pcs'),
      coalesce((p_item->>'reorder_level')::numeric, 5),
      coalesce((p_item->>'unit_cost')::numeric, 0),
      nullif(trim(p_item->>'supplier'), ''),
      v_menu_id,
      coalesce((p_item->>'units_per_sale')::numeric, 1)
    ) returning id into v_id;
    if v_opening > 0 then
      update public.inventory_items set quantity = v_opening where id = v_id;
      insert into public.inventory_movements(item_id, movement_type, quantity_change, balance_after, unit_cost, reason, staff_id, staff_name)
      values(v_id, 'opening', v_opening, v_opening, coalesce((p_item->>'unit_cost')::numeric, 0), 'Opening stock', p_staff_id, v_staff);
    end if;
  else
    v_id := (p_item->>'id')::uuid;
    select * into v_existing from public.inventory_items where id = v_id for update;
    if not found then raise exception 'Inventory item no longer exists.'; end if;
    if v_existing.issued_quantity > 0 and (coalesce((p_item->>'active')::boolean, true) = false or v_category <> v_existing.category or p_item->>'unit' <> v_existing.unit) then
      raise exception 'Return issued equipment before archiving it or changing its unit/category.';
    end if;
    if (v_existing.menu_item_id is distinct from v_menu_id or
        v_existing.units_per_sale <> coalesce((p_item->>'units_per_sale')::numeric, 1) or
        v_existing.unit <> p_item->>'unit') and exists(
      select 1 from public.inventory_session_stock a join public.sessions s on s.id = a.session_id
      where a.item_id = v_id and a.quantity > 0 and s.status in ('Active', 'Booked')) then
      raise exception 'Finish the linked active orders before changing this item unit or menu link.';
    end if;
    update public.inventory_items set
      name = trim(p_item->>'name'),
      sku = nullif(trim(p_item->>'sku'), ''),
      category = v_category,
      unit = coalesce(nullif(trim(p_item->>'unit'), ''), 'pcs'),
      reorder_level = (p_item->>'reorder_level')::numeric,
      unit_cost = (p_item->>'unit_cost')::numeric,
      supplier = nullif(trim(p_item->>'supplier'), ''),
      menu_item_id = v_menu_id,
      units_per_sale = coalesce((p_item->>'units_per_sale')::numeric, 1),
      active = coalesce((p_item->>'active')::boolean, true)
    where id = v_id;
  end if;
  return v_id;
end $$;

-- Delta-based session stock tracking with safe name fallback + archive cleanup safeguard.
create or replace function public.inventory_track_session()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_item public.inventory_items;
  v_old_food jsonb := '[]';
  v_new_food jsonb := '[]';
  v_old numeric;
  v_new numeric;
  v_allocated numeric;
  v_target numeric;
  v_delta numeric;
  v_balance numeric;
  v_session uuid;
  v_staff uuid;
  v_name text;
begin
  if TG_OP = 'DELETE' and public.archive_is_cleanup() then return OLD; end if;

  if TG_OP <> 'INSERT' then
    v_session := OLD.id; v_staff := OLD.staff_id; v_name := OLD.staff_name;
    if OLD.status <> 'Cancelled' then v_old_food := coalesce(OLD.food_items, '[]'); end if;
  end if;
  if TG_OP <> 'DELETE' then
    v_session := NEW.id; v_staff := NEW.staff_id; v_name := NEW.staff_name;
    if NEW.status <> 'Cancelled' then v_new_food := coalesce(NEW.food_items, '[]'); end if;
  end if;

  -- Deterministic lock order prevents two multi-item orders deadlocking each other.
  for v_item in
    select i.* from public.inventory_items i
    where (
      i.active and exists (
        select 1 from jsonb_array_elements(v_old_food || v_new_food) f
        where public.inventory_food_matches_item(f, i)
      )
    ) or exists (
      select 1 from public.inventory_session_stock a
      where a.session_id = v_session and a.item_id = i.id and a.quantity > 0
    )
    order by i.id for update
  loop
    select coalesce(sum(greatest(0, (f->>'qty')::numeric)), 0)
      into v_old
      from jsonb_array_elements(v_old_food) f
      where public.inventory_food_matches_item(f, v_item);

    select coalesce(sum(greatest(0, (f->>'qty')::numeric)), 0)
      into v_new
      from jsonb_array_elements(v_new_food) f
      where public.inventory_food_matches_item(f, v_item);

    select quantity into v_allocated from public.inventory_session_stock where session_id = v_session and item_id = v_item.id;
    v_allocated := coalesce(v_allocated, 0);

    v_target := case
      when TG_OP = 'DELETE' or (TG_OP <> 'DELETE' and NEW.status = 'Cancelled') then 0
      else greatest(0, v_allocated + (v_new - v_old) * v_item.units_per_sale)
    end;
    if not v_item.active then v_target := least(v_target, v_allocated); end if;
    v_target := round(v_target, 3);
    v_delta := v_target - v_allocated;
    if v_delta = 0 then continue; end if;

    v_balance := v_item.quantity - v_delta;
    if v_balance < 0 then
      raise exception 'Insufficient stock for %. Available: % %.', v_item.name, v_item.quantity, v_item.unit;
    end if;

    update public.inventory_items set quantity = v_balance where id = v_item.id;
    insert into public.inventory_movements(item_id, session_id, movement_type, quantity_change, balance_after, unit_cost, reason, staff_id, staff_name)
    values(
      v_item.id,
      v_session,
      case when v_delta > 0 then 'sale' else 'return' end,
      -v_delta,
      v_balance,
      v_item.unit_cost,
      case
        when TG_OP = 'DELETE' then 'Session deleted: stock returned'
        when v_delta > 0 then 'Food order added'
        else 'Food order reduced or cancelled'
      end,
      v_staff,
      coalesce(nullif(v_name, ''), 'Session order')
    );

    if TG_OP <> 'DELETE' then
      insert into public.inventory_session_stock(session_id, item_id, quantity)
      values(v_session, v_item.id, v_target)
      on conflict(session_id, item_id) do update set quantity = excluded.quantity;
    end if;
  end loop;

  if TG_OP = 'DELETE' then return OLD; end if;
  return NEW;
end $$;

-- Automatically link unlinked inventory rows when a matching menu item is added later.
create or replace function public.inventory_auto_link_menu()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.inventory_items i
  set menu_item_id = NEW.id
  where i.active
    and i.menu_item_id is null
    and i.category <> 'Gaming equipment'
    and lower(trim(i.name)) = lower(trim(NEW.name))
    and (
      (coalesce(NEW.supplier, 'chillpill') = 'chillpill'
        and lower(coalesce(i.supplier, '')) not like '%bro%'
        and lower(coalesce(i.supplier, '')) not like '%bardali%')
      or (NEW.supplier = 'bros_burger' and lower(coalesce(i.supplier, '')) like '%bro%')
      or (NEW.supplier = 'bardali' and lower(coalesce(i.supplier, '')) like '%bardali%')
    );
  return NEW;
end $$;

drop trigger if exists inventory_menu_autolink on public.menu_items;
create trigger inventory_menu_autolink
  after insert on public.menu_items
  for each row execute function public.inventory_auto_link_menu();

-- One-time backfill: auto-link any existing unlinked active food/drink inventory items to matching menu items.
update public.inventory_items i
set menu_item_id = public.inventory_find_menu_match(i.name, i.supplier)
where i.active
  and i.menu_item_id is null
  and i.category <> 'Gaming equipment'
  and public.inventory_find_menu_match(i.name, i.supplier) is not null;

revoke all on function
  public.inventory_find_menu_match(text, text),
  public.inventory_food_matches_item(jsonb, public.inventory_items),
  public.inventory_save_item(uuid, jsonb),
  public.inventory_track_session(),
  public.inventory_auto_link_menu()
from public;

grant execute on function public.inventory_save_item(uuid, jsonb) to anon, authenticated;

notify pgrst, 'reload schema';
commit;
