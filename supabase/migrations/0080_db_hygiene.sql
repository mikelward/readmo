-- Database hygiene: drop duplicate/unused indexes, fix RLS auth.uid() initplan
-- re-evaluation, and prune unbounded cron.job_run_details history.
--
-- Driven by production `pg_stat_user_indexes`, `pg_stat_user_tables`, and
-- Supabase Performance Advisor on Micro compute (224 MB shared_buffers):
--
--   1. Duplicate / unused indexes (~12 MB reclaimed from buffer cache + less
--      write amplification on every upsert/state write):
--      - `item_state_user_item_idx (user_id, item_id)` — exact duplicate of
--        `item_state_pkey (user_id, item_id)` (4.3 MB).
--      - `subscriptions_user_idx (user_id)` — redundant leading-column prefix
--        of `subscriptions_pkey (user_id, feed_id)` (0 scans).
--      - `item_state_done_idx` (672 kB, 0 scans) and `item_state_hidden_idx`
--        (0 scans) — unused partial indexes; live reads use `item_state_pkey`
--        and `item_state_user_updated_idx`.
--      - `items_feed_published_idx` (7.0 MB) — superseded by
--        `items_feed_sort_idx` in migration 0005.
--
--   2. RLS `auth_rls_initplan` (Supabase Performance Advisor warning across
--      every user-facing table): replace bare `auth.uid()` with
--      `(select auth.uid())` so Postgres evaluates it once per statement as an
--      InitPlan rather than re-evaluating `current_setting('request.jwt.claims')`
--      per row. Identical visibility semantics; zero change to grants or
--      fail-closed posture.
--
--   3. `cron.job_run_details` retention: the 5-minute poller cron writes one
--      row per run and pg_cron never prunes the table on its own (26 MB /
--      15k+ rows in production). Delete rows older than 7 days now and, when
--      `pg_cron` is installed, schedule a daily 03:17 UTC prune job so it
--      stays bounded. Guarded on `pg_cron` + table existence so local/CI
--      Postgres without pg_cron still applies cleanly.
--
-- Purely additive/hygienic and backwards compatible in both directions.

-- ---------------------------------------------------------------------------
-- 1. Drop duplicate and unused indexes.
-- ---------------------------------------------------------------------------
drop index if exists public.item_state_user_item_idx;
drop index if exists public.subscriptions_user_idx;
drop index if exists public.item_state_done_idx;
drop index if exists public.item_state_hidden_idx;
drop index if exists public.items_feed_published_idx;

-- ---------------------------------------------------------------------------
-- 2. Wrap auth.uid() in (select auth.uid()) in RLS policies (InitPlan).
--    Uses `alter policy` so policies stay continuously in place without any
--    drop/recreate gap.
-- ---------------------------------------------------------------------------
alter policy subscriptions_select on public.subscriptions
  using (user_id = (select auth.uid()));
alter policy subscriptions_insert on public.subscriptions
  with check (user_id = (select auth.uid()));
alter policy subscriptions_update on public.subscriptions
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
alter policy subscriptions_delete on public.subscriptions
  using (user_id = (select auth.uid()));

alter policy item_state_select on public.item_state
  using (user_id = (select auth.uid()));
alter policy item_state_insert on public.item_state
  with check (user_id = (select auth.uid()));
alter policy item_state_update on public.item_state
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
alter policy item_state_delete on public.item_state
  using (user_id = (select auth.uid()));

alter policy folders_select on public.folders
  using (user_id = (select auth.uid()));
alter policy folders_insert on public.folders
  with check (user_id = (select auth.uid()));
alter policy folders_update on public.folders
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
alter policy folders_delete on public.folders
  using (user_id = (select auth.uid()));

alter policy feeds_select on public.feeds
  using (
    exists (
      select 1 from public.subscriptions s
      where s.feed_id = feeds.id
        and s.user_id = (select auth.uid())
    )
    or exists (
      select 1
      from public.item_state st
      join public.items i on i.id = st.item_id
      where i.feed_id = feeds.id
        and st.user_id = (select auth.uid())
        and (st.pinned or st.favorite or st.done)
    )
  );

alter policy items_select on public.items
  using (
    exists (
      select 1 from public.subscriptions s
      where s.feed_id = items.feed_id
        and s.user_id = (select auth.uid())
    )
    or exists (
      select 1 from public.item_state st
      where st.item_id = items.id
        and st.user_id = (select auth.uid())
        and (st.pinned or st.favorite or st.done)
    )
  );

alter policy user_settings_select on public.user_settings
  using (user_id = (select auth.uid()));
alter policy user_settings_insert on public.user_settings
  with check (user_id = (select auth.uid()));
alter policy user_settings_update on public.user_settings
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

alter policy entitlements_select_own on public.entitlements
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- 3. Prune cron.job_run_details (> 7 days) and schedule daily cleanup.
-- ---------------------------------------------------------------------------
do $$
declare
  existing_job_id bigint;
begin
  if to_regclass('cron.job_run_details') is not null then
    delete from cron.job_run_details
    where start_time < now() - interval '7 days';
  end if;

  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and to_regclass('cron.job') is not null then
    select jobid into existing_job_id
    from cron.job
    where jobname = 'prune-cron-job-run-details'
    limit 1;

    if existing_job_id is not null then
      perform cron.unschedule(existing_job_id);
    end if;

    perform cron.schedule(
      'prune-cron-job-run-details',
      '17 3 * * *',
      $job$delete from cron.job_run_details where start_time < now() - interval '7 days'$job$
    );
  end if;
end;
$$;
