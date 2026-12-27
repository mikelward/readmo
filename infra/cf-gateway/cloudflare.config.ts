// Cloudflare Worker config for readmo's API gateway (see README.md).
// Deploy: `make deploy` from this directory, or `make deploy-gateway` from the root.
import { bindings, defineConfig } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'readmo-api-gateway',
    entrypoint: 'worker.js',
    compatibilityDate: '2024-11-01',
    // None of these is secret (the Supabase URL + anon key are already public,
    // baked into the client bundle). Real secrets (service_role key, JWT
    // secret) never go here — this Worker doesn't need them. A gitignored
    // `.dev.vars` overrides them for `cf dev`.
    env: {
      // The origin to forward to.
      SUPABASE_ORIGIN: bindings.text('https://psjfdgsfvmwnntxptnin.supabase.co'),
      // CORS allow-list.
      APP_ORIGINS: bindings.text('https://readmo.app,https://www.readmo.app'),
      // Floor = the build live ~1 week ago (fdbea58, 2026-07-04). Enforces the
      // "no clients older than a week" assumption: builds <=471 get 426. Also
      // >the LWW cutover (319), so it sheds every pre-LWW client that still
      // sends p_base_version before the 0060 migration drops that param.
      // '0' = disarmed.
      MIN_CLIENT_BUILD: bindings.text('472'),
    },
    // api.readmo.app is bound to this Worker as a Custom Domain in the
    // dashboard. To keep it here instead (the zone must be in this Cloudflare
    // account): domains: ['api.readmo.app'].
  },
});
