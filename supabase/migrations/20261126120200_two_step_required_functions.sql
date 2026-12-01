create or replace function public.current_workspace_ids()
returns setof bigint
language sql
stable
security definer
set search_path to 'public'
as $$
    select workspace_id from public.workspace_members
    where user_id = auth.uid()
      and (coalesce((select auth.jwt()) -> 'app_metadata' ->> 'two_step', 'false') <> 'true' or (select auth.jwt()) ->> 'aal' = 'aal2')
$$;

create or replace function public.current_admin_workspace_ids()
returns setof bigint
language sql
stable
security definer
set search_path to 'public'
as $$
    select workspace_id from public.workspace_members
    where user_id = auth.uid() and role = 'admin'
      and (coalesce((select auth.jwt()) -> 'app_metadata' ->> 'two_step', 'false') <> 'true' or (select auth.jwt()) ->> 'aal' = 'aal2')
$$;

create or replace function public.visible_space_ids()
returns setof uuid
language sql
stable
security definer
set search_path to 'public'
as $$
    select s.id
    from public.spaces s
    join public.workspace_members wm on wm.workspace_id = s.workspace_id and wm.user_id = auth.uid()
    where (wm.role = 'admin'
       or exists (select 1 from public.space_members m where m.space_id = s.id and m.user_id = auth.uid())
       or (wm.box_scope = 'all' and s.visibility = 'workspace'))
      and (coalesce((select auth.jwt()) -> 'app_metadata' ->> 'two_step', 'false') <> 'true' or (select auth.jwt()) ->> 'aal' = 'aal2')
$$;

create or replace function public.manageable_space_ids()
returns setof uuid
language sql
stable
security definer
set search_path to 'public'
as $$
    select s.id from public.spaces s
    where s.workspace_id in (select public.current_admin_workspace_ids())
    union
    select m.space_id from public.space_members m
    where m.user_id = auth.uid() and m.access = 'manage'
      and (coalesce((select auth.jwt()) -> 'app_metadata' ->> 'two_step', 'false') <> 'true' or (select auth.jwt()) ->> 'aal' = 'aal2')
$$;
