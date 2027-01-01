# Sourced by run.sh: the holds of paid runs made at the same moment.
STEP="'co1', 'loc1', null, 'render_template', true, false, 100000, 1, 'meter'"
fresh() {
	q -c "delete from public.paid_runs; delete from public.ghl_workflow_paid; insert into public.ghl_workflow_paid (company_id, allowed, cap_micros) values ('co1', true, 2500000)"
}

fresh
together 40 "select * from public.hold_workflow_charge(gen_random_uuid(), $STEP, null, 50000000, 100, 20)"
left "40 steps, and room for 25 in the month" "select count(*) from public.paid_runs" 25

fresh
together 30 "select * from public.hold_workflow_charge(gen_random_uuid(), $STEP, 'the same call', 50000000, 100, 20)"
left "one call sent 30 times" "select count(*) from public.paid_runs" 1
together 30 "select public.begin_paid_ai_call(id, 10, 300, 400000, 80000, 8) from public.paid_runs"
left "30 questions of one run, 8 allowed open" "select ai_calls || ' ' || ai_input || ' ' || ai_open from public.paid_runs" "8 80 8"

fresh
together 30 "select public.charge_workflow_run(gen_random_uuid(), 'co1', 'loc1', 'one run', null, 10000, 'meter2')"
left "30 steps of one workflow run" "select count(*) from public.paid_runs" 1
together 30 "select public.charge_workflow_run(gen_random_uuid(), 'co1', 'loc1', gen_random_uuid()::text, null, 10000, 'meter2') from public.hold_workflow_charge(gen_random_uuid(), $STEP, null, 50000000, 100, 20)"
left "30 workflow runs, each with a paid step, and room for 25 of those in the month" "select count(*) filter (where action = 'workflow_run') || ' ' || count(*) filter (where machine) from public.paid_runs" "31 25"

fresh
together 30 "select public.hold_paid_run(gen_random_uuid(), 'x402', 'wallet', 'translate', false, true, 20000, 1, 'one payment', 5, 5, 20)"
left "one payment sent 30 times" "select count(*) from public.paid_runs" 1
together 30 "select public.hold_paid_run(gen_random_uuid(), 'x402', 'other', 'translate', false, true, 20000, 1, gen_random_uuid()::text, 5, 5, 20)"
left "30 payments of one wallet, 5 allowed open" "select count(*) from public.paid_runs where payer = 'other'" 5

SOLD="'translate', false, true, 20000, 1, gen_random_uuid()::text, 5, 5, 20"
fresh
together 40 "select public.hold_paid_run(gen_random_uuid(), 'x402', gen_random_uuid()::text, $SOLD)"
left "40 wallets, 20 runs may be lost by all of them together" "select count(*) from public.paid_runs" 20

fresh
q -c "insert into public.paid_runs (id, way, payer, action, machine, ai, call_key, unit_micros, ai_open, created_at) select gen_random_uuid(), 'x402', 'gone' || n, 'translate', false, true, n, 1, 1, now() - interval '31 minutes' from generate_series(1, 300) n"
together 40 "select public.hold_paid_run(gen_random_uuid(), 'x402', 'other', $SOLD), (select count(*) from public.paid_way_state('x402', 20)), (select count(*) from public.paid_run_of('x402', '7'))"
left "300 runs that did not finish, looked at by 40" "select count(*) || ' ' || count(*) filter (where status = 'released' and ran) from public.paid_runs" "300 300"
