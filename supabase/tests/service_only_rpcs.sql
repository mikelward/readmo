-- Regression test for 0081_service_only_rpcs_revoke_clients.sql.
--
-- Proves the poller's SECURITY DEFINER RPCs are executable by service_role
-- only — not by anon or authenticated, which Supabase's default privileges
-- grant EXECUTE on every new public-schema function. Plain SQL (no pgTAP):
-- PASS notices on success, an EXCEPTION on failure.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/service_only_rpcs.sql

do $$
declare
  fn   text;
  role text;
begin
  foreach fn in array array[
    'public.upsert_feed_items(uuid, jsonb)',
    'public.feeds_due_for_poll(integer)',
    'public.feeds_with_allowlisted_subscriber(uuid[])',
    'public.apply_title_normalizations(jsonb)',
    'public.reap_orphan_feeds()'
  ] loop
    foreach role in array array['anon', 'authenticated'] loop
      if has_function_privilege(role, fn, 'execute') then
        raise exception 'FAIL: % can execute %', role, fn;
      end if;
    end loop;
    if not has_function_privilege('service_role', fn, 'execute') then
      raise exception 'FAIL: service_role cannot execute %', fn;
    end if;
    raise notice 'PASS: % is service_role-only', fn;
  end loop;
end;
$$;
