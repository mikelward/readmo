import { useQuery } from '@tanstack/react-query';
import { useDataSource } from '../lib/data/context';
import type { NewshackerPullResult } from '../lib/data/DataSource';
import { formatTimeAgoLong } from '../lib/format';

function describeSync(pull: NewshackerPullResult | undefined): string {
  if (!pull) return 'Checking sync…';
  if (pull.linked && pull.ok !== false) return 'Sync is working';
  switch (pull.failure) {
    case 'token':
      return 'newshacker rejected the token. Disconnect, then connect with a new one.';
    case 'newshacker':
      return "Couldn't reach newshacker";
    default:
      return "Couldn't sync";
  }
}

/** The connected half of Settings *newshacker*: whose account is linked,
 * whether sync works right now (checked by pulling once), and when newshacker
 * last sent anything. The last line is the one that gives away a newshacker
 * browser that has been signed out, which the token can't show. */
export function NewshackerStatus() {
  const ds = useDataSource();
  const { data: latest, isFetchedAfterMount } = useQuery({
    queryKey: ['newshacker-status'],
    queryFn: () =>
      ds.pullNewshackerState?.() ??
      Promise.resolve<NewshackerPullResult>({ linked: true, applied: 0 }),
    // A live check: never show an answer from an earlier visit or token.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  // The persisted cache can restore the previous visit's answer.
  const data = isFetchedAfterMount ? latest : undefined;
  const account = data?.account;

  return (
    <div className="nh-status">
      <div className="settings__sub-title">
        {account ? `Connected as ${account.username}` : 'Connected'}
      </div>
      <div className="nh-status__line" role="status">
        {describeSync(data)}
      </div>
      {account && (
        <div className="nh-status__line">
          {account.browserPushedAt
            ? `Last change from newshacker ${formatTimeAgoLong(Math.floor(account.browserPushedAt / 1000))}`
            : 'No recent changes from newshacker'}
        </div>
      )}
    </div>
  );
}
