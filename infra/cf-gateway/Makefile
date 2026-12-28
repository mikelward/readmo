.PHONY: login deploy check-deploy

# cf comes from package-lock.json; cf deploy bundles the Worker with the Wrangler pinned there.
CF := npx --no-install cf

node_modules/.package-lock.json: package.json package-lock.json
	npm ci

## Sign in to Cloudflare (once per computer).
login: node_modules/.package-lock.json
	$(CF) auth login

## Deploy the Worker to Cloudflare.
deploy: node_modules/.package-lock.json
	$(CF) deploy

## Build the Worker and check its configuration without signing in or uploading.
check-deploy: node_modules/.package-lock.json
	$(CF) deploy --dry-run
