import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Episode } from "../types";

/** What the player does when the audio element fails under it.
 *
 *  A browser that loses its connection mid-episode asks for the rest by itself, and one
 *  error answer to that one request leaves the element failed for good: it pauses, and
 *  from then on play() resolves and plays nothing. Reloading the page fixed it at once,
 *  because loading the same address again works -- so the player has to do that itself.
 *
 *  The element here is a stand-in that behaves as Chrome's was measured to: load() clears
 *  the error and the position, a failure pauses it and keeps its position, and play() on
 *  a failed element succeeds without doing anything.
 */
const server = vi.hoisted(() => ({
  setState: vi.fn((..._args: unknown[]) => Promise.resolve({})),
  position: vi.fn(() =>
    Promise.resolve({ position_seconds: 0, played: false, audio_version: "o", changed_at: null }),
  ),
}));

vi.mock("../api", () => ({
  api: {
    settings: () => Promise.resolve({ default_playback_rate: 1 }),
    feeds: () => Promise.resolve([]),
    episodes: () => Promise.resolve({ items: [] }),
    chapters: () => Promise.resolve({ chapters: [] }),
    setState: server.setState,
    position: server.position,
  },
}));

import { PlayerProvider, usePlayer } from "../player";

class FakeAudio extends EventTarget {
  src = "";
  preload = "";
  style = {} as Record<string, string>;
  isConnected = true;
  currentTime = 0;
  duration = NaN;
  paused = true;
  seeking = false;
  readyState = 0;
  playbackRate = 1;
  error: { code: number; message: string } | null = null;
  loads = 0;
  plays = 0;

  setAttribute() {}
  removeAttribute() {}
  remove() {}

  load() {
    this.loads += 1;
    this.error = null;
    this.currentTime = 0;
    this.readyState = 0;
    this.paused = true;
    this.playbackRate = 1;
  }

  play() {
    this.plays += 1;
    // A failed element takes the call and does nothing with it.
    if (this.error) return Promise.resolve();
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }

  /** The audio arrives. */
  arrive(duration = 8000) {
    this.duration = duration;
    this.readyState = 4;
    this.dispatchEvent(new Event("loadedmetadata"));
  }

  /** Playback moves on to `seconds`, as a tick of listening would. */
  tick(seconds: number) {
    this.currentTime = seconds;
    this.dispatchEvent(new Event("timeupdate"));
  }

  /** The stream fails, the way a refused request for the rest of it does. */
  fail(code = 2) {
    this.error = { code, message: "PIPELINE_ERROR_READ" };
    this.paused = true;
    this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new Event("pause"));
  }

  /** A load that gets nothing: no audio, no position. */
  failToLoad() {
    this.error = { code: 4, message: "no supported source" };
    this.dispatchEvent(new Event("error"));
  }
}

const episode = {
  id: 15275,
  feed_id: 3,
  title: "An episode",
  duration_seconds: 8640,
  stream_url: "/api/stream/15275",
  played: false,
  position_seconds: 0,
} as unknown as Episode;

let audio: FakeAudio;
let player: ReturnType<typeof usePlayer>;

function Probe() {
  player = usePlayer();
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  audio = new FakeAudio();
  const made = audio;
  vi.stubGlobal(
    "Audio",
    // A constructor that returns an object hands that object to `new`.
    function Audio() {
      return made;
    },
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlayerProvider>
        <Probe />
      </PlayerProvider>
    </QueryClientProvider>,
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  server.setState.mockClear();
  server.position.mockClear();
});

/** Play the episode and listen to it as far as `seconds`. */
function listenTo(seconds: number) {
  act(() => player.play(episode));
  act(() => audio.arrive());
  act(() => {
    audio.tick(seconds - 1);
    audio.tick(seconds);
  });
}

describe("a stream that fails while playing", () => {
  it("is loaded again from where it stopped, and plays on", () => {
    listenTo(473);
    expect(audio.loads).toBe(1);

    act(() => audio.fail());
    act(() => vi.advanceTimersByTime(0));

    expect(audio.loads).toBe(2);
    act(() => audio.arrive());
    expect(audio.currentTime).toBe(473);
    expect(audio.paused).toBe(false);
    expect(player.playing).toBe(true);
    expect(player.error).toBeNull();
  });

  it("keeps the speed, which a load puts back to 1", () => {
    listenTo(473);
    act(() => player.setPlaybackRate(1.1));

    act(() => audio.fail());
    act(() => vi.advanceTimersByTime(0));

    expect(audio.playbackRate).toBe(1.1);
  });

  it("does not tell the server the episode is back at the start", () => {
    listenTo(473);
    act(() => audio.fail());
    act(() => vi.advanceTimersByTime(0));
    // Reloaded, audio not yet here: the element says zero.
    act(() => vi.advanceTimersByTime(60_000));

    const sent = server.setState.mock.calls.map(
      (call) => (call[1] as { position_seconds: number }).position_seconds,
    );
    expect(sent).not.toContain(0);
  });

  it("says so only after several attempts have failed, and waits between them", () => {
    listenTo(473);

    act(() => audio.fail());
    act(() => vi.advanceTimersByTime(0));
    expect(audio.loads).toBe(2);

    act(() => audio.failToLoad());
    act(() => vi.advanceTimersByTime(1_000));
    expect(audio.loads).toBe(2);
    act(() => vi.advanceTimersByTime(1_000));
    expect(audio.loads).toBe(3);

    act(() => audio.failToLoad());
    expect(player.error).toBeNull();
    act(() => vi.advanceTimersByTime(6_000));
    expect(audio.loads).toBe(4);

    act(() => audio.failToLoad());
    act(() => vi.advanceTimersByTime(60_000));
    expect(audio.loads).toBe(4);
    expect(player.error).toMatch(/publisher/);
    expect(player.playing).toBe(false);
  });

  it("earns its attempts back by playing", () => {
    listenTo(473);

    for (let round = 0; round < 5; round += 1) {
      act(() => audio.fail());
      act(() => vi.advanceTimersByTime(10_000));
      act(() => audio.arrive());
      // Forty seconds of listening, a second at a time.
      const from = audio.currentTime;
      act(() => {
        for (let second = 1; second <= 40; second += 1) audio.tick(from + second);
      });
    }

    expect(player.error).toBeNull();
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(473 + 5 * 40);
  });

  it("stays paused if pause was pressed while it was being brought back", () => {
    listenTo(473);

    act(() => audio.fail());
    act(() => audio.failToLoad());
    act(() => player.pause());
    act(() => vi.advanceTimersByTime(10_000));
    act(() => audio.arrive());

    expect(audio.currentTime).toBe(473);
    expect(audio.paused).toBe(true);
  });
});

describe("play pressed on a failed element", () => {
  function exhaust() {
    listenTo(473);
    act(() => audio.fail());
    act(() => vi.advanceTimersByTime(0));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      act(() => audio.failToLoad());
      act(() => vi.advanceTimersByTime(10_000));
    }
    expect(player.error).not.toBeNull();
  }

  it("loads the episode again instead of playing nothing", () => {
    exhaust();
    const loads = audio.loads;

    act(() => player.resume());

    expect(audio.loads).toBe(loads + 1);
    expect(player.error).toBeNull();
    act(() => audio.arrive());
    expect(audio.currentTime).toBe(473);
    expect(audio.paused).toBe(false);
  });

  it("does the same from the episode's own row", () => {
    exhaust();
    const loads = audio.loads;

    act(() => player.play(episode));

    expect(audio.loads).toBe(loads + 1);
    act(() => audio.arrive());
    expect(audio.currentTime).toBe(473);
    expect(audio.paused).toBe(false);
  });
});

/** A time tapped in the show notes is a place asked for by name: it wins over where the
 *  episode was left, on this device or any other. */
describe("playing from a time written in the show notes", () => {
  const partWay = { ...episode, position_seconds: 1200 } as Episode;

  it("starts an episode that is not loaded at that time, not where it was left", () => {
    act(() => player.playAt(partWay, 750));
    act(() => audio.arrive());

    expect(audio.currentTime).toBe(750);
    expect(audio.paused).toBe(false);
    expect(server.setState).toHaveBeenLastCalledWith(
      15275,
      expect.objectContaining({ position_seconds: 750 }),
    );
  });

  it("goes to the very start when that is the time, intro skip or not", () => {
    act(() => player.playAt(partWay, 0));
    act(() => audio.arrive());

    expect(audio.currentTime).toBe(0);
    expect(audio.paused).toBe(false);
  });

  it("moves what is already playing without loading it again", () => {
    listenTo(473);
    const loads = audio.loads;

    act(() => player.playAt(episode, 750));

    expect(audio.loads).toBe(loads);
    expect(audio.currentTime).toBe(750);
    expect(audio.paused).toBe(false);
  });

  it("plays from there when the episode was paused, and is not taken back by the server", async () => {
    listenTo(473);
    act(() => player.pause());
    // Play pressed a moment ago: the window in which the server's answer may still
    // move the playhead is open.
    await act(async () => {
      player.resume();
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => player.pause());
    // Another device, or this one a moment ago: the server still says the old place.
    server.position.mockResolvedValue({
      position_seconds: 473, played: false, audio_version: "o", changed_at: null,
    });

    act(() => player.playAt(episode, 750));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(750);
    expect(server.setState).toHaveBeenLastCalledWith(
      15275,
      expect.objectContaining({ position_seconds: 750 }),
    );
  });

  it("loads a failed episode again and begins at that time", () => {
    listenTo(473);
    act(() => audio.fail());
    act(() => vi.advanceTimersByTime(0));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      act(() => audio.failToLoad());
      act(() => vi.advanceTimersByTime(10_000));
    }
    const loads = audio.loads;

    act(() => player.playAt(episode, 750));

    expect(audio.loads).toBe(loads + 1);
    expect(player.error).toBeNull();
    act(() => audio.arrive());
    expect(audio.currentTime).toBe(750);
    expect(audio.paused).toBe(false);
  });
});
