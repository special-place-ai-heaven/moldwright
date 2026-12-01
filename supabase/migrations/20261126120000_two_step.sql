alter table public.users add column two_step jsonb;

create view public.auth_sessions as
    select id, user_id, created_at, updated_at, refreshed_at, user_agent, aal, not_after
    from auth.sessions;

revoke all on table public.auth_sessions from anon, authenticated;
grant select, delete on table public.auth_sessions to service_role;

revoke select on table public.users from authenticated;
grant select (id, created_at, workspace_id, verified, onboarding_answers, onboarding_completed_at, email_notification_prefs, account_role, expert_profile_id, signed_up_at, changelog_seen_at, deleted_at, locale) on table public.users to authenticated;
