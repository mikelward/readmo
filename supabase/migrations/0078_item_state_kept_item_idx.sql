-- Index item_state by item for the rows that keep a feed alive.
--
-- reap_orphan_feeds() (0042, 0056) runs on every poll, every 5 minutes. For
-- each feed with no subscribers it asks "does any item of this feed have
-- pinned/favorite/done state?". item_state is keyed (user_id, item_id), so
-- with no index leading on item_id Postgres answered that by scanning all of
-- item_state and hashing the feed's whole item list, once per orphan feed.
--
-- In production that made it the single biggest consumer of database time:
-- 58% of all statement time since stats were last reset, a 1.6 s mean and an
-- 8 s worst case, on a Micro instance where user reads are capped at 5 s
-- (0013). With this index the check becomes an index probe that stops at the
-- first kept item.
--
-- Partial on the same predicate the reaper uses, so it stays small and
-- skips hidden-only rows. Purely additive: no function or client change.

create index if not exists item_state_kept_item_idx
  on public.item_state (item_id)
  where pinned or favorite or done;
