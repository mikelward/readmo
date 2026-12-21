-- Make the poller's service-role-only RPCs uncallable by clients.
--
-- Each of these SECURITY DEFINER functions was locked down with
-- `revoke execute … from public` + `grant execute … to service_role`. On
-- Supabase that is NOT enough: the `public` schema's default privileges grant
-- EXECUTE on every new function DIRECTLY to `anon` and `authenticated`, so the
-- PUBLIC revoke leaves those grants in place and PostgREST serves the function
-- at `/rest/v1/rpc/<name>` to anyone holding the public anon key. (0022 and
-- 0067 already revoke from `anon, authenticated` for exactly this reason; these
-- five predate or missed that pattern.) Because they run as the definer, RLS
-- does not apply inside them:
--
--   - upsert_feed_items(uuid, jsonb): writes arbitrary rows — including
--     content_html, which the reader renders as HTML — into ANY feed. A caller
--     skipping the server sanitizer could plant script in every subscriber's
--     reader (stored XSS) or overwrite existing articles.
--   - feeds_due_for_poll(integer): returns every due feed's `url` and
--     `secret_url` — the server-only, possibly tokenized fetch URLs that 0002's
--     column grants exist to hide.
--   - feeds_with_allowlisted_subscriber(uuid[]): reveals which feeds an
--     allowlisted user subscribes to.
--   - apply_title_normalizations(jsonb): overwrites items' normalized titles,
--     which drive server-side title filtering.
--   - reap_orphan_feeds(): deletes feeds/items (only orphans, but it is still a
--     write no client should be able to trigger).
--
-- The callers (poll / refresh Edge Functions) use the service-role client, so
-- revoking the client roles changes nothing for them. Idempotent; additive.
-- Regression test: scripts/migrationFunctionGrants.test.ts (replays every
-- migration's function grants) and supabase/tests/service_only_rpcs.sql (live).

revoke execute on function public.upsert_feed_items(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.feeds_due_for_poll(integer) from public, anon, authenticated;
revoke execute on function public.feeds_with_allowlisted_subscriber(uuid[]) from public, anon, authenticated;
revoke execute on function public.apply_title_normalizations(jsonb) from public, anon, authenticated;
revoke execute on function public.reap_orphan_feeds() from public, anon, authenticated;

grant execute on function public.upsert_feed_items(uuid, jsonb) to service_role;
grant execute on function public.feeds_due_for_poll(integer) to service_role;
grant execute on function public.feeds_with_allowlisted_subscriber(uuid[]) to service_role;
grant execute on function public.apply_title_normalizations(jsonb) to service_role;
grant execute on function public.reap_orphan_feeds() to service_role;
