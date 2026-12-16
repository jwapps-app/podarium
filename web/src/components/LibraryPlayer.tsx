import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { usePlayer } from "../lib/player";
import { useFeeds, useQueue } from "../lib/queries";
import { upNext } from "../lib/upNext";
import { Artwork } from "./Artwork";
import { PlayerControls } from "./PlayerBar";

export function LibraryPlayer() {
  const player = usePlayer();
  const { data: feeds } = useFeeds();
  const { data: queue } = useQueue();
  const panel = useRef<HTMLElement>(null);
  const currentId = player.episode?.id;

  // Keep the bottom controls available once the feature scrolls away. Unmounting
  // the Library removes the visibility marker, including on route changes.
  useEffect(() => {
    const node = panel.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      node.toggleAttribute("data-visible", entry.intersectionRatio >= 0.85);
    }, { threshold: 0.85 });
    observer.observe(node);
    return () => observer.disconnect();
  }, [currentId]);

  if (currentId === undefined) return null;
  const next = upNext(queue, currentId, 3);

  return (
    <section ref={panel} className="library-player" aria-label="Listening">
      {/* In the page rather than floating over it: above the card is the page's own
          heading, and a message that stays there would cover its buttons. */}
      {player.error && <p className="library-player-error" role="alert">{player.error}</p>}
      <PlayerControls featured />
      {next.length > 0 && (
        <div className="lineup">
          <Link to="/queue">Up next <span aria-hidden="true">→</span></Link>
          {next.map(({ episode }) => {
            const feed = feeds?.find((item) => item.id === episode.feed_id);
            return (
              <button key={episode.id} onClick={() => player.play(episode)}
                aria-label={`Play ${episode.title ?? "untitled episode"}`}>
                <Artwork className="player-art" src={episode.image_url ?? feed?.image_url ?? null}
                  alt="" fallbackText={feed?.title ?? episode.title} />
                <span>
                  <strong>{episode.title ?? "Untitled episode"}</strong>
                  <small>{feed?.title ?? "Unknown show"}</small>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
