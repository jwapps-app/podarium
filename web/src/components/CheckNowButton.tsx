import { RefreshIcon } from "./Icons";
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
 * Asks the server to check every show now, rather than at each one's next scheduled turn.
 * The answer stays on the button until the page is left, so a check that found nothing
 * does not look like a button that did nothing.
 */
export function CheckNowButton() {
  const { refreshAll } = useFeedActions();

  const label = refreshAll.isPending
    ? "Checking…"
    : refreshAll.isError
      ? "Could not check"
      : refreshAll.data
        ? checkedLabel(refreshAll.data)
        : "Check for new episodes";

  return (
    <button
      className="btn"
      onClick={() => refreshAll.mutate()}
      disabled={refreshAll.isPending}
      title="Check every show for new episodes now"
    >
      <RefreshIcon style={{ width: 15, height: 15 }} />
      {label}
    </button>
  );
}
