import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { api } from "../lib/api";
import { audioVersion } from "../lib/audioVersion";
import { linkTimes, timesIn } from "../lib/noteTimes";
import { usePlayer } from "../lib/player";
import { sanitizeHtml } from "../lib/sanitize";
import type { Episode } from "../lib/types";

/** A publisher's show notes, with the times written in them made into places to play from.
 *
 *  Sanitised first, in sanitize.ts: every element that fetches something is stripped, so
 *  notes cannot pull an image straight from a publisher's CDN.
 */
export function ShowNotes({ episode, html }: { episode: Episode; html: string }) {
  const player = usePlayer();

  const clean = useMemo(() => sanitizeHtml(html), [html]);
  const written = useMemo(() => timesIn(clean).slice(0, 200), [clean]);

  // The copy a tap would play: the one loaded if this episode is in the player, which
  // may still be the original after the server has moved on to a trimmed one.
  const loaded = player.episode?.id === episode.id ? player.episode : episode;
  const version = audioVersion(loaded.stream_url);

  const clock = useQuery({
    queryKey: ["clock", episode.id, version ?? "", written],
    queryFn: () => api.clock(episode.id, written, version),
    enabled: written.length > 0,
    staleTime: 5 * 60_000,
    retry: 1,
  });

  /** The publisher's second, and the second it falls on in the copy being played. */
  const places = useMemo(() => {
    const map = new Map<number, number>();
    if (clock.data && clock.data.seconds.length === written.length) {
      written.forEach((time, index) => {
        const place = clock.data.seconds[index];
        if (place !== null) map.set(time, place);
      });
    } else if (clock.isError) {
      // No answer. The written second is exact on a publisher's file and a little late
      // on a trimmed one, which is still nearer than scrubbing for it.
      const length = episode.duration_seconds ?? 0;
      for (const time of written) if (length <= 0 || time < length) map.set(time, time);
    }
    return map;
  }, [clock.data, clock.isError, written, episode.duration_seconds]);

  const linked = useMemo(() => linkTimes(clean, (time) => places.has(time)), [clean, places]);

  const onClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-seconds]");
    if (!button) return;
    event.preventDefault();
    const time = Number(button.dataset.seconds);
    player.playAt(episode, places.get(time) ?? time);
  };

  return (
    <div className="episode-notes" onClick={onClick} dangerouslySetInnerHTML={{ __html: linked }} />
  );
}
