/**
 * Draws frames on the Bar. Only elements that changed are sent and only ids that went away are
 * cleared; at most one request is in flight, and a frame that arrives meanwhile replaces any
 * other waiting one.
 *
 * Another app drawing at the same priority replaces everything on screen, and a BUSY session
 * (priority 90) refuses draws while it runs, and the API does not say when either ends. So every
 * REFRESH_MS the whole frame is sent again, and the screen comes back by itself afterwards.
 */

import type { DisplayDrawParams } from "@busy-app/busy-lib";
import { device } from "@shared/device";

export type Element = DisplayDrawParams["elements"][number];

/** Resend every element this often, even when nothing changed. */
const REFRESH_MS = 10_000;
/** After a failed draw, wait this long before trying again, doubling up to RETRY_MAX_MS. */
const RETRY_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** Past the 72 px of the screen. */
const OFF_SCREEN_X = 172;

export class Screen {
  /** What the Bar shows, by element id, as last sent. */
  private shown = new Map<string, string>();
  private waiting: Element[] | null = null;
  private busy = false;
  private retryAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private lastError = "";
  private closed = false;
  /** After a failed request the Bar's state is unknown: clear everything before the next draw. */
  private resync = false;
  /** When the whole frame is sent again. */
  private refreshAt = 0;

  /** A colour for the status LED to blink with the next draw. */
  private led: string | null = null;
  /** Draw priority, 1-100. A BUSY session is 90, built-in apps 10. */
  priority = 50;

  private readonly app: string;

  constructor(app: string) {
    this.app = app;
  }

  /** Shows exactly `elements`: changed ones are sent, missing ones cleared. `led` blinks the status LED once. */
  show(elements: Element[], led?: string): void {
    if (this.closed) return;
    this.waiting = elements;
    if (led) this.led = led;
    this.pump();
  }

  /** Removes everything this app drew, and draws nothing after. */
  async close(): Promise<void> {
    this.closed = true;
    this.waiting = null;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    await device.DisplayClear({ application_name: this.app });
  }

  private pump(): void {
    if (this.busy || this.waiting === null || this.closed) return;
    const now = Date.now();
    const wait = this.retryAt - now;
    if (wait > 0) {
      // A frame waits for the retry; the timer is the only one, and ends with close().
      this.retryTimer ??= setTimeout(() => {
        this.retryTimer = null;
        this.pump();
      }, wait);
      return;
    }
    const elements = this.waiting;
    this.waiting = null;
    const refresh = now >= this.refreshAt;
    const next = new Map<string, string>();
    const changed: Element[] = [];
    for (const element of elements) {
      const json = JSON.stringify(element);
      next.set(element.id, json);
      if (refresh || this.shown.get(element.id) !== json) changed.push(element);
    }
    // A blink needs a draw to go with, even when nothing on screen changed.
    const led = this.led;
    this.led = null;
    if (led && changed.length === 0 && elements.length > 0) changed.push(elements[0]);
    const removed: string[] = [];
    // Removed elements move off screen in the same draw: the clear is a second request, and the old
    // frame would show through the new one until it is answered.
    const hidden: Element[] = [];
    this.shown.forEach((json, id) => {
      if (next.has(id)) return;
      removed.push(id);
      hidden.push({ ...(JSON.parse(json) as Element), x: OFF_SCREEN_X });
    });
    if (changed.length === 0 && removed.length === 0 && !this.resync) return;
    this.busy = true;
    // Draw first and clear after: with nothing of the app's on screen, even for a moment, the
    // Bar shows its own "Loading..." screen.
    const draw = () => (changed.length > 0 && !this.closed
      ? device.DisplayDraw({ application_name: this.app, priority: this.priority, elements: [...changed, ...hidden],
        ...(led ? { led_notification_color: led } : {}) })
      : Promise.resolve(null));
    const request = this.resync
      ? device.DisplayClear({ application_name: this.app }).then(draw)
      : draw().then(() => (removed.length > 0 && !this.closed
        ? device.DisplayClear({ application_name: this.app, element_ids: removed })
        : null));
    void request
      .then(() => {
        this.shown = next;
        this.resync = false;
        this.failures = 0;
        this.lastError = "";
        if (refresh) this.refreshAt = Date.now() + REFRESH_MS;
      })
      .catch((err: unknown) => {
        // Another app may hold the screen (a BUSY session refuses draws below 90): resend it all later.
        const message = err instanceof Error ? err.message : String(err);
        if (message !== this.lastError) console.error(`adguardhome: could not draw: ${message}`);
        this.lastError = message;
        this.shown.clear();
        this.resync = true;
        this.retryAt = Date.now() + Math.min(RETRY_MS * 2 ** this.failures, RETRY_MAX_MS);
        this.failures++;
        if (this.waiting === null) this.waiting = elements;
      })
      .then(() => {
        this.busy = false;
        this.pump();
      });
  }
}
