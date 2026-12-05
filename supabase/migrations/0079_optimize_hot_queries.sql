-- Optimize the two heaviest user-facing RPCs (`feed_items` and
-- `apply_newshacker_state`) so interactive reads stay well under the 5 s
-- `authenticated` statement_timeout on Micro compute.
--
-- Production `pg_stat_statements` + `EXPLAIN ANALYZE` showed:
--   1. `feed_items` averaged 1.68 s (max 4.98 s, hitting the 5 s timeout under
--      load). It joined the full wide `public.items` row (~1.7–2 KB/row,
--      including `content_html`) for every candidate (~871 rows) BEFORE
--      filtering out Done/Hidden (~668 rows dropped), then materialized the
--      wide CTE and scanned it twice — exceeding Micro's 2 MB `work_mem` and
--      spilling ~1.8 MB to temp disk on every call. Deferring the
--      `public.items` row join until AFTER filtering, windowing, and `LIMIT`
--      (carrying only `(id, feed_id, sort_at)` from `cand`) eliminates the
--      temp-disk spill completely and cuts `items_pkey` lookups by ~75% on
--      grouped reads (and more on flat reads).
--   2. `apply_newshacker_state` averaged 1.49 s (max 4.99 s, 3,090 calls).
--      Unpivoting `(comments_url, guid, url)` across every historical HN item
--      prevented Postgres from using the existing `(feed_id, guid)` and
--      `(feed_id, url)` indexes, and `comments_url` had no index. Adding a
--      partial index on `(feed_id, comments_url)` and replacing the unpivot
--      with a 3-way index-backed UNION probes only the entries in the pull
--      instead of scanning all historical HN items.
--
-- Purely additive / backwards-compatible (same signatures, return shapes,
-- semantics, and grants — guardrail 11).

-- ---------------------------------------------------------------------------
-- 1. Partial index for HN discussion-link lookups in apply_newshacker_state.
-- ---------------------------------------------------------------------------
create index if not exists items_feed_comments_url_idx
  on public.items (feed_id, comments_url)
  where comments_url is not null;

-- ---------------------------------------------------------------------------
-- 2. feed_items: defer full public.items row fetch until after filter + LIMIT.
-- ---------------------------------------------------------------------------
create or replace function public.feed_items(
  p_scope          text,
  p_folder         text    default null,
  p_feed_id        uuid    default null,
  p_limit          int     default 30,
  p_offset         int     default 0,
  p_sort           text    default 'newest',
  p_group_by_feed  boolean default false,
  p_per_feed_limit int     default null
)
returns table (item public.items)
language sql
security definer
set search_path = ''
as $$
  with filt as (
    -- Read once for the whole call rather than per row. `has_any` is what keeps
    -- this free for the overwhelming majority of readers, who filter nothing:
    -- the predicates below are written as CASE, which Postgres guarantees will
    -- short-circuit, so title_is_filtered is never called for them and the plan
    -- is the pre-filtering plan.
    select f as list, cardinality(f) > 0 as has_any
    from public.current_title_filters() as f
  ),
  scoped as (
    -- The caller's in-scope subscriptions (feed id + section ordinal). Driving
    -- from subscriptions — not items — is what keeps every lookup below bounded.
    -- The 'feed' scope intentionally includes a muted feed's own page.
    select s.feed_id, s.sort as feed_sort
    from public.subscriptions s
    where s.user_id = auth.uid()
      and case p_scope
            when 'home'   then not s.muted
            when 'folder' then not s.muted and s.folder is not distinct from p_folder
            when 'feed'   then s.feed_id = p_feed_id
            else false
          end
  ),
  cand as (
    -- Carry narrow (id, feed_id, sort_at) out of the candidate branches — all
    -- three already touch public.items — so filtering, ranking, and LIMIT run
    -- without materializing wide composite item rows (content_html, etc.).
    --
    -- (a) Freshness window: items newer than 3 days (index range scan).
    select i.id, i.feed_id, i.sort_at
    from scoped sc
    cross join filt
    join public.items i on i.feed_id = sc.feed_id
    where i.sort_at > now() - interval '3 days'
      and case when filt.has_any
                then not public.title_is_filtered(i.title_normalized, filt.list)
                else true end
    union
    -- (b) Per-feed floor: the feed's newest 10 items BY DATE, irrespective of
    -- read/done state. A filtered item does NOT consume a floor slot (0072).
    select t.id, sc.feed_id, t.sort_at
    from scoped sc
    cross join filt
    cross join lateral (
      select w.id, w.sort_at
      from (
        select i2.id, i2.title_normalized, i2.sort_at
        from public.items i2
        where i2.feed_id = sc.feed_id
        order by i2.sort_at desc, i2.id desc
        limit case when filt.has_any then 200 else 10 end
      ) w
      where case when filt.has_any
                 then not public.title_is_filtered(w.title_normalized, filt.list)
                 else true end
      order by w.sort_at desc, w.id desc
      limit 10
    ) t
    union
    -- (c) Pinned items, any age — exempt from window/floor/filtering.
    select st.item_id as id, i.feed_id, i.sort_at
    from public.item_state st
    join public.items i on i.id = st.item_id
    join scoped sc on sc.feed_id = i.feed_id
    where st.user_id = auth.uid() and st.pinned
  ),
  combined as (
    -- Single pass over the narrow candidate set with the caller's item_state:
    -- pin_rank 0 = Pinned (oldest-pin first), 1 = body (Done/Hidden within
    -- their 30-day retention TTL excluded). Eliminates the materialized double
    -- CTE scan and temp-disk spill of 0076.
    select
      c.id,
      c.feed_id,
      case when st.pinned is true then 0 else 1 end as pin_rank,
      case when st.pinned is true then st.pinned_at else c.sort_at end as ord_at,
      case when p_group_by_feed then sc.feed_sort end as group_ord
    from cand c
    join scoped sc on sc.feed_id = c.feed_id
    left join public.item_state st
      on st.item_id = c.id and st.user_id = auth.uid()
    where st.pinned is true
       or (not (coalesce(st.done, false) and st.done_at > now() - interval '30 days')
           and not (coalesce(st.hidden, false) and st.hidden_at > now() - interval '30 days'))
  ),
  ranked as (
    -- Per-section BODY rank, partitioned by (feed_id, pin_rank) so pinned rows
    -- never consume the section body window (0052).
    select id, feed_id, pin_rank, ord_at, group_ord,
           row_number() over (
             partition by feed_id, pin_rank
             order by
               case when pin_rank = 0 then ord_at end asc  nulls last,
               case when pin_rank = 1 and p_sort = 'oldest' then ord_at end asc  nulls last,
               case when pin_rank = 1 and p_sort <> 'oldest' then ord_at end desc nulls last,
               id desc
           ) as feed_rn
    from combined
  ),
  page as (
    -- Apply per-feed window, ordering, and the server-side page-size ceiling
    -- (50 flat / 1000 grouped — 0076, pinned by feedItemsCap.test.ts) on the
    -- narrow keys BEFORE fetching full item rows.
    select id, feed_id, pin_rank, ord_at, group_ord
    from ranked
    where p_per_feed_limit is null
       or not coalesce(p_group_by_feed, false)
       or pin_rank = 0
       or feed_rn <= p_per_feed_limit
    order by
      group_ord asc nulls last,
      case when p_group_by_feed then feed_id end asc nulls last,
      pin_rank asc,
      case when pin_rank = 0 then ord_at end asc  nulls last,
      case when pin_rank = 1 and p_sort = 'oldest' then ord_at end asc  nulls last,
      case when pin_rank = 1 and p_sort <> 'oldest' then ord_at end desc nulls last,
      id desc
    limit  least(
             greatest(coalesce(p_limit, 30), 0),
             case when coalesce(p_group_by_feed, false) then 1000 else 50 end
           )
    offset greatest(coalesce(p_offset, 0), 0)
  )
  -- Fetch full public.items rows only for the final page, and strip gated
  -- fields (full_content_html / full_content_via_fallback / ai_summary_generated_at
  -- always nulled; ai_summary included only for allowlisted callers, evaluated
  -- once via scalar initplan).
  select
    jsonb_populate_record(
      i,
      jsonb_build_object(
        'full_content_html', null::text,
        'full_content_via_fallback', null::boolean,
        'ai_summary', case when (select public.email_is_allowlisted()) then i.ai_summary else null::text end,
        'ai_summary_generated_at', null::timestamptz
      )
    )
  from page p
  join public.items i on i.id = p.id
  order by
    p.group_ord asc nulls last,
    case when p_group_by_feed then p.feed_id end asc nulls last,
    p.pin_rank asc,
    case when p.pin_rank = 0 then p.ord_at end asc  nulls last,
    case when p.pin_rank = 1 and p_sort = 'oldest' then p.ord_at end asc  nulls last,
    case when p.pin_rank = 1 and p_sort <> 'oldest' then p.ord_at end desc nulls last,
    p.id desc;
$$;

comment on function public.feed_items(text, text, uuid, int, int, text, boolean, int) is
  'Server-side subscription-scoped feed: one combined, paged sequence (Pinned '
  'oldest-first, then body by sort_at with Done/Hidden excluded). The body '
  'serves items younger than 3 days OR among their feed''s newest 10 by date '
  '(freshness window ∪ per-feed floor); Pinned items are exempt and stay '
  'regardless of age. Title filters (0073) apply to the window and floor; '
  'pinned items are exempt. Filtering, ranking, and LIMIT (clamped to 50 flat '
  '/ 1000 grouped, 0076) run on narrow keys before hydrating full public.items '
  'rows (0079), avoiding wide-tuple temp spills. full_content_html / '
  'full_content_via_fallback are always nulled; ai_summary rides the row for '
  'allowlisted callers (0058) and ai_summary_generated_at stays nulled.';

revoke execute on function public.feed_items(text, text, uuid, int, int, text, boolean, int) from public;
grant  execute on function public.feed_items(text, text, uuid, int, int, text, boolean, int) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. apply_newshacker_state: 3-way index-backed UNION instead of full HN scan.
-- ---------------------------------------------------------------------------
create or replace function public.apply_newshacker_state(
  p_dones jsonb default '[]'::jsonb,
  p_pins  jsonb default '[]'::jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_applied integer := 0;
  r record;
  -- Mirrors isHackerNewsFeed (src/lib/newshacker.ts); see 0062 for the rationale.
  v_hn_re constant text :=
    '^https?://(www\.)?(news\.ycombinator\.com|hnrss\.org)([/:?#]|$)';
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  for r in
    with entries as materialized (
      select raw.kind,
             'https://news.ycombinator.com/item?id=' ||
               ((raw.e ->> 'id')::bigint)::text                      as url,
             to_timestamp((raw.e ->> 'at')::double precision / 1000.0) as at,
             coalesce(raw.e ->> 'deleted', '') = 'true'              as deleted
      from (
        select 'done'::text as kind, value as e
        from jsonb_array_elements(
          case when jsonb_typeof(p_dones) = 'array' then p_dones else '[]'::jsonb end)
        union all
        select 'pin', value
        from jsonb_array_elements(
          case when jsonb_typeof(p_pins) = 'array' then p_pins else '[]'::jsonb end)
      ) raw
      where jsonb_typeof(raw.e) = 'object'
        and case when jsonb_typeof(raw.e -> 'id') = 'number'
              then (raw.e ->> 'id')::numeric between 1 and 9007199254740991
                   and (raw.e ->> 'id')::numeric = floor((raw.e ->> 'id')::numeric)
              else false end
        and case when jsonb_typeof(raw.e -> 'at') = 'number'
              then case when (raw.e ->> 'at')::numeric between 0 and 100000000000000
                     then to_timestamp((raw.e ->> 'at')::double precision / 1000.0)
                          <= now() + interval '10 minutes'
                     else false end
              else false end
    ),
    hn_feeds as materialized (
      select s.feed_id
      from public.subscriptions s
      join public.feeds f on f.id = s.feed_id
      where s.user_id = v_uid
        and (f.url ~* v_hn_re or f.site_url ~* v_hn_re)
    ),
    -- Index-backed 3-way match instead of unpivoting every historical HN item
    -- (0065). Each branch probes a (feed_id, <col>) index:
    --   comments_url -> items_feed_comments_url_idx (0079)
    --   guid         -> items_feed_id_guid_key (0001)
    --   url          -> items_feed_url_unique_idx (0013)
    -- UNION deduplicates (kind, at, deleted, item_id) identically to 0065.
    matched as materialized (
      select e.kind, e.at, e.deleted, i.id as item_id
      from entries e
      cross join hn_feeds hf
      join public.items i
        on i.feed_id = hf.feed_id and i.comments_url = e.url
      union
      select e.kind, e.at, e.deleted, i.id as item_id
      from entries e
      cross join hn_feeds hf
      join public.items i
        on i.feed_id = hf.feed_id and i.guid = e.url
      union
      select e.kind, e.at, e.deleted, i.id as item_id
      from entries e
      cross join hn_feeds hf
      join public.items i
        on i.feed_id = hf.feed_id and i.url = e.url
    )
    select m.kind, m.at, m.deleted, m.item_id
    from matched m
    left join public.item_state st
      on st.user_id = v_uid and st.item_id = m.item_id
    where case when m.deleted then
            case when m.kind = 'done'
              then st.done_at is null or m.at > st.done_at
                   or (m.at = st.done_at and coalesce(st.done, false))
              else st.pinned_at is null or m.at > st.pinned_at
                   or (m.at = st.pinned_at and coalesce(st.pinned, false))
            end
          else
            (st.done_at is null or m.at > st.done_at
             or (m.at = st.done_at
                 and coalesce(st.done, false) is distinct from (m.kind = 'done')))
            or (st.pinned_at is null or m.at > st.pinned_at
                or (m.at = st.pinned_at
                    and coalesce(st.pinned, false) is distinct from (m.kind = 'pin')))
            or (st.hidden_at is null or m.at > st.hidden_at
                or (m.at = st.hidden_at and coalesce(st.hidden, false)))
          end
      and not (m.kind = 'done' and not m.deleted and exists (
            select 1 from matched p
            where p.item_id = m.item_id
              and p.kind = 'pin' and not p.deleted and p.at = m.at))
    order by m.at
  loop
    if r.kind = 'done' then
      if r.deleted then
        perform public.set_item_state(
          p_item_id => r.item_id,
          p_done    => false, p_done_at => r.at);
      else
        perform public.set_item_state(
          p_item_id  => r.item_id,
          p_done     => true,  p_done_at   => r.at,
          p_pinned   => false, p_pinned_at => r.at,
          p_hidden   => false, p_hidden_at => r.at);
      end if;
    else  -- 'pin'
      if r.deleted then
        perform public.set_item_state(
          p_item_id   => r.item_id,
          p_pinned    => false, p_pinned_at => r.at);
      else
        perform public.set_item_state(
          p_item_id  => r.item_id,
          p_pinned   => true,  p_pinned_at => r.at,
          p_done     => false, p_done_at   => r.at,
          p_hidden   => false, p_hidden_at => r.at);
      end if;
    end if;
    v_applied := v_applied + 1;
  end loop;

  return v_applied;
end;
$$;

comment on function public.apply_newshacker_state(jsonb, jsonb) is
  'Reverse newshacker sync: apply batches of newshacker Done AND Pinned entries '
  '({id,at,deleted?}, id = numeric HN item id) onto the caller''s item_state. '
  'Uses index-backed probes across comments_url/guid/url (0079) and writes '
  'ONLY entries carrying new information, delegating each write to '
  'set_item_state. Returns the number of such writes (0 when already in sync).';

revoke execute on function public.apply_newshacker_state(jsonb, jsonb) from public;
grant  execute on function public.apply_newshacker_state(jsonb, jsonb) to authenticated;
