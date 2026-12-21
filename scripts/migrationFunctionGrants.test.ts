// @vitest-environment node
//
// Supabase's `public` schema ships default privileges that grant EXECUTE on
// every NEW function directly to `anon` and `authenticated` (not just via
// PUBLIC). So `revoke execute … from public` alone does NOT make a function
// server-only: PostgREST still lets any holder of the public anon key call it
// at `/rest/v1/rpc/<name>`. A SECURITY DEFINER function meant only for the
// service role (the poller's item upsert, the poll-batch read that returns the
// server-only fetch URLs, …) must also be revoked from `anon, authenticated`.
//
// This replays every migration's CREATE / DROP / GRANT / REVOKE on functions in
// order, modelling those default privileges, and asserts that each function
// granted only to `service_role` ends up callable by neither client role. The
// migrations are what actually run, so a later re-creation after a DROP (which
// resets privileges back to the defaults) without a fresh revoke fails here.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const MIGRATIONS_DIR = join(import.meta.dirname, '../supabase/migrations');
const CLIENT_ROLES = ['anon', 'authenticated'] as const;

interface FnPrivileges {
  /** Roles currently holding EXECUTE (directly; PUBLIC tracked as `public`). */
  execute: Set<string>;
  /** Roles a migration ever explicitly GRANTed EXECUTE to. */
  grantedTo: Set<string>;
}

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '');
}

function roleList(raw: string): string[] {
  return raw.split(',').map((r) => r.trim().toLowerCase()).filter(Boolean);
}

/** Replay function privileges across all migrations, in file order. */
function replayFunctionPrivileges(
  files: Array<{ name: string; sql: string }>,
): Map<string, FnPrivileges> {
  const fns = new Map<string, FnPrivileges>();
  const fresh = (): FnPrivileges => ({
    // Supabase default privileges on a newly created public-schema function.
    execute: new Set(['public', 'anon', 'authenticated', 'service_role']),
    grantedTo: new Set(),
  });
  const statement =
    /\b(create\s+(?:or\s+replace\s+)?function|drop\s+function(?:\s+if\s+exists)?)\s+([\w.]+)|\b(grant|revoke)\s+(\w+)\s+on\s+function\s+([\w.]+)\s*\([^)]*\)\s+(?:to|from)\s+([^;]+);/gi;
  for (const { sql } of files) {
    for (const m of stripComments(sql).matchAll(statement)) {
      if (m[1]) {
        const name = m[2].toLowerCase();
        if (/^drop/i.test(m[1])) {
          fns.delete(name);
        } else if (!fns.has(name)) {
          // CREATE OR REPLACE on an existing function keeps its privileges.
          fns.set(name, fresh());
        }
        continue;
      }
      const verb = m[3].toLowerCase();
      const priv = m[4].toLowerCase();
      if (priv !== 'execute' && priv !== 'all') continue;
      const name = m[5].toLowerCase();
      const fn = fns.get(name) ?? fresh();
      fns.set(name, fn);
      for (const role of roleList(m[6])) {
        if (verb === 'grant') {
          fn.execute.add(role);
          fn.grantedTo.add(role);
        } else {
          fn.execute.delete(role);
        }
      }
    }
  }
  return fns;
}

function loadMigrations(): Array<{ name: string; sql: string }> {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS_DIR, name), 'utf8') }));
}

describe('replayFunctionPrivileges', () => {
  it('treats revoke-from-public alone as leaving the client roles their default grant', () => {
    const fns = replayFunctionPrivileges([
      {
        name: '0001_a.sql',
        sql: `create or replace function public.f() returns void language sql as $$ $$;
              revoke execute on function public.f() from public;
              grant execute on function public.f() to service_role;`,
      },
    ]);
    expect([...fns.get('public.f')!.execute].sort()).toEqual([
      'anon',
      'authenticated',
      'service_role',
    ]);
  });

  it('resets privileges to the defaults when a function is dropped and recreated', () => {
    const fns = replayFunctionPrivileges([
      {
        name: '0001_a.sql',
        sql: `create function public.f() returns void language sql as $$ $$;
              revoke execute on function public.f() from public, anon, authenticated;`,
      },
      {
        name: '0002_b.sql',
        sql: `drop function if exists public.f();
              create function public.f() returns int language sql as $$ select 1 $$;`,
      },
    ]);
    expect(fns.get('public.f')!.execute.has('anon')).toBe(true);
  });
});

describe('service-role-only functions', () => {
  const fns = replayFunctionPrivileges(loadMigrations());
  const serviceOnly = [...fns.entries()].filter(
    ([, p]) =>
      p.grantedTo.has('service_role') &&
      !CLIENT_ROLES.some((r) => p.grantedTo.has(r)),
  );

  it('finds the poller RPCs among them', () => {
    expect(serviceOnly.map(([name]) => name)).toEqual(
      expect.arrayContaining([
        'public.upsert_feed_items',
        'public.feeds_due_for_poll',
        'public.reap_orphan_feeds',
      ]),
    );
  });

  it.each(serviceOnly.map(([name, p]) => [name, p] as const))(
    '%s is not executable by anon or authenticated',
    (_name, p) => {
      for (const role of CLIENT_ROLES) expect(p.execute.has(role)).toBe(false);
    },
  );
});
