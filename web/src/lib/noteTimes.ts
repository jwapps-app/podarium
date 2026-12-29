/** Times a publisher wrote into show notes, made into places to jump to.
 *
 *  Plenty of shows list their sections in the notes -- "12:30 The interview" -- and
 *  publish no chapter markers. These are those times, found in text that has already been
 *  through sanitize.ts.
 *
 *  A written time is on the publisher's clock. What second that is in the copy being
 *  played is the server's to say (trimming moves every moment after a cut), and so is
 *  whether it is a place in the episode at all: "9:30" in notes about a morning broadcast
 *  is not somewhere to jump to in a twenty-minute episode. So nothing here is linked
 *  until `isAPlace` says so.
 */

/** "12:30", "1:02:45". Not with a letter, slash or colon against its front (part of an
 *  address or a longer number), and not followed by am or pm, which is a time of day. */
const TIME = /(?<![\w:/=&#?])(?:(\d{1,2}):)?(\d{1,3}):(\d{2})(?!:?\d)(?!\s?[ap]\.?m\b)/gi;

interface Written {
  index: number;
  text: string;
  seconds: number;
}

function writtenTimes(text: string): Written[] {
  const found: Written[] = [];
  for (const match of text.matchAll(TIME)) {
    const hours = match[1] === undefined ? null : Number(match[1]);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    if (seconds >= 60 || (hours !== null && minutes >= 60)) continue;
    found.push({
      index: match.index ?? 0,
      text: match[0],
      seconds: (hours ?? 0) * 3600 + minutes * 60 + seconds,
    });
  }
  return found;
}

/** Text that is not already a link: a publisher's own link goes where they sent it. */
function textNodesOutsideLinks(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("a") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

function parse(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, "text/html").body;
}

/** Every time written in the notes, in seconds on the publisher's clock, once each. */
export function timesIn(sanitizedHtml: string): number[] {
  if (!sanitizedHtml) return [];
  const seen = new Set<number>();
  for (const node of textNodesOutsideLinks(parse(sanitizedHtml))) {
    for (const time of writtenTimes(node.data)) seen.add(time.seconds);
  }
  return [...seen];
}

/** The notes with each written time that is a place in the episode made into a button
 *  carrying the publisher's second. A button, not a link: it goes nowhere but the player. */
export function linkTimes(sanitizedHtml: string, isAPlace: (seconds: number) => boolean): string {
  if (!sanitizedHtml) return "";
  const body = parse(sanitizedHtml);
  for (const node of textNodesOutsideLinks(body)) {
    const times = writtenTimes(node.data).filter((time) => isAPlace(time.seconds));
    if (times.length === 0) continue;

    const pieces: Node[] = [];
    let cursor = 0;
    for (const time of times) {
      if (time.index > cursor) pieces.push(document.createTextNode(node.data.slice(cursor, time.index)));
      const button = document.createElement("button");
      button.type = "button";
      button.className = "note-time";
      button.dataset.seconds = String(time.seconds);
      button.title = `Play from ${time.text}`;
      button.textContent = time.text;
      pieces.push(button);
      cursor = time.index + time.text.length;
    }
    if (cursor < node.data.length) pieces.push(document.createTextNode(node.data.slice(cursor)));
    node.replaceWith(...pieces);
  }
  return body.innerHTML;
}
