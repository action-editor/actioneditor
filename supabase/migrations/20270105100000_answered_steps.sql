-- A workflow step that can take long holds its contact in HighLevel until it is told to go on, whatever the step's own
-- answer said. When that answer came at once (refused, failed, or nothing to wait for), the row says from when on
-- HighLevel is to be told (integrations/highlevel-workflows/resume.ts). Null: it was told, or there is nothing to tell.
alter table public.ghl_workflow_runs add column if not exists resume_at timestamptz;

create index if not exists ghl_workflow_runs_answered on public.ghl_workflow_runs (resume_at) where resume_at is not null;

-- A run that is sold in another way than HighLevel's and made by a machine: its job is deleted once nobody can wait for
-- it any more (integrations/highlevel-workflows/sold-translation.ts). Upkeep looks for such rows in each pass.
create index if not exists paid_runs_sold_jobs on public.paid_runs (created_at) where way <> 'highlevel' and job_id is not null;
