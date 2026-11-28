import { useCallback, useEffect, useRef } from 'react';
import {
  QueryObserver,
  useIsRestoring,
  useQueryClient,
} from '@tanstack/react-query';
import { useDataSource } from '../lib/data/context';
import { useOnlineStatus } from './useOnlineStatus';
import { useAuth } from './useAuth';
import { fullTextStaleTime, isFullTextSettled } from '../lib/fullText';
import { summaryStaleTime } from '../lib/summary';
import { summaryQueryKey } from './useSummary';
import { useAutoSummarizePinned } from './useReadingPrefs';
import {
  CAPABILITIES_QUERY_KEY,
  canUseFullText,
  useCapabilitiesQuery,
} from './useCapabilities';
import type { Capabilities } from '../lib/data/DataSource';
import type { FullTextResult } from '../lib/fullText';
import type { FeedItem } from '../lib/types';
import { extractProxiedImageUrls } from '../lib/extractProxiedImageUrls';

/** How often the reconcile sweep re-warms locked-but-not-fully-cached items —
 * the safety net behind the event triggers (see the sweep effect below). One
 * scan a minute, and a fetch only for items still missing data. */
const OFFLINE_WARM_SWEEP_MS = 60_000;

/** Fire-and-forget fetch for each proxied image URL so the SW caches them. */
function prefetchImages(html: string): void {
  for (const url of extractProxiedImageUrls(html)) {
    fetch(url).catch(() => {});
  }
}

/**
 * Durable offline cache for the offline buckets — **pinned or favorited** items
 * (SPEC.md *Prefetch on Pin/Favorite*; these are exactly the items `/offline`
 * lists). While an item is in either bucket we keep its reader queries alive in
 * the persisted React Query cache so it reads offline:
 *   - `['item', id]`     — the item detail + sanitized feed body,
 *   - `['fulltext', id]` — the extracted reading body (fetched for every saved
 *                          item whose row doesn't already carry one — saving is
 *                          the reader asking for the whole article, not just as
 *                          much of it as the feed chose to publish), and
 *   - `['summary', id]`  — the AI summary (the 0058 ride-along seeds it here via
 *                          `useSummary`; retaining it keeps the gist offline like
 *                          the body, rather than only in the GC-able feed cache).
 *
 * An idle (`enabled: false`) observer per query blocks garbage collection while
 * the item stays bucketed — including across a reload, since on mount we re-lock
 * from the hydrated state. An entry is evicted only once the item is in NO
 * offline bucket (so unpinning an item that's still favorited keeps its cache).
 *
 * Warming the data is gated on connectivity: bucketing an item while offline
 * still locks it (protecting any hydrated copy), and the prefetch is retried on
 * the offline→online transition, so a pin made offline fills in on reconnect.
 *
 * Mount once near the app root. It subscribes to the shared item-state store, so
 * it reacts to every pin/favorite path centrally.
 *
 * For an allowlisted user, a PIN's sync write also triggers the full-text
 * download (and AI summary) SERVER-side — the 0053/0054 pin trigger — so the
 * shared item usually already carries `full_content_html` by the time this
 * hook warms it; the warm here is then a cheap cache hit that just fills the
 * device cache. This hook remains the only warmer for favorites and for the
 * feed-body/image caching.
 */
export function useOfflineCacheLock(): void {
  const ds = useDataSource();
  const queryClient = useQueryClient();
  const online = useOnlineStatus();
  // True while PersistQueryClientProvider is restoring the cache. Warming must
  // wait for it: running before hydration completes would see an empty cache and
  // refetch every saved item on boot (the `hadDetail` check + staleTime guard
  // only help once the persisted entries are actually back).
  const isRestoring = useIsRestoring();
  // The family-only "Auto generate summaries for pinned articles" opt-out (on by
  // default). When off, the summary warm below is skipped — same gate as
  // useSummaryPrewarm, so turning it off warms no summaries ahead of time.
  const { autoSummarizePinned } = useAutoSummarizePinned();

  // Connectivity / restore state read at warm time without re-running the lock
  // effect (which would tear down every observer) on each change.
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const restoringRef = useRef(isRestoring);
  restoringRef.current = isRestoring;
  const autoSummarizeRef = useRef(autoSummarizePinned);
  autoSummarizeRef.current = autoSummarizePinned;
  // Shared across the lock effect and the reconnect effect.
  const locks = useRef(new Map<string, () => void>()).current; // id -> release
  const warmed = useRef(new Set<string>()).current; // ids whose data is cached
  // Subset of `warmed` marked warmed ONLY because reading mode was gated off for
  // this user (not a settled fetch). If membership later flips to family we
  // un-warm and re-warm these so their full-text body fills the offline bucket.
  const gateSkipped = useRef(new Set<string>()).current;
  // Ids whose AI summary has been warmed to a SETTLED result — tracked separately
  // from `warmed` (the full-text marker) so the summary warm runs independently:
  // an item whose full text has settled may still be missing its summary.
  const summaryWarmed = useRef(new Set<string>()).current;
  // Tri-state reading-mode gate for the fulltext prefetch, derived from the
  // capabilities query:
  //   'allowed' — issue the fulltext call.
  //   'denied'  — armed allowlist, off-list → gate-skip (mark warmed+gateSkipped).
  //   'unknown' — signed-in with no resolved capabilities yet (loading OR
  //               errored) → HOLD OFF (don't fetch, don't mark) so an off-list
  //               user makes zero Edge calls until we know the gate; re-warmed
  //               once it resolves.
  // The "unknown" condition keys off the user (the query is enabled iff signed
  // in), NOT fetchStatus — a transient `get_capabilities` failure ends 'idle'
  // with no data, which must still hold off rather than read as open. Signed out
  // → the query is disabled, no gate to wait on → allowed.
  // `fullTextGate` is the reactive value that drives the re-warm effect below.
  // warm() itself reads the capability VALUE synchronously from the cache (so a
  // just-written membership change is honored without waiting for a render); the
  // only thing it needs from React state is whether the gate is unresolved, via
  // `capsUnresolvedRef`.
  const { user } = useAuth();
  const capsQuery = useCapabilitiesQuery();
  const capsUnresolved = !!user && !capsQuery.data;
  const capsUnresolvedRef = useRef(capsUnresolved);
  capsUnresolvedRef.current = capsUnresolved;
  const fullTextGate: 'allowed' | 'denied' | 'unknown' = capsQuery.data
    ? canUseFullText(capsQuery.data)
      ? 'allowed'
      : 'denied'
    : capsUnresolved
      ? 'unknown'
      : 'allowed'; // disabled (signed out, old backend) → no gate to wait on

  // Warm a PINNED item's AI summary into `['summary', id]`, durably (gcTime
  // Infinity, like the full-text prefetch), so it's cached before the reader opens
  // — no on-open "Summarizing…". Runs on the same reliable triggers as the
  // full-text warm (pin/favorite sync, boot restore, reconnect, gate resolve),
  // which is what makes the summary as dependable as the article body; the reader
  // and useSummaryPrewarm (its fresh-pin unsettled backoff) share this key, so
  // whoever fills it first wins. Separate from `warm`'s `warmed` gate on purpose.
  const warmSummary = useCallback(
    (id: string) => {
      if (restoringRef.current || !onlineRef.current || summaryWarmed.has(id)) return;
      // Family opt-out.
      if (!autoSummarizeRef.current) return;
      // PINNED-only: a pin is what fires server-side generation (0053/0054), so
      // warming a pinned summary is a cheap cache hit. A favorite-only item has no
      // server generation, so warming it would spend a Gemini call the
      // auto-summarize design deliberately keeps to pins — skip it.
      if (!ds.stateStore.get(id).pinned) return;
      // Allowlist gate, read live from the cache (same as the full-text warm).
      // Denied → no call, no mark (a cheap re-check next trigger). Unknown (caps
      // unresolved) → hold off until the gate resolves, so an off-list user makes
      // zero Edge calls.
      const caps = queryClient.getQueryData<Capabilities>(CAPABILITIES_QUERY_KEY);
      if (caps && !canUseFullText(caps)) return;
      if (!caps && capsUnresolvedRef.current) return;
      void queryClient
        .prefetchQuery({
          queryKey: summaryQueryKey(id),
          // Per-fetch signal threaded through so a query cancel aborts the
          // actual invoke (see the foreground-resume effect below).
          queryFn: ({ signal }) => ds.getSummary(id, { signal }),
          staleTime: summaryStaleTime,
          gcTime: Number.POSITIVE_INFINITY,
        })
        .then(() => {
          // Mark warmed after ONE attempt regardless of the outcome. An unsettled
          // result (transient unreachable/unavailable, or the server still
          // generating) must NOT be retried per state emit here: warmSummary runs
          // before the full-text `warmed` guard, so every bucketed-item emit would
          // otherwise re-hit the summary Edge Function during an outage. The
          // retry-until-settled backoff is useSummaryPrewarm's job, and the lock's
          // idle observer keeps this entry durable either way. (An unresolved
          // allowlist gate returns earlier without marking, so it still re-warms
          // once the gate resolves.)
          summaryWarmed.add(id);
        });
    },
    [ds, queryClient, summaryWarmed],
  );

  // Populate an item's reader queries (idempotent). No-op when offline or
  // already warmed. An id is only marked warmed once it's FULLY cached — detail
  // present, plus a *terminal* full-text result (ok/empty/auth) unless the row
  // already carries the full body. A detail miss or a transient `unreachable`
  // full-text leaves it unwarmed so a later sync / reconnect retries it.
  const warm = useCallback(
    (id: string) => {
      if (restoringRef.current || !onlineRef.current) return;
      // AI summary warm — independent of the full-text `warmed` gate below (an
      // item whose full text has settled might still be missing its summary).
      warmSummary(id);
      if (warmed.has(id)) return;
      // Was the detail already cached before this warm? If not, a successful
      // fetch newly makes the item renderable, so the /offline list (which can
      // assemble from per-item caches) should refresh.
      const hadDetail = queryClient.getQueryData(['item', id]) != null;
      void queryClient
        .prefetchQuery({
          queryKey: ['item', id],
          queryFn: () => ds.getItem(id),
          gcTime: Number.POSITIVE_INFINITY,
          // Offline-retention prefetch: only fetch when there's NO cached copy.
          // Treat an existing (hydrated) detail as fresh so re-locking the saved
          // set on boot/reconnect doesn't refetch getItem for every saved id —
          // the reader refreshes with its own default-staleTime query on open.
          staleTime: Number.POSITIVE_INFINITY,
        })
        .then(async () => {
          const fi = queryClient.getQueryData<FeedItem | null>(['item', id]);
          if (!fi) {
            // getItem returned null (offline, or RLS not yet exposing a
            // just-pinned item before its item_state row flushes). Don't let
            // staleTime:Infinity pin that miss as fresh — drop it so a later
            // sync/reconnect warm actually retries getItem.
            queryClient.removeQueries({ queryKey: ['item', id], exact: true });
            return;
          }
          // Newly cached → refresh any saved-list view (/offline, /pinned,
          // /favorites) showing a stale partial set. Skipped when the detail was
          // already cached, so boot doesn't churn.
          if (!hadDetail) {
            void queryClient.invalidateQueries({ queryKey: ['offline'] });
            void queryClient.invalidateQueries({ queryKey: ['library'] });
          }
          // Prefetch images from feed body so the SW caches them for offline.
          prefetchImages(fi.item.contentHtml);
          // fullContentHtml may already be populated (e.g. fetched on a prior
          // open or by another device); scan it now, before the early return
          // below, so its images are cached too.
          if (fi.item.fullContentHtml) prefetchImages(fi.item.fullContentHtml);

          if (fi.item.fullContentHtml) {
            warmed.add(id); // the whole article is already on the row
            return;
          }
          // NB: deliberately NOT gated on `looksTruncated`. The reader uses that
          // heuristic to decide whether an *unopened* article is worth a
          // background extraction, and its ~600-char floor is tuned for that:
          // a feed publishing two or three real paragraphs reads as "not
          // truncated". For a SAVED item that floor is the wrong question — a
          // publisher that gives you the first few paragraphs of a long piece
          // clears it easily, and the reader who pinned the article for offline
          // then finds only the opening on the plane. Saving an item is the
          // reader asking for the whole thing, so warm the full body for every
          // saved item whose row doesn't already carry one, and let the
          // extraction's own `empty` outcome be the answer when there's nothing
          // more to get (terminal → cached forever, so it costs one call).
          // Reading mode is allowlist-gated. Read the capability VALUE live from
          // the cache so a just-written membership change is honored immediately.
          //  - DENIED (armed allowlist, off-list): the fulltext call would only
          //    ever return the silent `retryable` denial, and since that's never
          //    "settled" the item would be re-prefetched on EVERY store emit (the
          //    off-list amplification the reviewer flagged). Mark it warmed so the
          //    emits stop, but record it in `gateSkipped` too — it's a capability
          //    skip, not a settled fetch — so the gate effect below un-warms and
          //    re-warms it the moment membership flips to family (without it the
          //    top-of-warm `warmed.has(id)` guard would strand it on the stub).
          //  - UNKNOWN (signed-in, caps unresolved → no cached value yet, loading
          //    OR errored): HOLD OFF — don't fetch, don't mark — so an off-list
          //    user makes zero `fulltext` calls until the gate is known. A later
          //    resolve re-warms (the gate effect below); the next store emit also
          //    retries it.
          const caps = queryClient.getQueryData<Capabilities>(CAPABILITIES_QUERY_KEY);
          if (caps && !canUseFullText(caps)) {
            warmed.add(id);
            gateSkipped.add(id);
            return;
          }
          if (!caps && capsUnresolvedRef.current) return;
          // Allowed → this id is no longer a gated skip.
          gateSkipped.delete(id);
          // Truncated feed: also need the extracted reading body. Only mark
          // warmed on a SETTLED result — a transient `unreachable`, or a
          // retryable allowlist denial that a later allowlist change could flip,
          // stays unwarmed so a later reconnect/state-sync re-prefetches it
          // instead of leaving the offline cache stuck on the feed stub.
          await queryClient.prefetchQuery({
            queryKey: ['fulltext', id],
            // Per-fetch signal threaded through so a query cancel aborts the
            // actual invoke (see the foreground-resume effect below).
            queryFn: ({ signal }) => ds.fetchFullText(id, { signal }),
            staleTime: fullTextStaleTime,
            gcTime: Number.POSITIVE_INFINITY,
          });
          const ft = queryClient.getQueryData<FullTextResult>(['fulltext', id]);
          if (ft?.contentHtml) prefetchImages(ft.contentHtml);
          if (ft && isFullTextSettled(ft)) warmed.add(id);
        });
    },
    [ds, queryClient, warmed, gateSkipped, warmSummary],
  );

  // Lock/unlock cache entries as items enter/leave the offline buckets.
  useEffect(() => {
    const store = ds.stateStore;

    const lock = (id: string) => {
      if (!locks.has(id)) {
        // Idle observers hold the entries in cache (an observer — even disabled
        // — prevents GC); they never fetch.
        const observers = [
          new QueryObserver(queryClient, {
            queryKey: ['item', id],
            queryFn: () => ds.getItem(id),
            enabled: false,
          }),
          new QueryObserver(queryClient, {
            queryKey: ['fulltext', id],
            queryFn: () => ds.fetchFullText(id),
            enabled: false,
          }),
          // Retain the AI summary too, so a pinned article's gist survives
          // offline like its body, since the feed-list cache it came from isn't
          // GC-locked — without this an offline open past the GC window would keep
          // the body and lose the summary. This observer only RETAINS (never
          // fetches — disabled); population comes from `warmSummary` above (for a
          // pinned item), the ride-along seed / reader `useSummary`, and
          // `useSummaryPrewarm` — whichever fills the shared key first. A favorite
          // that's never been opened online has nothing to retain here yet (the
          // summary warm is pinned-only); its gist lands on first open.
          new QueryObserver(queryClient, {
            queryKey: summaryQueryKey(id),
            queryFn: () => ds.getSummary(id),
            enabled: false,
          }),
        ];
        const unsubscribers = observers.map((obs) => obs.subscribe(() => {}));
        locks.set(id, () => unsubscribers.forEach((un) => un()));
      }
      warm(id);
    };

    // Items unlocked while still actively observed (e.g., user unpins an
    // article while reading it in ItemPage). Their queries have gcTime: Infinity
    // from warming, so we can't rely on TanStack Query GC — instead we evict
    // each query as soon as its last active observer detaches.
    const pendingEviction = new Set<string>();

    const evictInactiveForId = (id: string) => {
      const keys = [summaryQueryKey(id), ['fulltext', id], ['item', id]] as const;
      let anyActive = false;
      for (const queryKey of keys) {
        const q = queryClient.getQueryCache().find({ queryKey, exact: true });
        if (!q) continue;
        if (q.isActive()) {
          anyActive = true;
        } else {
          queryClient.removeQueries({ queryKey, exact: true });
        }
      }
      if (anyActive) {
        pendingEviction.add(id);
      } else {
        pendingEviction.delete(id);
      }
    };

    const unlock = (id: string) => {
      const release = locks.get(id);
      if (!release) return;
      release();
      locks.delete(id);
      warmed.delete(id);
      summaryWarmed.delete(id);
      evictInactiveForId(id);
    };

    const sync = () => {
      // Pinned OR favorited = the offline bucket (matches /offline). Locking on
      // either keeps an item cached while it's still favorited after an unpin.
      const bucketed = new Set(
        store
          .entries()
          .filter(([, s]) => s.pinned || s.favorite)
          .map(([id]) => id),
      );
      for (const id of bucketed) {
        pendingEviction.delete(id);
        lock(id);
      }
      for (const id of [...locks.keys()]) if (!bucketed.has(id)) unlock(id);
    };

    sync(); // initial pass re-locks already-bucketed (hydrated) items
    const unsubscribe = store.subscribe(sync);
    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'observerRemoved' || pendingEviction.size === 0) return;
      for (const id of [...pendingEviction]) {
        if (!locks.has(id)) evictInactiveForId(id);
      }
    });
    return () => {
      unsubscribe();
      unsubscribeCache();
      pendingEviction.clear();
      for (const release of locks.values()) release();
      locks.clear();
      warmed.clear();
      summaryWarmed.clear();
    };
  }, [ds, queryClient, warm, locks, warmed, summaryWarmed]);

  // Warm locked items once it's both safe and useful: after the persisted cache
  // has been restored (so hydrated copies are seen, not refetched) and while
  // online. Also covers the reconnect case — an item bucketed while offline is
  // locked but unwarmed, and fills in when connectivity returns.
  useEffect(() => {
    if (isRestoring || !online) return;
    for (const id of locks.keys()) warm(id);
  }, [online, isRestoring, warm, locks]);

  // The reading-mode gate changed: capabilities resolved (unknown → allowed/
  // denied) or membership flipped to family (denied → allowed). Re-warm locked
  // items so the ones held off while 'unknown', or gate-skipped while 'denied',
  // fetch their full body now. When the gate is 'allowed' we first clear the
  // gate-skip marks so the top-of-warm `warmed.has` guard doesn't strand them.
  useEffect(() => {
    if (restoringRef.current || !onlineRef.current) return;
    if (fullTextGate === 'allowed' && gateSkipped.size > 0) {
      for (const id of gateSkipped) warmed.delete(id);
      gateSkipped.clear();
    }
    for (const id of locks.keys()) warm(id);
  }, [fullTextGate, warm, locks, warmed, gateSkipped]);

  // Periodic reconcile sweep: every minute, re-warm any locked item that isn't
  // FULLY cached yet. The event triggers above (pin/favorite emits, reconnect,
  // gate resolve) cover the common paths, but none of them is guaranteed to
  // re-fire while the app just sits open — a getItem miss on a just-pinned item
  // (RLS lag before its item_state row flushes) or a transient full-text
  // `unreachable` would otherwise stay cold until the user happens to trigger
  // another emit. The sweep is the safety net that makes the offline promise
  // eventually-consistent while the app is open, and it's near-free: `warm`
  // no-ops for every fully-warmed id (the common case, so the steady state is
  // a Set scan), and the summary warm inside it stays one-shot (summaryWarmed).
  useEffect(() => {
    if (isRestoring || !online) return;
    const sweep = setInterval(() => {
      for (const id of locks.keys()) if (!warmed.has(id)) warm(id);
    }, OFFLINE_WARM_SWEEP_MS);
    return () => clearInterval(sweep);
  }, [isRestoring, online, warm, locks, warmed]);

  // Foreground return (hidden → visible): a body/full-text fetch that was in
  // flight when the app was suspended is likely a corpse — mobile browsers
  // freeze the page mid-request, and after resume that fetch may never settle.
  // Re-warming through it is useless (React Query dedupes the new prefetch into
  // the same dead promise), so cancel the stuck fetch first, then warm fresh.
  // Mirrors useSummaryPrewarm's resume handling for the `['summary']` key; this
  // covers `['item']` + `['fulltext']`, and deliberately NOT the summary key —
  // double-cancelling could abort the prewarm's own just-restarted fetch.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (restoringRef.current || !onlineRef.current) return;
      for (const id of locks.keys()) {
        if (warmed.has(id)) continue;
        const stuckKeys = [['item', id] as const, ['fulltext', id] as const].filter(
          (key) => queryClient.getQueryState(key)?.fetchStatus === 'fetching',
        );
        if (stuckKeys.length > 0) {
          void Promise.all(
            stuckKeys.map((key) =>
              queryClient.cancelQueries({ queryKey: key, exact: true }),
            ),
          ).then(() => warm(id));
        } else {
          warm(id);
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [queryClient, warm, locks, warmed]);
}
