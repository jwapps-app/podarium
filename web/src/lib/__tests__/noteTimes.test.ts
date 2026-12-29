import { describe, expect, it } from "vitest";

import { linkTimes, timesIn } from "../noteTimes";

const anywhere = () => true;

function buttons(html: string): [string, string][] {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  return Array.from(body.querySelectorAll<HTMLElement>("button.note-time")).map((button) => [
    button.textContent ?? "",
    button.dataset.seconds ?? "",
  ]);
}

describe("times written in show notes", () => {
  it("finds minutes and seconds, with or without hours, however they are dressed", () => {
    const notes = "<p>0:00 Intro<br>(2:15) Guest<br>12:30: Topic<br>[1:02:45] Wrap up, 90:10 bonus</p>";
    expect(timesIn(notes)).toEqual([0, 135, 750, 3765, 5410]);
    expect(buttons(linkTimes(notes, anywhere))).toEqual([
      ["0:00", "0"], ["2:15", "135"], ["12:30", "750"], ["1:02:45", "3765"], ["90:10", "5410"],
    ]);
  });

  it("leaves alone what is not a time in the episode", () => {
    const notes =
      "<p>Live at 9:30 am and 10:45PM. Screens are 16:9. Not 12:75, nor 1:75:10, nor 1:2.</p>";
    expect(timesIn(notes)).toEqual([]);
    expect(linkTimes(notes, anywhere)).not.toContain("<button");
  });

  it("does not touch a publisher's own link, or an address", () => {
    const notes =
      '<p><a href="https://example.com/v?t=12:30">Watch from 14:20</a> or https://example.com/a?t=15:10 then 7:45.</p>';
    expect(timesIn(notes)).toEqual([465]);
    const linked = linkTimes(notes, anywhere);
    expect(buttons(linked)).toEqual([["7:45", "465"]]);
    expect(linked).toContain('<a href="https://example.com/v?t=12:30">Watch from 14:20</a>');
  });

  it("links only the times that are places in the episode", () => {
    const notes = "<p>5:00 Start. Recorded at 21:30.</p>";
    const linked = linkTimes(notes, (seconds) => seconds < 1200);
    expect(buttons(linked)).toEqual([["5:00", "300"]]);
    expect(linked).toContain("Recorded at 21:30.");
  });

  it("keeps the words around a time exactly as they were", () => {
    const notes = "<p>Before <strong>3:05</strong> &amp; after</p>";
    const body = new DOMParser().parseFromString(linkTimes(notes, anywhere), "text/html").body;
    expect(body.textContent).toBe("Before 3:05 & after");
    expect(body.querySelector("strong button")?.textContent).toBe("3:05");
  });
});
