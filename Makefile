IMPORT_MAP := supabase/functions/import_map.json

.PHONY: deploy deploy-discover deploy-refresh deploy-poll deploy-img deploy-fulltext deploy-summary deploy-newshacker-sync deploy-notify-signup deploy-db-perf deploy-gateway migrate set-build check-link

GATEWAY_DIR := infra/cf-gateway

# Fail fast unless we're sitting in the linked project. Without a local
# supabase config (config.toml from CLI v2, config.jsonc from v3's `init`) the
# CLI silently walks up the tree and resolves a stray project (e.g. one
# accidentally linked from $HOME), then deploys/migrates against the wrong
# workdir — see SETUP.md §2.
SUPABASE_CONFIGS := supabase/config.toml supabase/config.jsonc supabase/config.json

check-link:
	@test -n "$(wildcard $(SUPABASE_CONFIGS))" || { \
	  echo "ERROR: no supabase/config.{toml,jsonc,json} in $(CURDIR)."; \
	  echo "Run 'supabase init' and 'supabase link <ref>' from the repo root (not \$$HOME),"; \
	  echo "then re-run from here. See SETUP.md §2."; \
	  exit 1; }

## Run pending database migrations on the linked (hosted) project. Supabase
## CLI v3 targets the local stack unless --remote is given, and declines
## hosted changes without --yes.
migrate: check-link
	supabase db push --remote --yes

## Set the build-number secret the Edge Functions stamp into their outbound
## User-Agent (`Readmo/<build>`), using the SAME commit-count scheme the client
## uses (buildInfo.commitCount / x-readmo-build). Unshallow first if needed so
## the count is accurate (the client's vite.config.ts does the same). Read by
## `readmoBuildNumber()` in _shared/ssrf.ts; `0` until this is set.
set-build: check-link
	@if [ "$$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then \
	  git fetch --unshallow >/dev/null 2>&1 || true; fi
	supabase secrets set --yes READMO_BUILD=$$(git rev-list --count HEAD)

## Deploy all Edge Functions (run migrate first to apply any schema changes,
## and stamp the current build number into the functions' outbound User-Agent)
deploy: migrate set-build deploy-discover deploy-refresh deploy-poll deploy-img deploy-fulltext deploy-summary deploy-newshacker-sync deploy-notify-signup deploy-db-perf

deploy-discover: check-link
	supabase functions deploy discover --import-map $(IMPORT_MAP) --yes

deploy-refresh: check-link
	supabase functions deploy refresh --import-map $(IMPORT_MAP) --yes

deploy-poll: check-link
	supabase functions deploy poll --import-map $(IMPORT_MAP) --no-verify-jwt --yes

deploy-img: check-link
	supabase functions deploy img --import-map $(IMPORT_MAP) --no-verify-jwt --yes

# Reading-mode extraction. Browser-invoked with the caller's JWT, plus the pin
# trigger's internal call relayed through `summary` (service-role bearer — a
# project-signed JWT, so it passes verification), so deploy WITH jwt
# verification.
deploy-fulltext: check-link
	supabase functions deploy fulltext --import-map $(IMPORT_MAP) --yes

# AI article summaries. Browser-invoked with the caller's JWT (verified for the
# allowlist gate), so deploy WITH jwt verification like fulltext. The DB pin
# trigger (0053/0054) also calls it with the service-role key as bearer — that key is
# a project-signed JWT, so it passes verification too; no --no-verify-jwt
# needed. Needs the GOOGLE_API_KEY secret set (see SETUP.md) to actually
# generate.
deploy-summary: check-link
	supabase functions deploy summary --import-map $(IMPORT_MAP) --yes

# Mirror HN dismissals to newshacker. Browser-invoked with the caller's JWT
# (verified to identify the user before reading their link token), so deploy
# WITH jwt verification like summary.
deploy-newshacker-sync: check-link
	supabase functions deploy newshacker-sync --import-map $(IMPORT_MAP) --yes

# Server-to-server (called by the auth.users trigger, verifies the bearer
# itself), so deploy with --no-verify-jwt like poll.
deploy-notify-signup: check-link
	supabase functions deploy notify-signup --import-map $(IMPORT_MAP) --no-verify-jwt --yes

# Read-only DB performance diagnostics. Called server-to-server by the operator
# / a Grafana alert with the service-role bearer (verified in-handler), so
# deploy with --no-verify-jwt like poll.
deploy-db-perf: check-link
	supabase functions deploy db-perf --import-map $(IMPORT_MAP) --no-verify-jwt --yes

## Deploy the Cloudflare API gateway Worker (infra/cf-gateway/). Deliberately
## NOT part of `make deploy`: that target is Supabase-only (gated on `check-link`
## + the Supabase CLI), whereas this uses a different vendor and auth
## (`wrangler login`, not `supabase link`), rolls out on its own clock, and the
## Worker is a rarely-changing dumb forwarder. Run it on its own when the Worker
## or its `wrangler.toml` vars change. Needs the Cloudflare CLI logged in
## (`npx wrangler login`); see infra/cf-gateway/README.md.
deploy-gateway:
	cd $(GATEWAY_DIR) && npx wrangler deploy
