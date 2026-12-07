-- Track invited accounts provisioned with a temporary password so they must choose
-- their own password immediately upon first sign-in.
alter table public.users
  add column if not exists must_change_password boolean not null default false;
