import { device } from "@shared/device";
import { loadValues, type SettingsValues } from "@shared/settings";
import manifest from "./appmeta/manifest.json";
import { AdGuard, HttpError, type Stats, type Status } from "./adguard";
import { AMBER, GREEN, RED, STAT, ascii, host, ms, percent, statPage, count, message, page, remaining, type Shield } from "./frames";
import { Screen, type Element } from "./screen";

/** The name the app draws under; the device clears elements by this id. */
const APP = manifest.id;

/** The screen is recomputed this often; only changed elements are sent. */
const TICK_MS = 1000;
const MAX_BACKOFF_MS = 5 * 60_000;
/** While the Bar joins Wi-Fi, its status is read this often; AdGuard Home is not asked until it is connected. */
const CONNECTING_RETRY_MS = 5000;
/** Without Wi-Fi, its status is read this rarely. */
const OFFLINE_RETRY_MS = 30_000;
/** After the wheel or OK is used, pages stop rotating for this long. */
const MANUAL_HOLD_MS = 30_000;
/** How long a confirmation stays on screen. */
const FLASH_MS = 2500;
/** The pause picker closes by itself after this long without input. */
const PICKER_MS = 10_000;

/** What the picker offers, in wheel order; `id` is the stored value of the "Default pause" setting, and 0 ms turns protection off until START is pressed. */
const PAUSES = [
  { id: "30s", label: "30 sec", ms: 30_000 },
  { id: "1m", label: "1 min", ms: 60_000 },
  { id: "10m", label: "10 min", ms: 10 * 60_000 },
  { id: "1h", label: "1 h", ms: 60 * 60_000 },
  { id: "24h", label: "24 h", ms: 24 * 60 * 60_000 },
  { id: "off", label: "Turn off", ms: 0 },
] as const;
type Pause = (typeof PAUSES)[number];
/** The "10 min" entry: where the picker opens without a stored choice. */
const DEFAULT_PAUSE = 2;

/** The "Stats period" choices, in hours; 0 uses AdGuard Home's own statistics period. */
const PERIODS: Record<string, number> = { "24h": 24, "7d": 168, "30d": 720, "90d": 2160, server: 0 };
/** Draw priorities: below a BUSY session's 90, so the stats give way to it, or level with it, so they stay on screen. */
const GIVE_WAY_PRIORITY = 50;
const STAY_PRIORITY = 90;

const PAGES = ["status", "queries", "blocked", "threats", "adult", "safesearch", "top", "latency", "upstream", "client"] as const;
type Page = (typeof PAGES)[number];

interface Config {
  url: string;
  username: string;
  password: string;
  pollMs: number;
  /** Stats lookback in hours; 0 uses AdGuard Home's own statistics period. */
  hours: number;
  rotateMs: number;
  /** The entry of PAUSES the picker opens on. */
  pauseIndex: number;
  controls: boolean;
  priority: number;
}

/** A wrong login does not fix itself, and every retry extends AdGuard Home's lockout. */
function authFailed(err: unknown): boolean {
  return err instanceof HttpError && (err.status === 401 || err.status === 403);
}

const report = (err: unknown) => console.error(`adguardhome: ${err instanceof Error ? err.message : String(err)}`);

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function pauseIndex(value: unknown): number {
  const i = PAUSES.findIndex((p) => p.id === value);
  return i >= 0 ? i : DEFAULT_PAUSE;
}

function hoursOf(value: unknown): number {
  const hours = typeof value === "string" ? PERIODS[value] : undefined;
  // Not `in`: a stored "toString" must not reach Object.prototype.
  return typeof hours === "number" ? hours : PERIODS["24h"];
}

function config(values: SettingsValues | null): Config {
  const v = values ?? {};
  return {
    url: str(v.url),
    username: str(v.username),
    // Passwords may start or end with spaces.
    password: typeof v.password === "string" ? v.password : "",
    pollMs: int(v.poll, 30, 10, 600) * 1000,
    hours: hoursOf(v.period),
    rotateMs: int(v.rotate, 8, 0, 120) * 1000,
    pauseIndex: pauseIndex(v.default_pause),
    controls: bool(v.controls, true),
    priority: v.priority === "stay" ? STAY_PRIORITY : GIVE_WAY_PRIORITY,
  };
}

/** A short reason for a failed AdGuard Home request, for the screen. */
function reason(err: unknown): string {
  if (err instanceof HttpError) {
    // 401 also while AdGuard Home locks the Bar's IP out after failed logins.
    if (err.status === 401 || err.status === 403) return "Login refused";
    if (err.status === 404) return "Not AdGuard Home?";
    return `HTTP ${err.status}`;
  }
  const text = err instanceof Error ? err.message : String(err);
  if (/timed out/.test(text)) return "Timed out";
  if (/too large/.test(text)) return "Stats too large";
  return "Unreachable";
}

type Link = "connected" | "connecting" | "offline";

/** The Bar's Wi-Fi as far as fetching goes; a Bar that cannot tell counts as connected and just backs off. */
async function wifiLink(): Promise<Link> {
  try {
    const { state } = await device.WifiStatusGet();
    if (state === "connecting" || state === "reconnecting") return "connecting";
    if (state === "disconnected" || state === "disconnecting") return "offline";
    return "connected";
  } catch {
    return "connected";
  }
}

/** 24 -> "24H", 168 -> "7D". */
function period(hours: number): string {
  return hours % 24 === 0 && hours > 24 ? `${hours / 24}D` : `${hours}H`;
}

/**
 * Entry point, called at the end of the file: the device runs this script from top to bottom and starts nothing by itself.
 *
 * While running, the app is kept alive by the redraw tick, the poll timer (or the poll in
 * flight), and the input listener. BACK releases all of them; a request already sent settles on
 * its own.
 */
function main(): void {
  const screen = new Screen(APP);
  let cfg: Config | null = null;
  let client: AdGuard | null = null;

  let status: Status | null = null;
  /** Date.now() when `status` arrived, to count a pause down between polls. */
  let statusAt = 0;
  let stats: Stats | null = null;
  /** Hours of statistics AdGuard Home keeps: undefined until asked, null when it did not say. */
  let keptHours: number | null | undefined;
  /** Why the last poll failed, shown until one succeeds. */
  let problem: string | null = null;
  let notice = "Loading...";

  let pageIndex = 0;
  let pageSince = Date.now();
  let manualUntil = 0;
  let flash: { title: string; text: string; shield: Shield; until: number } | null = null;

  /** The pause picker while it is open: the entry of PAUSES on screen, and when it closes unused. */
  let picker: { index: number; until: number } | null = null;

  let failures = 0;
  let polling = false;
  /** A poll was asked for while one was running: run another right after. */
  let pollAgain = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let toggling = false;
  /** AdGuard Home refused the login: nothing more is sent to it. */
  let locked = false;
  let quitting = false;
  let tick: ReturnType<typeof setInterval> | null = null;

  const pausedLeft = (now: number) => (status && !status.protection && status.pausedMs > 0
    ? Math.max(0, status.pausedMs - (now - statusAt))
    : 0);

  const shieldOf = (now: number): Shield => {
    if (!status || problem !== null) return "unknown";
    if (!status.running) return "off";
    if (status.protection) return "on";
    return pausedLeft(now) > 0 ? "paused" : "off";
  };

  /** A count with its share of all queries, or "-" before the first stats arrive. */
  const stat = (shield: Shield, label: string, n: number | null, color: string): Element[] =>
    (n !== null && stats ? statPage(shield, label, n, stats.queries, color) : page(shield, label, "-", undefined, color));

  /** The period asked of AdGuard Home: the chosen one, cut to what the server keeps; 0 for its own. */
  const countedHours = (chosen: number) => (chosen > 0 && keptHours ? Math.min(chosen, keptHours) : chosen);

  const pageFrame = (name: Page, now: number): Element[] => {
    const shield = shieldOf(now);
    const s = stats;
    const hours = cfg ? countedHours(cfg.hours) : 0;
    // AdGuard Home's own period is known from its settings; a chosen one only once the server took `recent`.
    const own = !cfg || cfg.hours === 0 || !client?.recentOk;
    const span = own ? (keptHours ? ` ${period(keptHours)}` : "") : ` ${period(hours)}`;
    switch (name) {
      case "status": {
        // The other pages keep the last numbers, under a grey shield.
        if (problem !== null) return page(shield, "LAST DATA KEPT", problem);
        if (status && !status.running) return page(shield, "ADGUARD HOME", "DNS stopped", RED);
        if (shield === "on") return page(shield, "ADGUARD HOME", "Protected", GREEN);
        if (shield === "paused") return page(shield, "PAUSED", remaining(pausedLeft(now)), AMBER);
        return page(shield, "ADGUARD HOME", "Disabled", RED);
      }
      case "queries":
        return page(shield, `QUERIES${span}`, s ? count(s.queries) : "-");
      case "blocked":
        return stat(shield, `BLOCKED${span}`, s && s.blocked, STAT.blocked);
      case "threats":
        return stat(shield, `THREATS${span}`, s && s.threats, STAT.threats);
      case "adult":
        return stat(shield, `ADULT${span}`, s && s.adult, STAT.adult);
      case "safesearch":
        // "SAFE SEARCH" with the period would run off the screen.
        return stat(shield, `SAFESEARCH${span}`, s && s.safeSearch, STAT.safeSearch);
      case "top":
        return page(shield, "TOP BLOCKED", s && s.topBlocked !== "" ? ascii(s.topBlocked) : "none", undefined, STAT.blocked);
      case "latency":
        return page(shield, "AVG RESPONSE", s ? ms(s.avgMs) : "-");
      case "upstream": {
        // The label carries the upstream's own response time; the value its host and share.
        if (!s || s.topUpstream === "") return page(shield, "TOP UPSTREAM", s ? "none" : "-");
        const time = s.topUpstreamMs > 0 ? ` ${ms(s.topUpstreamMs).replace(" ", "").toUpperCase()}` : "";
        return page(shield, `UPSTREAM${time}`, `${ascii(host(s.topUpstream))} ${percent(s.topUpstreamCount, s.queries)}`);
      }
      case "client":
        return page(shield, "TOP CLIENT", s && s.topClient !== "" ? ascii(s.topClient) : "none");
    }
  };

  /** Back to the page the picker covered, for its full time. */
  const closePicker = () => {
    picker = null;
    pageSince = Date.now();
  };

  const redraw = () => {
    if (quitting) return;
    const now = Date.now();
    if (flash && now >= flash.until) flash = null;
    if (flash) return screen.show(message(flash.shield, flash.title, flash.text));
    if (!cfg) return screen.show(message("unknown", "ADGUARD HOME", notice));
    if (cfg.url === "") return screen.show(message("unknown", "SET UP", "Set the URL in the app settings"));
    if (problem !== null && !status) return screen.show(message("unknown", "ADGUARD HOME", problem));
    if (!status) return screen.show(message("unknown", "ADGUARD HOME", notice));
    // A timed pause that ran out: AdGuard Home has turned protection back on by now.
    if (!status.protection && status.pausedMs > 0 && pausedLeft(now) === 0) schedule(1500);
    // Nothing left to pause when protection went off elsewhere meanwhile.
    if (picker && (now >= picker.until || !status.protection)) closePicker();
    if (picker) {
      const { label, ms: length } = PAUSES[picker.index];
      return screen.show(page(shieldOf(now), length > 0 ? "PAUSE FOR" : "PROTECTION", label, length > 0 ? AMBER : RED));
    }
    if (cfg.rotateMs > 0 && now >= manualUntil && now - pageSince >= cfg.rotateMs) {
      pageIndex = (pageIndex + 1) % PAGES.length;
      pageSince = now;
    }
    screen.show(pageFrame(PAGES[pageIndex], now));
  };

  /** Polls again in `ms`, unless a poll is due sooner already. */
  let dueAt = Infinity;
  const schedule = (ms: number) => {
    if (quitting || locked) return;
    const at = Date.now() + ms;
    if (pollTimer !== null && at >= dueAt) return;
    if (pollTimer !== null) clearTimeout(pollTimer);
    dueAt = at;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      dueAt = Infinity;
      void poll().catch(report);
    }, ms);
  };

  const poll = async (): Promise<void> => {
    const c = cfg;
    if (quitting || !c || !client) return;
    if (polling) {
      pollAgain = true;
      return;
    }
    polling = true;
    try {
      const link = await wifiLink();
      if (quitting) return;
      if (link !== "connected") {
        problem = link === "connecting" ? "Wi-Fi connecting" : "Wi-Fi offline";
        schedule(link === "connecting" ? CONNECTING_RETRY_MS : OFFLINE_RETRY_MS);
        return;
      }
      try {
        const nextStatus = await client.status();
        // Asked once per run: AdGuard Home rejects a period longer than it keeps.
        if (keptHours === undefined) keptHours = await client.statsKeptHours();
        // Stats are the large answer: one at a time, never alongside the status.
        const nextStats = await client.stats(countedHours(c.hours));
        if (quitting) return;
        status = nextStatus;
        statusAt = Date.now();
        stats = nextStats;
        problem = null;
        failures = 0;
        let wait = c.pollMs;
        // Catch the end of a pause on time rather than up to a poll later.
        if (!status.protection && status.pausedMs > 0) wait = Math.min(wait, status.pausedMs + 1500);
        schedule(wait);
      } catch (err) {
        if (quitting) return;
        const next = reason(err);
        if (next !== problem) report(err);
        problem = next;
        // Polling stops until the app is started again, with fixed settings.
        if (authFailed(err)) {
          locked = true;
          return;
        }
        schedule(Math.min(c.pollMs * 2 ** failures, MAX_BACKOFF_MS));
        failures++;
      }
    } finally {
      polling = false;
      redraw();
      if (pollAgain && !quitting) {
        pollAgain = false;
        schedule(0);
      }
    }
  };

  const showFlash = (shield: Shield, title: string, text: string) => {
    flash = { shield, title, text, until: Date.now() + FLASH_MS };
    redraw();
  };

  /** START: open the pause picker, or turn protection back on. */
  const startPressed = () => {
    const c = cfg;
    if (!c || !client || toggling || locked) return;
    if (!c.controls) return showFlash("unknown", "CONTROLS OFF", "Enable them in settings");
    if (!status) return showFlash("unknown", "ADGUARD HOME", problem ?? "No status yet");
    if (!status.protection) return void setProtection(null).catch(report);
    flash = null;
    picker = { index: c.pauseIndex, until: Date.now() + PICKER_MS };
    redraw();
  };

  /** Pauses protection for `pause`, or turns it back on when null. */
  const setProtection = async (pause: Pause | null) => {
    if (!client || !status || toggling || locked) return;
    toggling = true;
    const enable = pause === null;
    const pausedMs = pause ? pause.ms : 0;
    try {
      await client.setProtection(enable, pausedMs);
      if (quitting) return;
      // Shown at once; the poll right after confirms it.
      status = { ...status, protection: enable, pausedMs };
      statusAt = Date.now();
      if (!pause) showFlash("on", "PROTECTION", "On");
      else if (pausedMs > 0) showFlash("paused", "PAUSED FOR", pause.label);
      else showFlash("off", "PROTECTION", "Off");
    } catch (err) {
      report(err);
      if (authFailed(err)) locked = true;
      if (!quitting) showFlash("unknown", "NOT CHANGED", reason(err));
    } finally {
      toggling = false;
      schedule(0);
    }
  };

  const start = async () => {
    const c = config(await loadValues(APP));
    if (quitting) return;
    cfg = c;
    screen.priority = c.priority;
    if (c.url !== "") {
      client = new AdGuard(c.url, c.username, c.password);
      await poll();
    }
    redraw();
  };

  // ------------------------------------------------------------ input and quitting

  const quit = () => {
    quitting = true;
    if (tick !== null) clearInterval(tick);
    tick = null;
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = null;
    void screen.close().catch(report);
    // Not detached from inside the handler itself: with nothing else left the unbind stops the app on the spot, while this handler is still running.
    setTimeout(unbind, 0);
  };

  const turn = (delta: number) => {
    pageIndex = (pageIndex + delta + PAGES.length) % PAGES.length;
    pageSince = Date.now();
    manualUntil = pageSince + MANUAL_HOLD_MS;
    flash = null;
    redraw();
  };

  /** Input while the picker is open. */
  const pick = (open: { index: number; until: number }, event: BusyInputEvent) => {
    if (event.key === "encoder") {
      open.index = (open.index + event.delta + PAUSES.length) % PAUSES.length;
      open.until = Date.now() + PICKER_MS;
      return redraw();
    }
    if (event.action !== "short") return;
    closePicker();
    if (event.key !== "back") void setProtection(PAUSES[open.index]).catch(report);
    redraw();
  };

  const unbind = listen("input", (event) => {
    if (quitting) return;
    if (picker && !flash) return pick(picker, event);
    if (event.key === "encoder") return turn(event.delta);
    if (event.action !== "short") return;
    if (event.key === "back") {
      if (flash) {
        flash = null;
        return redraw();
      }
      return quit();
    }
    if (event.key === "ok") return turn(1);
    if (event.key === "start") startPressed();
  });

  tick = setInterval(redraw, TICK_MS);
  redraw();
  void start().catch((err: unknown) => {
    report(err);
    notice = "Error, see log";
    redraw();
  });
}

main();
