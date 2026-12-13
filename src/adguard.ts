/**
 * The few AdGuard Home endpoints the app calls (https://github.com/AdguardTeam/AdGuardHome/tree/master/openapi):
 *
 *   GET  /control/status       protection on/off and the time left on a pause
 *   GET  /control/stats        query and block counters for the stats period
 *   GET  /control/stats/config how much history the statistics keep
 *   POST /control/protection   turn protection on, off, or off for a while (v0.107.27+)
 *
 * /control/stats also carries the top-100 domain and client lists, which the app does not need and
 * which would take a large part of the heap as parsed objects. Its numbers are read straight out
 * of the text instead, and the text is dropped right after.
 *
 * Basic auth failures count towards AdGuard Home's per-IP login lockout, and requests during the
 * lockout are refused with 401 too, so the caller must not keep retrying after a 401.
 */

const TIMEOUT_MS = 10_000;
/** Larger stats answers are not scanned: the Bar's heap would not hold them anyway. */
const MAX_STATS_CHARS = 96 * 1024;

export interface Status {
  protection: boolean;
  /** ms left on a timed pause, 0 when protection is on or off until turned on. */
  pausedMs: number;
  version: string;
  /** False while AdGuard Home's DNS server is not running: nothing is filtered then. */
  running: boolean;
}

export interface Stats {
  queries: number;
  blocked: number;
  /** Safe browsing hits: malware and phishing. */
  threats: number;
  /** Parental control hits. */
  adult: number;
  /** Safe search enforced on a search engine. */
  safeSearch: number;
  /** Average processing time, in ms. */
  avgMs: number;
  /** The most blocked domain, "" when nothing was blocked. */
  topBlocked: string;
  topBlockedCount: number;
  /** The upstream that answered most queries, "" when unknown (older servers). */
  topUpstream: string;
  topUpstreamCount: number;
  /** That upstream's average response time in ms, 0 when unknown. */
  topUpstreamMs: number;
  /** The busiest client, "" when unknown. */
  topClient: string;
}

/** Error with the HTTP status, so the caller can tell a wrong password from a dead server. */
export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** UTF-8 bytes of `text`; the runtime has no TextEncoder. */
function utf8(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d < 0xe000) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

/** Base64 of the UTF-8 of `text`; the runtime has no btoa. */
export function base64(text: string): string {
  const bytes = utf8(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64[n & 63] : "=";
  }
  return out;
}

/** "192.168.1.2:3000" -> "http://192.168.1.2:3000"; trailing slashes go. "" stays "". */
export function baseUrl(value: string): string {
  const v = value.trim().replace(/\/+$/, "");
  if (v === "") return "";
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
}

function num(text: string, key: string): number {
  const m = new RegExp(`"${key}"\\s*:\\s*(-?[0-9.eE+-]+)`).exec(text);
  const n = m ? Number(m[1]) : 0;
  return Number.isFinite(n) ? n : 0;
}

/** First entry of a `"key":[{"name":count},...]` top list. */
function top(text: string, key: string): [string, number] {
  const m = new RegExp(`"${key}"\\s*:\\s*\\[\\s*\\{\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*:\\s*([0-9]+)`).exec(text);
  return m ? [m[1], Number(m[2])] : ["", 0];
}

/** The value of `name` in a `"key":[{"name":value},...]` list, 0 when absent. */
function entry(text: string, key: string, name: string): number {
  const start = text.indexOf(`"${key}"`);
  if (start < 0 || name === "") return 0;
  const end = text.indexOf("]", start);
  const list = text.slice(start, end < 0 ? text.length : end);
  const at = list.indexOf(`"${name}"`);
  if (at < 0) return 0;
  const m = /^"(?:[^"\\]|\\.)*"\s*:\s*(-?[0-9.eE+-]+)/.exec(list.slice(at));
  const n = m ? Number(m[1]) : 0;
  return Number.isFinite(n) ? n : 0;
}

export class AdGuard {
  private readonly base: string;
  private readonly headers: Record<string, string>;
  /** False once the server refused the `recent` period: see stats(). */
  recentOk = true;

  constructor(url: string, username: string, password: string) {
    this.base = baseUrl(url);
    this.headers = username !== "" || password !== ""
      ? { Authorization: `Basic ${base64(`${username}:${password}`)}` }
      : {};
  }

  private async request(method: string, path: string, body?: unknown): Promise<string> {
    const init: RequestInit = { method, headers: { ...this.headers } };
    if (body !== undefined) {
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${path}: timed out`)), TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([fetch(this.base + path, init), timeout]);
      const text = await response.text();
      if (!response.ok) throw new HttpError(`${path}: HTTP ${response.status}`, response.status);
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  async status(): Promise<Status> {
    const data = JSON.parse(await this.request("GET", "/control/status")) as {
      protection_enabled?: boolean;
      protection_disabled_duration?: number;
      version?: string;
      running?: boolean;
    };
    return {
      protection: data.protection_enabled !== false,
      pausedMs: data.protection_enabled === false ? Math.max(0, data.protection_disabled_duration ?? 0) : 0,
      version: typeof data.version === "string" ? data.version : "",
      running: data.running !== false,
    };
  }

  /**
   * How many hours of statistics AdGuard Home keeps, or null when it does not say: statistics
   * off, or a server without this endpoint. A refused login is still thrown.
   */
  async statsKeptHours(): Promise<number | null> {
    let data: { enabled?: boolean; interval?: number };
    try {
      data = JSON.parse(await this.request("GET", "/control/stats/config")) as typeof data;
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) throw err;
      return null;
    }
    const hours = typeof data.interval === "number" ? Math.floor(data.interval / 3_600_000) : 0;
    return data.enabled !== false && hours >= 1 ? hours : null;
  }

  /**
   * Counters for the last `hours` (the `recent` parameter, v0.107.72+), or for AdGuard Home's own
   * statistics period when 0. Older servers ignore `recent`; a period longer than the server keeps
   * is refused with 400, and then the server's own period is used from there on.
   */
  async stats(hours = 0): Promise<Stats> {
    let text: string;
    if (hours > 0 && this.recentOk) {
      try {
        text = await this.request("GET", `/control/stats?recent=${hours * 3_600_000}`);
      } catch (err) {
        if (!(err instanceof HttpError) || err.status !== 400) throw err;
        this.recentOk = false;
        text = await this.request("GET", "/control/stats");
      }
    } else {
      text = await this.request("GET", "/control/stats");
    }
    if (text.length > MAX_STATS_CHARS) throw new Error("/control/stats: answer too large");
    const [topBlocked, topBlockedCount] = top(text, "top_blocked_domains");
    const [topClient] = top(text, "top_clients");
    // The most used upstream, and its time from the other list: that one is sorted by time.
    const [topUpstream, topUpstreamCount] = top(text, "top_upstreams_responses");
    const threats = num(text, "num_replaced_safebrowsing");
    const adult = num(text, "num_replaced_parental");
    const safeSearch = num(text, "num_replaced_safesearch");
    return {
      queries: num(text, "num_dns_queries"),
      // Safe browsing, parental control and safe search replacements count as blocked, as in the
      // AdGuard Home dashboard.
      blocked: num(text, "num_blocked_filtering") + threats + adult + safeSearch,
      threats,
      adult,
      safeSearch,
      avgMs: num(text, "avg_processing_time") * 1000,
      topBlocked,
      topBlockedCount,
      topClient,
      topUpstream,
      topUpstreamCount,
      topUpstreamMs: entry(text, "top_upstreams_avg_time", topUpstream) * 1000,
    };
  }

  /** Turns protection on, or off: for `durationMs`, or until turned on again when 0. */
  async setProtection(enabled: boolean, durationMs = 0): Promise<void> {
    await this.request("POST", "/control/protection", enabled || durationMs <= 0
      ? { enabled }
      : { enabled, duration: durationMs });
  }
}
