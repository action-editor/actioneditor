-- What a person wants from the app (lib/onboarding/goals.ts), asked in the window before the
-- first tour and changed in Settings, and when they answered or skipped that window.
-- goals has no check: the list in lib/onboarding/goals.ts is the list.

alter table public.users
  add column if not exists goals text[] not null default '{}',
  add column if not exists onboarded_at timestamptz;

-- Everyone with an account before this is not asked; Settings has the question for them.
update public.users set onboarded_at = now() where onboarded_at is null;

comment on column public.users.goals is 'What the person wants from the app: ids from lib/onboarding/goals.ts.';
comment on column public.users.onboarded_at is 'When the person answered or skipped the first-visit questions; null = not asked yet.';
