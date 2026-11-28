// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pins deploy-supabase.yml's security and reliability invariants:
// environment-scoped secrets (so npm-update's `secrets: inherit` cannot see
// them), non-canceling concurrency, SHA-pinned third-party action, full
// checkout history for `make set-build`, and delegating to `make deploy`.

const workflow = readFileSync(
  fileURLToPath(new URL('./workflows/deploy-supabase.yml', import.meta.url)),
  'utf8',
);

describe('deploy-supabase.yml', () => {
  it('triggers only on main pushes touching supabase/** or Makefile, plus workflow_dispatch', () => {
    expect(workflow).toMatch(/branches:\s*\[main\]/);
    expect(workflow).toContain("'supabase/**'");
    expect(workflow).toContain("'Makefile'");
    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).not.toMatch(/\bpull_request(_target)?:/);
  });

  it('scopes secrets to the supabase-deploy environment with read-only GITHUB_TOKEN', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(workflow).toMatch(/^\s+environment: supabase-deploy$/m);
  });

  it('serializes deploys without canceling an in-flight migration', () => {
    expect(workflow).toMatch(
      /^concurrency:\n {2}group: deploy-supabase\n {2}cancel-in-progress: false\n/m,
    );
  });

  it('pins supabase/setup-cli to a full 40-char commit SHA and checks out full history', () => {
    expect(workflow).toMatch(/uses: supabase\/setup-cli@[0-9a-f]{40}\b/);
    expect(workflow).toContain('fetch-depth: 0');
    expect(workflow).toContain('persist-credentials: false');
  });

  it('delegates to make deploy and does not interpolate expressions in run blocks', () => {
    expect(workflow).toContain('make deploy');
    const runBlocks = [...workflow.matchAll(/run:\s*\|\n((?:[ \t]+.*\n?)*)/g)].map(
      (m) => m[1],
    );
    expect(runBlocks.length).toBeGreaterThan(0);
    for (const block of runBlocks) {
      expect(block).not.toContain('${{');
    }
  });
});
