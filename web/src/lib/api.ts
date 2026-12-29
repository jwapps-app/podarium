import type { ServerPosition } from "./handover";
import type {
  ApiTokenSummary,
  AppSettings,
  Bookmark,
  Chapter,
  CreatedApiToken,
  Episode,
  EpisodeFilters,
  EpisodeList,
  Feed,
  OpmlImportResult,
  Preview,
  PushConfig,
  QueueItem,
  RetentionMode,
  SearchResult,
  Stats,
  Storage,
  TotpSetup,
  User,
} from "./types";

/** Thrown for any non-2xx response, carrying the API's {"error": {code, message}} body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  /** Podcast Index credentials are not configured. Expected, not a failure. */
  get isServiceUnavailable(): boolean {
    return this.status === 503;
  }

  /** Too many failed sign-ins. Distinct from a wrong password, and worth saying so. */
  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    // The session cookie is httpOnly; it rides along because this is same-origin.
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init.body && !(init.body instanceof FormData)
        ? { "content-type": "application/json" }
        : {}),
      ...init.headers,
    },
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();

  let payload: { error?: { code?: string; message?: string } } | undefined;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      // Not JSON, so something other than Podarium answered -- a proxy error page, a
      // captive portal, a challenge. Parsing it produced a raw
      // "Unexpected token '<'" that named neither the request nor the status, which is
      // the least useful thing to show for a failure that is usually not even ours.
      throw new ApiError(
        response.status,
        `non_json_${response.status}`,
        `${path} returned ${response.status} ${response.statusText || ""}`.trim() +
          ` with ${describeBody(text)} instead of JSON.` +
          (response.ok
            ? " Something between the browser and Podarium answered instead of the API."
            : ""),
      );
    }
  }

  if (!response.ok) {
    const error = payload?.error;
    throw new ApiError(
      response.status,
      error?.code ?? `http_${response.status}`,
      error?.message ?? response.statusText,
    );
  }

  return payload as T;
}

/** A short human description of an unexpected body, for the error message. */
function describeBody(text: string): string {
  const head = text.trimStart().slice(0, 200).toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "an HTML page";
  if (head.startsWith("<")) return "an XML or HTML document";
  return `${text.length} bytes of non-JSON`;
}

function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const rendered = search.toString();
  return rendered ? `?${rendered}` : "";
}


/** The device's languages, most-preferred first, as a comma-separated list.
 *
 *  `navigator.languages` is the ordered list from system settings; `language` is the
 *  single best guess and the fallback where the list is missing. Capped, because the
 *  server takes only the first few and a long list is a long URL for nothing.
 */
function preferredLanguages(): string {
  if (typeof navigator === "undefined") return "";
  const list = navigator.languages?.length
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : [];
  return list.slice(0, 4).join(",");
}

export const api = {
  // -- auth ---------------------------------------------------------------
  me: () => request<User>("/api/auth/me"),

  login: (username: string, password: string, totpCode?: string) =>
    request<User>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, totp_code: totpCode || undefined }),
    }),

  totpSetup: () => request<TotpSetup>("/api/auth/totp/setup", { method: "POST" }),

  totpEnable: (secret: string, code: string) =>
    request<User>("/api/auth/totp/enable", {
      method: "POST",
      body: JSON.stringify({ secret, code }),
    }),

  totpDisable: (password: string) =>
    request<User>("/api/auth/totp/disable", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),

  logout: () => request<void>("/api/auth/logout", { method: "POST" }),

  listTokens: () => request<ApiTokenSummary[]>("/api/auth/token"),

  createToken: (name: string) =>
    request<CreatedApiToken>("/api/auth/token", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),

  revokeToken: (id: number) => request<void>(`/api/auth/token/${id}`, { method: "DELETE" }),

  // -- search and subscribe -----------------------------------------------
  search: (q: string) => request<SearchResult[]>(`/api/search${query({ q })}`),

  resolveFeedUrl: (url: string) =>
    request<SearchResult>(`/api/search/byfeedurl${query({ url })}`),

  preview: (feedUrl: string) =>
    request<Preview>(`/api/search/preview?url=${encodeURIComponent(feedUrl)}`),

  subscribe: (body: { feed_url?: string; podcast_index_id?: number }) =>
    request<Feed>("/api/feeds", { method: "POST", body: JSON.stringify(body) }),

  // -- feeds ---------------------------------------------------------------
  feeds: () => request<Feed[]>("/api/feeds"),

  feed: (id: number) => request<Feed>(`/api/feeds/${id}`),

  updateFeed: (
    id: number,
    body: {
      auto_download_count?: number;
      retention_mode?: RetentionMode;
      retention_days?: number;
      active?: boolean;
      clear_retention_mode?: boolean;
      clear_retention_days?: boolean;
      clear_auto_download_count?: boolean;
    },
  ) => request<Feed>(`/api/feeds/${id}`, { method: "PATCH", body: JSON.stringify(body) }),

  unsubscribe: (id: number, purge: boolean) =>
    request<void>(`/api/feeds/${id}${query({ purge })}`, { method: "DELETE" }),

  refreshAllFeeds: () =>
    request<{ checked: number; new_episodes: number; failed: number }>("/api/feeds/refresh", {
      method: "POST",
    }),

  refreshProgress: () =>
    request<{ running: boolean; total: number; done: number; new_episodes: number }>(
      "/api/feeds/refresh/status",
    ),

  refreshFeed: (id: number) => request<Feed>(`/api/feeds/${id}/refresh`, { method: "POST" }),

  markFeedPlayed: (id: number, played: boolean) =>
    request<Feed>(`/api/feeds/${id}/played?played=${played}`, { method: "POST" }),

  markFeedSeen: (id: number) => request<Feed>(`/api/feeds/${id}/seen`, { method: "POST" }),

  markAllFeedsSeen: () => request<void>("/api/feeds/seen", { method: "POST" }),

  // -- episodes ------------------------------------------------------------
  // notes=false: description_html is over half the payload of a typical page and a list
  // renders none of it until a row is expanded -- the row fetches the single episode then.
  episodes: (filters: EpisodeFilters = {}) =>
    request<EpisodeList>(`/api/episodes${query({ ...filters, notes: false })}`),

  episode: (id: number) => request<Episode>(`/api/episodes/${id}`),

  /** Where an episode is now, on the clock of the copy named. Asked before resuming. */
  position: (id: number, version?: "o" | "p") =>
    request<ServerPosition>(`/api/episodes/${id}/position${query({ v: version })}`),

  chapters: (id: number) =>
    request<{ chapters: Chapter[] }>(`/api/episodes/${id}/chapters`),

  /** Seconds on the publisher's clock, on the clock of the copy named: one answer per
   *  second asked, null where it is past the end of the episode. */
  clock: (id: number, seconds: number[], version?: "o" | "p") => {
    const search = new URLSearchParams();
    for (const second of seconds) search.append("at", String(second));
    if (version) search.set("v", version);
    return request<{ audio_version: string; seconds: (number | null)[] }>(
      `/api/episodes/${id}/clock?${search.toString()}`,
    );
  },

  download: (id: number) =>
    request<Episode>(`/api/episodes/${id}/download`, { method: "POST" }),

  removeDownload: (id: number) =>
    request<void>(`/api/episodes/${id}/download`, { method: "DELETE" }),

  setState: (
    id: number,
    body: {
      played?: boolean;
      position_seconds?: number;
      starred?: boolean;
      listened_delta?: number;
      /** Which copy a position was heard on; see audioVersion(). */
      audio_version?: "o" | "p";
    },
  ) =>
    request<Episode>(`/api/episodes/${id}/state`, {
      method: "PUT",
      // Stamped with when the change was made, not when it arrives. The pagehide beacon
      // below is the browser's own version of an offline flush: it can land well after the
      // tab is gone, by which time another device may have moved on.
      body: JSON.stringify({ ...body, changed_at: new Date().toISOString() }),
    }),

  // -- queue ----------------------------------------------------------------
  queue: () => request<QueueItem[]>("/api/queue"),

  enqueue: (episode_id: number, position?: number) =>
    request<QueueItem[]>("/api/queue", {
      method: "POST",
      body: JSON.stringify({ episode_id, position }),
    }),

  dequeue: (episode_id: number) =>
    request<void>(`/api/queue/${episode_id}`, { method: "DELETE" }),

  reorderQueue: (episode_ids: number[]) =>
    request<QueueItem[]>("/api/queue/order", {
      method: "PUT",
      body: JSON.stringify({ episode_ids }),
    }),

  // -- settings and admin -----------------------------------------------------
  settings: () => request<AppSettings>("/api/settings"),

  storage: () => request<Storage>("/api/storage"),

  stats: () => request<Stats>("/api/stats"),

  // -- home-screen badge --------------------------------------------------------
  badge: () => request<{ count: number }>("/api/badge"),

  markInboxSeen: () =>
    request<{ count: number }>("/api/badge/seen", { method: "POST" }),

  // -- bookmarks ---------------------------------------------------------------
  bookmarks: (episodeId?: number) =>
    request<Bookmark[]>(`/api/bookmarks${episodeId ? `?episode_id=${episodeId}` : ""}`),

  addBookmark: (body: {
    episode_id: number;
    position_seconds: number;
    note?: string;
    audio_version?: "o" | "p";
  }) =>
    request<Bookmark>("/api/bookmarks", { method: "POST", body: JSON.stringify(body) }),

  updateBookmark: (id: number, note: string | null) =>
    request<Bookmark>(`/api/bookmarks/${id}`, { method: "PATCH", body: JSON.stringify({ note }) }),

  deleteBookmark: (id: number) =>
    request<void>(`/api/bookmarks/${id}`, { method: "DELETE" }),

  // -- discovery ---------------------------------------------------------------
  trending: (category?: string) => {
    const query = new URLSearchParams();
    if (category) query.set("category", category);
    // Trending is global by default, and globally most podcasts are not in a language you
    // read -- the unfiltered list comes back a third Russian, German and French. Sending
    // what this device actually reads beats a fixed country: it follows the person.
    const languages = preferredLanguages();
    if (languages) query.set("lang", languages);
    const suffix = query.toString();
    return request<SearchResult[]>(`/api/search/trending${suffix ? `?${suffix}` : ""}`);
  },

  categories: () => request<string[]>("/api/search/categories"),

  // -- push notifications ------------------------------------------------------
  pushConfig: () => request<PushConfig>("/api/push/config"),

  pushSubscribe: (body: { endpoint: string; p256dh: string; auth: string; label?: string }) =>
    request<{ id: number }>("/api/push", { method: "POST", body: JSON.stringify(body) }),

  pushUnsubscribe: (endpoint?: string) =>
    request<void>(`/api/push${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ""}`, {
      method: "DELETE",
    }),

  pushTest: () => request<PushConfig>("/api/push/test", { method: "POST" }),

  updateSettings: (body: Partial<AppSettings> & { clear_download_dir_max_bytes?: boolean }) =>
    request<AppSettings>("/api/settings", { method: "PUT", body: JSON.stringify(body) }),

  importOpml: (xml: string) =>
    request<OpmlImportResult>("/api/opml/import", {
      method: "POST",
      headers: { "content-type": "text/xml" },
      body: xml,
    }),

  opmlExportUrl: "/api/opml/export",
};
