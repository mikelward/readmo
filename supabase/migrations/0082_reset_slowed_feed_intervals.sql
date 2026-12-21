-- Poll feeds slowed by a past rate limit every 30 minutes again.
--
-- The poller used to save a 429's one-off delay as the feed's regular interval,
-- so one rate limit slowed that feed for good. It no longer does, but the rows
-- it already slowed keep their long interval until something resets it. Nothing
-- else sets an interval above the 1800 s default, so any longer one is a
-- leftover.
--
-- `next_fetch_at` stays as it is, so a feed that is backing off now still
-- waits its turn. Idempotent; one small UPDATE, no schema change.
do $$
declare
  reset_count integer;
begin
  update public.feeds
     set fetch_interval_s = 1800
   where fetch_interval_s > 1800;
  get diagnostics reset_count = row_count;
  raise notice 'reset the polling interval of % slowed feeds', reset_count;
end
$$;
