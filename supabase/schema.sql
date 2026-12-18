-- =====================================================================
-- Coursework tracker: Supabase schema, Row Level Security and functions
-- =====================================================================
-- Run this whole file once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- It is safe to run again later (it uses IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS).
--
-- Model
--   profiles           one row per user (student or teacher), created automatically at sign-up
--   workspaces         one per student; owned by that student
--   workspace_members  teachers who have joined a student's workspace (read-only access)
--   workspace_invites  one active invitation code per workspace (expires after 7 days)
--   groups             a parent card, e.g. "Ancient History Lecture", with an optional deadline
--   tasks              the numbered items inside a group
--
-- Security summary
--   * Every table has RLS enabled. The anon role has no access to anything.
--   * Students (workspace owners) can read and write their own workspace.
--   * Teachers can only READ a workspace they joined with a valid code.
--   * Codes are generated and checked on the server; failed attempts are rate limited.
--   * Deletes in the app are "soft" (deleted_at) so items can be restored.
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text not null default '',
  full_name   text not null default '' check (char_length(full_name) <= 80),
  role        text not null check (role in ('student', 'teacher')),
  created_at  timestamptz not null default now()
);

create table if not exists public.workspaces (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references public.profiles (id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 120),
  created_at  timestamptz not null default now()
);
create index if not exists workspaces_owner_idx on public.workspaces (owner_id);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  role         text not null default 'teacher' check (role = 'teacher'),
  joined_at    timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index if not exists workspace_members_user_idx on public.workspace_members (user_id);

create table if not exists public.workspace_invites (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  code         text not null unique,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null
);

create table if not exists public.invite_attempts (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  attempted_at timestamptz not null default now()
);
create index if not exists invite_attempts_user_idx on public.invite_attempts (user_id, attempted_at);

create table if not exists public.groups (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  title        text not null check (char_length(btrim(title)) between 1 and 120),
  description  text not null default '' check (char_length(description) <= 2000),
  deadline     date,
  position     integer not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  unique (id, workspace_id)
);
create index if not exists groups_workspace_idx on public.groups (workspace_id);

create table if not exists public.tasks (
  id           uuid primary key default gen_random_uuid(),
  group_id     uuid not null,
  workspace_id uuid not null,          -- filled in automatically from the group
  number       integer check (number is null or number >= 0),
  title        text not null check (char_length(btrim(title)) between 1 and 200),
  note         text not null default '' check (char_length(note) <= 2000),
  completed    boolean not null default false,
  completed_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  deleted_at   timestamptz,
  foreign key (group_id, workspace_id) references public.groups (id, workspace_id) on delete cascade
);
create index if not exists tasks_workspace_idx on public.tasks (workspace_id);
create index if not exists tasks_group_idx on public.tasks (group_id);

-- ---------------------------------------------------------------------
-- Helper functions used by the policies (SECURITY DEFINER so they can read
-- the membership tables without triggering recursive RLS checks)
-- ---------------------------------------------------------------------
create or replace function public.is_workspace_owner(ws uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.workspaces w where w.id = ws and w.owner_id = auth.uid());
$$;

create or replace function public.can_view_workspace(ws uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.workspaces w
    where w.id = ws
      and (w.owner_id = auth.uid()
           or exists (select 1 from public.workspace_members m where m.workspace_id = w.id and m.user_id = auth.uid()))
  );
$$;

-- true when "other" is the owner of a workspace I belong to, or a member of a workspace I own
create or replace function public.shares_workspace_with(other uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.workspaces w
    where (w.owner_id = auth.uid()
           and exists (select 1 from public.workspace_members m where m.workspace_id = w.id and m.user_id = other))
       or (w.owner_id = other
           and exists (select 1 from public.workspace_members m where m.workspace_id = w.id and m.user_id = auth.uid()))
  );
$$;

-- ---------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------
-- New auth user -> profile (+ a workspace for students). The role comes from the sign-up form
-- and is coerced to 'student' or 'teacher'. Doing this in a trigger means it also works when
-- email confirmation is enabled and there is no session yet.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  r text := case when new.raw_user_meta_data ->> 'role' = 'teacher' then 'teacher' else 'student' end;
  n text := left(btrim(coalesce(nullif(new.raw_user_meta_data ->> 'full_name', ''), split_part(coalesce(new.email, ''), '@', 1), '')), 80);
begin
  insert into public.profiles (id, email, full_name, role)
  values (new.id, coalesce(new.email, ''), n, r)
  on conflict (id) do nothing;
  if r = 'student' then
    insert into public.workspaces (owner_id, name)
    values (new.id, left(coalesce(nullif(n, ''), 'Student') || '''s work', 120));
  end if;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.handle_user_email_change()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.profiles set email = coalesce(new.email, '') where id = new.id;
  return new;
end $$;

drop trigger if exists on_auth_user_email_changed on auth.users;
create trigger on_auth_user_email_changed after update of email on auth.users
  for each row when (old.email is distinct from new.email)
  execute function public.handle_user_email_change();

create or replace function public.tg_group_defaults()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then new.workspace_id := old.workspace_id; end if;
  return new;
end $$;

drop trigger if exists groups_defaults on public.groups;
create trigger groups_defaults before insert or update on public.groups
  for each row execute function public.tg_group_defaults();

create or replace function public.tg_task_defaults()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    select g.workspace_id into new.workspace_id from public.groups g where g.id = new.group_id;
    if new.workspace_id is null then raise exception 'That group no longer exists.'; end if;
    if new.completed then new.completed_at := now(); end if;
  else
    new.workspace_id := old.workspace_id;   -- tasks never move between groups
    new.group_id := old.group_id;
    if new.completed is distinct from old.completed then
      new.completed_at := case when new.completed then now() else null end;
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists tasks_defaults on public.tasks;
create trigger tasks_defaults before insert or update on public.tasks
  for each row execute function public.tg_task_defaults();

-- ---------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------
alter table public.profiles          enable row level security;
alter table public.workspaces        enable row level security;
alter table public.workspace_members enable row level security;
alter table public.workspace_invites enable row level security;
alter table public.invite_attempts   enable row level security;   -- no policies: only server functions touch it
alter table public.groups            enable row level security;
alter table public.tasks             enable row level security;

-- profiles: read yourself and the people you share a workspace with; edit only your own name
drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles for select to authenticated
  using (id = (select auth.uid()) or public.shares_workspace_with(id));

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- workspaces: visible to the owner and to joined teachers; created only by the sign-up trigger
drop policy if exists workspaces_select on public.workspaces;
create policy workspaces_select on public.workspaces for select to authenticated
  using (public.can_view_workspace(id));

-- workspace_members: the owner sees/removes members; a teacher sees/removes only themselves
drop policy if exists members_select on public.workspace_members;
create policy members_select on public.workspace_members for select to authenticated
  using (user_id = (select auth.uid()) or public.is_workspace_owner(workspace_id));

drop policy if exists members_delete on public.workspace_members;
create policy members_delete on public.workspace_members for delete to authenticated
  using (user_id = (select auth.uid()) or public.is_workspace_owner(workspace_id));

-- workspace_invites: only the owner can see or revoke the code (creation goes through rotate_invite)
drop policy if exists invites_select on public.workspace_invites;
create policy invites_select on public.workspace_invites for select to authenticated
  using (public.is_workspace_owner(workspace_id));

drop policy if exists invites_delete on public.workspace_invites;
create policy invites_delete on public.workspace_invites for delete to authenticated
  using (public.is_workspace_owner(workspace_id));

-- groups: owner and joined teachers can read; only the owner can write
drop policy if exists groups_select on public.groups;
create policy groups_select on public.groups for select to authenticated
  using (public.can_view_workspace(workspace_id));

drop policy if exists groups_insert on public.groups;
create policy groups_insert on public.groups for insert to authenticated
  with check (public.is_workspace_owner(workspace_id));

drop policy if exists groups_update on public.groups;
create policy groups_update on public.groups for update to authenticated
  using (public.is_workspace_owner(workspace_id)) with check (public.is_workspace_owner(workspace_id));

drop policy if exists groups_delete on public.groups;
create policy groups_delete on public.groups for delete to authenticated
  using (public.is_workspace_owner(workspace_id));

-- tasks: same rules as groups
drop policy if exists tasks_select on public.tasks;
create policy tasks_select on public.tasks for select to authenticated
  using (public.can_view_workspace(workspace_id));

drop policy if exists tasks_insert on public.tasks;
create policy tasks_insert on public.tasks for insert to authenticated
  with check (public.is_workspace_owner(workspace_id));

drop policy if exists tasks_update on public.tasks;
create policy tasks_update on public.tasks for update to authenticated
  using (public.is_workspace_owner(workspace_id)) with check (public.is_workspace_owner(workspace_id));

drop policy if exists tasks_delete on public.tasks;
create policy tasks_delete on public.tasks for delete to authenticated
  using (public.is_workspace_owner(workspace_id));

-- ---------------------------------------------------------------------
-- Table privileges (defence in depth on top of RLS). Only our own tables are touched.
-- ---------------------------------------------------------------------
revoke all on public.profiles, public.workspaces, public.workspace_members, public.workspace_invites,
              public.invite_attempts, public.groups, public.tasks from anon, authenticated;

grant select on public.profiles, public.workspaces, public.groups, public.tasks to authenticated;
grant update (full_name) on public.profiles to authenticated;
grant select, delete on public.workspace_members, public.workspace_invites to authenticated;
grant insert, update, delete on public.groups, public.tasks to authenticated;

-- ---------------------------------------------------------------------
-- Functions the app calls (RPC)
-- ---------------------------------------------------------------------

-- Create a one-per-workspace invitation code (8 characters, no look-alikes, valid for 7 days).
-- Calling it again replaces the old code.
create or replace function public.rotate_invite(ws uuid)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- 32 symbols
  raw bytea;
  c text := '';
  i int;
begin
  if not public.is_workspace_owner(ws) then
    raise exception 'Only the student who owns this work can create a code.';
  end if;
  loop
    raw := gen_random_bytes(8);
    c := '';
    for i in 0..7 loop
      c := c || substr(alphabet, (get_byte(raw, i) % 32) + 1, 1);
    end loop;
    c := substr(c, 1, 4) || '-' || substr(c, 5, 4);
    exit when not exists (select 1 from public.workspace_invites where code = c);
  end loop;
  insert into public.workspace_invites (workspace_id, code, expires_at)
  values (ws, c, now() + interval '7 days')
  on conflict (workspace_id)
  do update set code = excluded.code, created_at = now(), expires_at = excluded.expires_at;
  return c;
end $$;

-- A teacher redeems a code. Returns {ok, workspace_id} or {ok:false, error}. Failures are returned
-- (not raised) so the attempt is recorded for rate limiting: max 10 failures per 10 minutes.
create or replace function public.join_workspace(invite_code text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  uid uuid := auth.uid();
  my_role text;
  norm text;
  ws uuid;
begin
  if uid is null then
    return jsonb_build_object('ok', false, 'error', 'Please sign in.');
  end if;
  select role into my_role from public.profiles where id = uid;
  if my_role is distinct from 'teacher' then
    return jsonb_build_object('ok', false, 'error', 'Only teacher accounts can join a student''s work with a code.');
  end if;

  delete from public.invite_attempts where attempted_at < now() - interval '1 day';
  if (select count(*) from public.invite_attempts
        where user_id = uid and attempted_at > now() - interval '10 minutes') >= 10 then
    return jsonb_build_object('ok', false, 'error', 'Too many attempts. Try again in a few minutes.');
  end if;

  norm := upper(regexp_replace(coalesce(invite_code, ''), '[^A-Za-z0-9]', '', 'g'));
  if char_length(norm) = 8 then
    norm := substr(norm, 1, 4) || '-' || substr(norm, 5, 4);
    select workspace_id into ws from public.workspace_invites
      where code = norm and expires_at > now();
  end if;

  if ws is null then
    insert into public.invite_attempts (user_id) values (uid);
    return jsonb_build_object('ok', false, 'error', 'That code is invalid or has expired.');
  end if;

  insert into public.workspace_members (workspace_id, user_id, role)
  values (ws, uid, 'teacher')
  on conflict (workspace_id, user_id) do nothing;
  return jsonb_build_object('ok', true, 'workspace_id', ws);
end $$;

-- Create a group and (optionally) its numbered tasks in one atomic step.
create or replace function public.create_group_with_range(
  p_workspace uuid, p_title text, p_description text, p_deadline date, p_start int, p_end int)
returns uuid language plpgsql security invoker set search_path = public as $$
declare
  gid uuid; pos int; a int; b int; t text := btrim(coalesce(p_title, ''));
begin
  if not public.is_workspace_owner(p_workspace) then
    raise exception 'Only the student who owns this work can do that.';
  end if;
  if p_start is not null and p_end is not null then
    a := least(p_start, p_end); b := greatest(p_start, p_end);
    if a < 0 then raise exception 'Numbers must be zero or higher.'; end if;
    if b - a + 1 > 500 then raise exception 'A range can have at most 500 tasks.'; end if;
  elsif p_start is not null or p_end is not null then
    raise exception 'Provide both a start and an end number.';
  end if;
  select coalesce(max(position), 0) + 1 into pos from public.groups where workspace_id = p_workspace;
  insert into public.groups (workspace_id, title, description, deadline, position)
  values (p_workspace, t, coalesce(p_description, ''), p_deadline, pos)
  returning id into gid;
  if a is not null then
    insert into public.tasks (group_id, number, title)
    select gid, n, t || ' ' || n from generate_series(a, b) as n;
  end if;
  return gid;
end $$;

-- Add more numbered tasks to an existing group, skipping numbers that already exist.
create or replace function public.add_task_range(p_group uuid, p_prefix text, p_start int, p_end int)
returns int language plpgsql security invoker set search_path = public as $$
declare
  ws uuid; a int := least(p_start, p_end); b int := greatest(p_start, p_end);
  pre text := btrim(coalesce(p_prefix, '')); added int;
begin
  select workspace_id into ws from public.groups where id = p_group;
  if ws is null then raise exception 'That group no longer exists.'; end if;
  if not public.is_workspace_owner(ws) then raise exception 'Only the student who owns this work can do that.'; end if;
  if pre = '' then raise exception 'Enter a name prefix.'; end if;
  if a < 0 then raise exception 'Numbers must be zero or higher.'; end if;
  if b - a + 1 > 500 then raise exception 'A range can have at most 500 tasks.'; end if;
  insert into public.tasks (group_id, number, title)
  select p_group, n, pre || ' ' || n
  from generate_series(a, b) as n
  where not exists (select 1 from public.tasks t where t.group_id = p_group and t.number = n and t.deleted_at is null);
  get diagnostics added = row_count;
  return added;
end $$;

-- Edit a group; optionally rename tasks whose names start with the old title.
create or replace function public.update_group(
  p_group uuid, p_title text, p_description text, p_deadline date, p_rename_tasks boolean default false)
returns void language plpgsql security invoker set search_path = public as $$
declare
  old_title text; ws uuid; new_title text := btrim(coalesce(p_title, ''));
begin
  select title, workspace_id into old_title, ws from public.groups where id = p_group;
  if ws is null then raise exception 'That group no longer exists.'; end if;
  if not public.is_workspace_owner(ws) then raise exception 'Only the student who owns this work can do that.'; end if;
  update public.groups
    set title = new_title, description = coalesce(p_description, ''), deadline = p_deadline
    where id = p_group;
  if p_rename_tasks and new_title <> old_title then
    update public.tasks
      set title = new_title || substr(title, char_length(old_title) + 1)
      where group_id = p_group and left(title, char_length(old_title) + 1) = old_title || ' ';
  end if;
end $$;

-- Save a manual ordering of groups (first id gets position 1, and so on).
create or replace function public.reorder_groups(p_workspace uuid, p_ids uuid[])
returns void language plpgsql security invoker set search_path = public as $$
begin
  if not public.is_workspace_owner(p_workspace) then
    raise exception 'Only the student who owns this work can do that.';
  end if;
  update public.groups g set position = o.ord::int
  from unnest(p_ids) with ordinality as o(id, ord)
  where g.id = o.id and g.workspace_id = p_workspace;
end $$;

-- Permanently delete everything in the trash for a workspace.
create or replace function public.empty_trash(p_workspace uuid)
returns void language plpgsql security invoker set search_path = public as $$
begin
  if not public.is_workspace_owner(p_workspace) then
    raise exception 'Only the student who owns this work can do that.';
  end if;
  delete from public.groups where workspace_id = p_workspace and deleted_at is not null;
  delete from public.tasks  where workspace_id = p_workspace and deleted_at is not null;
end $$;

-- Only signed-in users may call these.
revoke all on function public.rotate_invite(uuid)                                   from public, anon;
revoke all on function public.join_workspace(text)                                  from public, anon;
revoke all on function public.create_group_with_range(uuid, text, text, date, int, int) from public, anon;
revoke all on function public.add_task_range(uuid, text, int, int)                  from public, anon;
revoke all on function public.update_group(uuid, text, text, date, boolean)         from public, anon;
revoke all on function public.reorder_groups(uuid, uuid[])                          from public, anon;
revoke all on function public.empty_trash(uuid)                                     from public, anon;
revoke all on function public.is_workspace_owner(uuid)                              from public, anon;
revoke all on function public.can_view_workspace(uuid)                              from public, anon;
revoke all on function public.shares_workspace_with(uuid)                           from public, anon;

grant execute on function public.rotate_invite(uuid)                                   to authenticated;
grant execute on function public.join_workspace(text)                                  to authenticated;
grant execute on function public.create_group_with_range(uuid, text, text, date, int, int) to authenticated;
grant execute on function public.add_task_range(uuid, text, int, int)                  to authenticated;
grant execute on function public.update_group(uuid, text, text, date, boolean)         to authenticated;
grant execute on function public.reorder_groups(uuid, uuid[])                          to authenticated;
grant execute on function public.empty_trash(uuid)                                     to authenticated;
grant execute on function public.is_workspace_owner(uuid)                              to authenticated;
grant execute on function public.can_view_workspace(uuid)                              to authenticated;
grant execute on function public.shares_workspace_with(uuid)                           to authenticated;

-- ---------------------------------------------------------------------
-- Realtime: broadcast changes (RLS still decides who receives them)
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['groups', 'tasks', 'workspace_members'] loop
      begin
        execute format('alter publication supabase_realtime add table public.%I', t);
      exception when duplicate_object then null;
      end;
    end loop;
  end if;
end $$;
