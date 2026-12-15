-- mtg-setup.sql — tables for the Budget Decks registry.
-- Run once in Supabase Dashboard → SQL Editor, in the same project as
-- bridge-system (it reuses that project's auth users and `profiles` table).
-- Safe to re-run.
--
-- Writes to mtg_submissions only ever happen through the mtg-submit edge
-- function (service role), which re-prices every deck itself. There is no
-- insert/update policy for normal users on purpose.
--
-- Running it on an installation from before groups existed migrates it in
-- place: the settings become the Cambridge group's rules, every listing and
-- every admin becomes Cambridge's, and a London group is added. See
-- "Upgrading to groups" in SETUP.md for the steps around it.

-- ─── Site owners ─────────────────────────────────────────────────────────────
-- mtg_admins lists the site owners: they can create groups and are admins of
-- every group. (Before groups, this was the list of admins.) Each group's own
-- admins are in mtg_group_admins, further down.

create table if not exists public.mtg_admins (
  user_id  uuid primary key references auth.users on delete cascade,
  added_at timestamptz not null default now()
);
alter table public.mtg_admins enable row level security;

-- security definer so policies on mtg_admins itself can call it without recursion
create or replace function public.is_mtg_admin()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.mtg_admins where user_id = auth.uid());
$$;

drop policy if exists "mtg_admins: public read"  on public.mtg_admins;
drop policy if exists "mtg_admins: admin insert" on public.mtg_admins;
drop policy if exists "mtg_admins: admin delete" on public.mtg_admins;
create policy "mtg_admins: public read"  on public.mtg_admins for select using (true);
create policy "mtg_admins: admin insert" on public.mtg_admins for insert with check (public.is_mtg_admin());
create policy "mtg_admins: admin delete" on public.mtg_admins for delete using (public.is_mtg_admin());

-- Site-owner list with names, for the site-owner panel.
create or replace function public.mtg_admin_list()
returns table (user_id uuid, display_name text, email text, added_at timestamptz)
language sql security definer stable set search_path = public as $$
  select a.user_id, p.display_name, case when public.is_mtg_admin() then p.email end, a.added_at
  from public.mtg_admins a left join public.profiles p on p.id = a.user_id
  order by a.added_at;
$$;

-- Add a site owner by email (the person must have signed in once already).
create or replace function public.mtg_add_admin(admin_email text)
returns uuid language plpgsql security definer set search_path = public as $$
declare uid uuid;
begin
  if not public.is_mtg_admin() then raise exception 'Only site owners can add site owners'; end if;
  select id into uid from auth.users where lower(email) = lower(trim(admin_email)) limit 1;
  if uid is null then raise exception 'No user with email % has signed in yet', admin_email; end if;
  insert into public.mtg_admins (user_id) values (uid) on conflict do nothing;
  return uid;
end $$;
revoke execute on function public.mtg_add_admin(text) from public, anon;
grant  execute on function public.mtg_add_admin(text) to authenticated;

-- ─── Settings (single row) ───────────────────────────────────────────────────
-- No longer used: each group's rules are in mtg_groups, and the Cambridge group
-- was seeded from this row. The table is left in place, untouched, so that the
-- move to groups can be reversed.

create table if not exists public.mtg_settings (
  id              int primary key default 1 check (id = 1),
  budget_main     numeric(8,2) not null default 25,
  budget_side     numeric(8,2) not null default 7.5,
  format          text not null default 'modern'
                  check (format in ('standard','pioneer','modern','legacy','vintage','pauper','premodern','commander')),
  validity_months int not null default 6 check (validity_months between 1 and 120),
  min_main        int not null default 60,
  max_side        int not null default 15,
  private_by_default boolean not null default false,  -- new decks hidden until published
  updated_at      timestamptz not null default now(),
  updated_by      uuid references auth.users on delete set null
);
alter table public.mtg_settings add column if not exists private_by_default boolean not null default false;
insert into public.mtg_settings (id) values (1) on conflict do nothing;
alter table public.mtg_settings enable row level security;

drop policy if exists "mtg_settings: public read"  on public.mtg_settings;
drop policy if exists "mtg_settings: admin update" on public.mtg_settings;
create policy "mtg_settings: public read"  on public.mtg_settings for select using (true);
create policy "mtg_settings: admin update" on public.mtg_settings for update
  using (public.is_mtg_admin()) with check (public.is_mtg_admin());

create or replace function public.mtg_settings_touch()
returns trigger language plpgsql as $$
begin new.updated_at = now(); new.updated_by = auth.uid(); return new; end $$;
drop trigger if exists mtg_settings_touch on public.mtg_settings;
create trigger mtg_settings_touch before update on public.mtg_settings
  for each row execute procedure public.mtg_settings_touch();

-- ─── Groups ──────────────────────────────────────────────────────────────────
-- A play group: its own rules, admins and deck list.

create table if not exists public.mtg_groups (
  id              uuid primary key default gen_random_uuid(),
  slug            text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),   -- ?g=<slug>
  name            text not null check (btrim(name) <> ''),
  budget_main     numeric(8,2) not null default 25,
  budget_side     numeric(8,2) not null default 7.5,
  format          text not null default 'modern'
                  check (format in ('standard','pioneer','modern','legacy','vintage','pauper','premodern','commander')),
  validity_months int not null default 6 check (validity_months between 1 and 120),
  min_main        int not null default 60,
  max_side        int not null default 15,
  private_by_default boolean not null default false,  -- new decks hidden until published
  -- A new sideboard for a listed main deck that has since gone over budget can be
  -- registered on its own: the main deck keeps its earlier validation and expiry.
  side_reregister boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  updated_by      uuid references auth.users on delete set null
);
alter table public.mtg_groups enable row level security;

create table if not exists public.mtg_group_admins (
  group_id uuid not null references public.mtg_groups on delete cascade,
  user_id  uuid not null references auth.users on delete cascade,
  added_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
alter table public.mtg_group_admins enable row level security;

-- First run only (never overwrites): Cambridge takes over the old settings row
-- and the existing admins, then London is added with its own rules. London is
-- created a moment later so that Cambridge stays the default (earliest) group.
do $$
declare cam uuid;
begin
  if exists (select 1 from public.mtg_groups) then return; end if;
  insert into public.mtg_groups (slug, name, budget_main, budget_side, format, validity_months, min_main, max_side, private_by_default)
  select 'cambridge', 'Cambridge', budget_main, budget_side, format, validity_months, min_main, max_side, private_by_default
  from public.mtg_settings where id = 1
  returning id into cam;
  insert into public.mtg_groups (slug, name, budget_main, budget_side, format, validity_months, min_main, max_side, side_reregister, created_at)
  values ('london', 'London', 25, 10, 'modern', 12, 60, 15, true, now() + interval '1 second');
  insert into public.mtg_group_admins (group_id, user_id, added_at)
  select cam, user_id, added_at from public.mtg_admins;
end $$;

-- Admin of one group: a site owner, or listed for that group.
-- security definer so policies on mtg_group_admins itself can call it without recursion
create or replace function public.is_mtg_group_admin(gid uuid)
returns boolean language sql security definer stable set search_path = public as $$
  select public.is_mtg_admin()
      or exists (select 1 from public.mtg_group_admins where group_id = gid and user_id = auth.uid());
$$;

-- Group admins may change the name and the rules, never id or slug: the update
-- policy picks the rows, the column grant picks the columns. Groups are created
-- through mtg_create_group, and there is no delete from the client.
drop policy if exists "mtg_groups: public read"  on public.mtg_groups;
drop policy if exists "mtg_groups: admin update" on public.mtg_groups;
create policy "mtg_groups: public read"  on public.mtg_groups for select using (true);
create policy "mtg_groups: admin update" on public.mtg_groups for update
  using (public.is_mtg_group_admin(id)) with check (public.is_mtg_group_admin(id));
revoke insert, update, delete on public.mtg_groups from anon, authenticated;
grant update (name, budget_main, budget_side, format, validity_months, min_main, max_side, private_by_default, side_reregister)
  on public.mtg_groups to authenticated;

drop trigger if exists mtg_groups_touch on public.mtg_groups;
create trigger mtg_groups_touch before update on public.mtg_groups
  for each row execute procedure public.mtg_settings_touch();

-- Site owners: create a group, with the default rules and no admins of its own.
create or replace function public.mtg_create_group(group_name text, group_slug text)
returns public.mtg_groups language plpgsql security definer set search_path = public as $$
declare g public.mtg_groups;
begin
  if not public.is_mtg_admin() then raise exception 'Only site owners can create groups'; end if;
  group_name := btrim(coalesce(group_name, ''));
  group_slug := lower(btrim(coalesce(group_slug, '')));
  if group_name = '' then raise exception 'The group needs a name'; end if;
  if group_slug !~ '^[a-z0-9][a-z0-9-]*$' then
    raise exception 'The short name can only contain lower-case letters, digits and hyphens';
  end if;
  if exists (select 1 from public.mtg_groups where slug = group_slug) then
    raise exception 'There is already a group called "%"', group_slug;
  end if;
  insert into public.mtg_groups (slug, name) values (group_slug, group_name) returning * into g;
  return g;
end $$;
revoke execute on function public.mtg_create_group(text, text) from public, anon;
grant  execute on function public.mtg_create_group(text, text) to authenticated;

drop policy if exists "mtg_group_admins: public read"  on public.mtg_group_admins;
drop policy if exists "mtg_group_admins: admin insert" on public.mtg_group_admins;
drop policy if exists "mtg_group_admins: admin delete" on public.mtg_group_admins;
create policy "mtg_group_admins: public read"  on public.mtg_group_admins for select using (true);
create policy "mtg_group_admins: admin insert" on public.mtg_group_admins for insert
  with check (public.is_mtg_group_admin(group_id));
create policy "mtg_group_admins: admin delete" on public.mtg_group_admins for delete
  using (public.is_mtg_group_admin(group_id));

-- A group's admins with names, for its admin panel. Emails only for that group's admins.
create or replace function public.mtg_group_admin_list(gid uuid)
returns table (user_id uuid, display_name text, email text, added_at timestamptz)
language sql security definer stable set search_path = public as $$
  select a.user_id, p.display_name, case when public.is_mtg_group_admin(gid) then p.email end, a.added_at
  from public.mtg_group_admins a left join public.profiles p on p.id = a.user_id
  where a.group_id = gid
  order by a.added_at;
$$;

-- Add a group admin by email (the person must have signed in once already).
create or replace function public.mtg_add_group_admin(gid uuid, admin_email text)
returns uuid language plpgsql security definer set search_path = public as $$
declare uid uuid;
begin
  if not public.is_mtg_group_admin(gid) then raise exception 'Only this group''s admins can add admins'; end if;
  if not exists (select 1 from public.mtg_groups where id = gid) then raise exception 'No such group'; end if;
  select id into uid from auth.users where lower(email) = lower(trim(admin_email)) limit 1;
  if uid is null then raise exception 'No user with email % has signed in yet', admin_email; end if;
  insert into public.mtg_group_admins (group_id, user_id) values (gid, uid) on conflict do nothing;
  return uid;
end $$;
revoke execute on function public.mtg_add_group_admin(uuid, text) from public, anon;
grant  execute on function public.mtg_add_group_admin(uuid, text) to authenticated;

-- ─── Submissions ─────────────────────────────────────────────────────────────

create table if not exists public.mtg_submissions (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  submitted_by   uuid references auth.users on delete set null,
  submitter_name text,
  deck_name      text,
  link           text not null,                 -- canonical builder URL (#d=…)
  deck_hash      text not null,                 -- sha256 of the sorted 75
  colors         text not null default '',      -- WUBRG subset, '' = colourless
  featured       jsonb,                         -- { name, art, uri }
  key_cards      text[] not null default '{}',
  cards          jsonb not null,                -- { main:[[qty,name,unit]], side:[…] }
  main_count     int not null,
  side_count     int not null,
  main_total     numeric(8,2),                  -- as priced at validation
  side_total     numeric(8,2),
  budget_main    numeric(8,2) not null,         -- rules it was validated under
  budget_side    numeric(8,2) not null,
  format         text not null,
  price_date     timestamptz,                   -- price-data build time used
  valid_from     date not null,
  valid_until    date not null,
  imported       boolean not null default false, -- admin import of a past approval
  notes          text,
  refreshed_at   timestamptz,                   -- last time validity was bumped
  refresh_count  int not null default 0
);
-- columns added after the first version of this script
alter table public.mtg_submissions add column if not exists refreshed_at  timestamptz;
alter table public.mtg_submissions add column if not exists refresh_count int not null default 0;
alter table public.mtg_submissions add column if not exists is_public boolean not null default true;
-- Cards found to be no longer legal by the admin legality check, e.g. '{"Malevolent Rumble (banned)"}'.
-- Non-empty = the site treats the deck as not valid (hidden like an expired one).
alter table public.mtg_submissions add column if not exists illegal_cards text[] not null default '{}';
alter table public.mtg_submissions add column if not exists legality_checked_at timestamptz;
-- Groups. A listing belongs to the group it was submitted to and validated
-- under; listings from before groups existed all become Cambridge's.
alter table public.mtg_submissions add column if not exists group_id uuid references public.mtg_groups;
update public.mtg_submissions set group_id = (select id from public.mtg_groups where slug = 'cambridge')
  where group_id is null;
alter table public.mtg_submissions alter column group_id set not null;
-- sha256 of the sorted main deck alone: listings sharing it are one main deck
-- with different sideboards. Null on older rows until an admin runs
-- "Recompute colours & fingerprints".
alter table public.mtg_submissions add column if not exists main_hash text;
-- Sideboard-only registration: the sideboard was priced on the day, the main
-- deck was not and keeps the validation (total, dates) of the whole-deck listing
-- base_id. That is provenance only: the row stands on its own if the base goes.
alter table public.mtg_submissions add column if not exists side_only boolean not null default false;
alter table public.mtg_submissions add column if not exists base_id uuid references public.mtg_submissions on delete set null;
create index if not exists mtg_submissions_group       on public.mtg_submissions (group_id);
create index if not exists mtg_submissions_main_hash   on public.mtg_submissions (main_hash);
create index if not exists mtg_submissions_valid_until on public.mtg_submissions (valid_until desc);
create index if not exists mtg_submissions_hash        on public.mtg_submissions (deck_hash);
alter table public.mtg_submissions enable row level security;

drop policy if exists "mtg_submissions: public read"  on public.mtg_submissions;
drop policy if exists "mtg_submissions: admin delete" on public.mtg_submissions;
drop policy if exists "mtg_submissions: read visible" on public.mtg_submissions;
drop policy if exists "mtg_submissions: owner delete private" on public.mtg_submissions;
-- Private (unpublished) decks are visible only to their submitter and their group's admins.
create policy "mtg_submissions: read visible" on public.mtg_submissions for select
  using (is_public or submitted_by = auth.uid() or public.is_mtg_group_admin(group_id));
create policy "mtg_submissions: admin delete" on public.mtg_submissions for delete
  using (public.is_mtg_group_admin(group_id));
-- Submitters can delete their own decks while they are still private. Once a
-- deck is published only its group's admins can remove it.
create policy "mtg_submissions: owner delete private" on public.mtg_submissions for delete
  using (submitted_by = auth.uid() and not is_public);

-- Publish or hide one deck. Owners can publish their own (one-way: once public,
-- only an admin can hide it again); admins of the deck's group can do either.
-- (A function rather than an update policy, so nothing else on the row can be changed.)
create or replace function public.mtg_set_public(submission_id uuid, make_public boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare owner uuid; gid uuid;
begin
  select submitted_by, group_id into owner, gid from public.mtg_submissions where id = submission_id;
  if not found then raise exception 'No such deck'; end if;
  if not public.is_mtg_group_admin(gid) then
    if owner is distinct from auth.uid() then raise exception 'You can only publish or hide your own decks'; end if;
    if not make_public then raise exception 'Only admins can hide a published deck'; end if;
  end if;
  update public.mtg_submissions set is_public = make_public where id = submission_id;
  return make_public;
end $$;
revoke execute on function public.mtg_set_public(uuid, boolean) from public, anon;
grant  execute on function public.mtg_set_public(uuid, boolean) to authenticated;

-- Group admin: publish every hidden deck of that group (e.g. after its event). Returns how many.
drop function if exists public.mtg_publish_all();   -- the version from before groups
create or replace function public.mtg_publish_all(gid uuid)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not public.is_mtg_group_admin(gid) then raise exception 'Only this group''s admins can publish all its decks'; end if;
  update public.mtg_submissions set is_public = true where group_id = gid and not is_public;
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.mtg_publish_all(uuid) from public, anon;
grant  execute on function public.mtg_publish_all(uuid) to authenticated;

-- ─── Bootstrap ───────────────────────────────────────────────────────────────
-- After you have signed in to the site once, make yourself the site owner
-- (admin of every group; further admins are added per group on the site):
--
--   insert into public.mtg_admins (user_id)
--   select id from auth.users where email = 'you@example.com';
