import { useQuery } from "@tanstack/react-query";

import { RefreshIcon } from "./Icons";
import { api } from "../lib/api";
import { useFeedActions } from "../lib/queries";

/** What the last check found, in the button's own words. */
export function checkedLabel(found: { new_episodes: number; failed: number }): string {
  const arrived =
    found.new_episodes === 0
      ? "Nothing new"
      : `${found.new_episodes} new ${found.new_episodes === 1 ? "episode" : "episodes"}`;
  if (found.failed === 0) return arrived;
  return `${arrived} · ${found.failed} ${found.failed === 1 ? "show" : "shows"} failed`;
}

/**
 * What to say while the check runs. A count once the server has one to give: "Checking…"
 * for half a minute reads as something stuck, when all that is happening is a slow
 * publisher somewhere in a long list.
 */
export function checkingLabel(
  progress: { running: boolean; total: number; done: number } | undefined,
): string {
  if (!progress?.running || progress.total === 0) return "Checking…";
  return `Checking shows · ${Math.min(progress.done, progress.total)} of ${progress.total}`;
}

/**
 * Asks the server to check every show now, rather than at each one's next scheduled turn.
 * The answer stays on the button until the page is left, so a check that found nothing
 * does not look like a button that did nothing.
 */
export function CheckNowButton({ compact = false }: { compact?: boolean }) {
  const { refreshAll } = useFeedActions();

  const { data: progress } = useQuery({
    queryKey: ["refresh-progress"],
    queryFn: api.refreshProgress,
    enabled: refreshAll.isPending,
    refetchInterval: 1000,
    gcTime: 0,
    retry: false,
  });

  const label = refreshAll.isPending
    ? checkingLabel(progress)
    : refreshAll.isError
      ? "Could not check"
      : refreshAll.data
        ? checkedLabel(refreshAll.data)
        : "Check for new episodes";

  return (
    <>
      <button
        className="btn check-now"
        aria-label={compact ? "Refresh — check for new episodes" : undefined}
        onClick={() => refreshAll.mutate()}
        disabled={refreshAll.isPending}
        title="Check every show for new episodes now"
      >
        <RefreshIcon style={{ width: 15, height: 15 }} />
        {compact ? <span className="refresh-label">Refresh</span> : label}
      </button>
      {compact && (
        <span className="check-result" role="status">{refreshAll.isIdle ? "" : label}</span>
      )}
    </>
  );
}
