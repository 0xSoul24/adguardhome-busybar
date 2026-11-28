/**
 * Frames for the 72x16 front display:
 *
 *     [shield]  LABEL           <- tiny, grey
 *     [ 11px ]  value           <- normal, white (scrolls when too long)
 *
 * The shield's colour and mark carry the protection state on every page: green with a tick when
 * on, amber with pause bars while paused, red with a cross when off, grey when unknown.
 */

import { generateXpm2, textWidth } from "@busy-app/busy-lib";
import type { Element } from "./screen";

export const WHITE = "#FFFFFFFF";
export const GREY = "#8A8A8AFF";
export const GREEN = "#22DD55FF";
export const AMBER = "#FFB000FF";
export const RED = "#FF3030FF";

/**
 * The stats colours of AdGuard Home's dark theme (client_v2 `adg.css`, as used by the dashboard's
 * general statistics). The shield keeps its own, brighter status colours above.
 */
export const STAT = {
  /** `--red-50` (dark): ads blocked. */
  blocked: "#F67247FF",
  /** `--orange-50`: threats blocked. */
  threats: "#D58500FF",
  /** `--product-secondary-50`: adult websites blocked. */
  adult: "#A870B2FF",
  /** `--product-primary-50`: safe search used. */
  safeSearch: "#67B279FF",
} as const;

/** Where the text column starts, right of the shield. */
const TEXT_X = 14;
const TEXT_W = 72 - TEXT_X;
/** Scroll speed in pixels per minute: 25 px/s. */
const SCROLL_RATE = 1500;

export type Shield = "on" | "paused" | "off" | "unknown";

const SHAPE = [
  ".aaaaaaaaa.",
  "aaaaaaaaaaa",
  "aaaaaaaaaaa",
  "aaaaaaaaaaa",
  "aaaaaaaaaaa",
  "aaaaaaaaaaa",
  "aaaaaaaaaaa",
  "aaaaaaaaaaa",
  ".aaaaaaaaa.",
  "..aaaaaaa..",
  "...aaaaa...",
  "....aaa....",
  ".....a.....",
];

/** White marks laid over the shield, from row 3. */
const MARKS: Record<Shield, string[]> = {
  on: ["........w..", ".......w...", "..w...w....", "...w.w.....", "....w......"],
  paused: ["...ww.ww...", "...ww.ww...", "...ww.ww...", "...ww.ww...", "...ww.ww..."],
  off: ["...w...w...", "....w.w....", ".....w.....", "....w.w....", "...w...w..."],
  unknown: ["....www....", ".......w...", ".....ww....", "...........", ".....w....."],
};

const COLORS: Record<Shield, string> = { on: GREEN, paused: AMBER, off: RED, unknown: GREY };

const icons = new Map<Shield, string>();

function icon(state: Shield): string {
  let data = icons.get(state);
  if (data === undefined) {
    const mark = MARKS[state];
    const grid = SHAPE.map((row, y) => {
      const over = mark[y - 3];
      if (over === undefined) return row;
      let out = "";
      for (let x = 0; x < row.length; x++) out += over[x] === "w" && row[x] === "a" ? "w" : row[x];
      return out;
    });
    data = generateXpm2({ palette: { ".": "none", a: COLORS[state].slice(0, 7), w: "#FFFFFF" }, grid });
    icons.set(state, data);
  }
  return data;
}

/** One page: the shield, a label and a value. */
export function page(state: Shield, label: string, value: string, valueColor = WHITE, labelColor = GREY): Element[] {
  return [
    { id: "shield", type: "xpmbitmap", x: 0, y: 2, data: icon(state) },
    { id: "label", type: "text", text: label || " ", x: TEXT_X, y: 0, align: "top_left", font: "tiny", color: labelColor },
    {
      id: "value", type: "text", text: value || " ", x: TEXT_X, y: 16, align: "bottom_left", font: "normal",
      color: valueColor, width: TEXT_W, scroll_rate: SCROLL_RATE, scroll_start_delay: 1000, scroll_repeat_delay: 1500,
    },
  ];
}

/** A one-line message beside the shield, for setup hints and errors. */
export function message(state: Shield, title: string, detail: string): Element[] {
  return page(state, title, detail, state === "unknown" ? WHITE : COLORS[state]);
}

/** 1234 -> "1,234", 12345678 -> "12.3M". */
export function count(n: number): string {
  const v = Math.round(n);
  if (v >= 10_000_000) return `${(v / 1_000_000).toFixed(v >= 100_000_000 ? 0 : 1)}M`;
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** 61145 -> "61.1K", 1234567 -> "1.23M": at most five characters. */
export function compact(n: number): string {
  const v = Math.round(n);
  if (v < 10_000) return count(v);
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 100_000 ? 1 : 0)}K`;
  return `${(v / 1_000_000).toFixed(v < 10_000_000 ? 2 : 1)}M`;
}

/**
 * A count page: the count in white, and the label and the share of all queries in the stat's
 * colour. "1,234 12%", or "61.1K 63%" when the exact count would not fit on the value
 * line; the last pixel column is left free, as text ending on it is clipped by the scroll box.
 * The line always fits, so the count and the share are two plain texts side by side.
 */
export function statPage(state: Shield, label: string, part: number, queries: number, color: string): Element[] {
  const share = percent(part, queries);
  let num = count(part);
  if (textWidth(`${num} ${share}`, "normal") >= TEXT_W) num = compact(part);
  const [shield, title] = page(state, label, num, WHITE, color);
  return [
    shield, title,
    { id: "value", type: "text", text: num, x: TEXT_X, y: 16, align: "bottom_left", font: "normal", color: WHITE },
    {
      id: "share", type: "text", text: share, x: TEXT_X + textWidth(`${num} `, "normal"), y: 16,
      align: "bottom_left", font: "normal", color,
    },
  ];
}

/** Share of `part` in `whole`, e.g. "12.3%". */
export function percent(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  const p = (part / whole) * 100;
  return `${p >= 10 ? p.toFixed(0) : p.toFixed(1)}%`;
}

/** "quic://dns.quad9.net:853" -> "dns.quad9.net", "https://dns.google/dns-query" -> "dns.google". */
export function host(upstream: string): string {
  return upstream
    .replace(/^[a-z0-9+.-]+:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/^\[([^\]]*)\](:\d+)?$/, "$1")
    .replace(/^([^:]*):\d+$/, "$1");
}

/** 4.2 -> "4.2 ms", 55 -> "55 ms". */
export function ms(v: number): string {
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ms`;
}

/** ms -> "4:05" or "1:02:03". */
export function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** Device fonts are printable ASCII only. */
export function ascii(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?");
}
