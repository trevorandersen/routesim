/**
 * The clock of an ordinary run that has timers in it (TCP): what is due when,
 * and where the animation has got to. The run owns it, and it ends with the
 * run. See docs/src/scheduler.md.
 *
 * Two times: `queue.now` is when the last thing happened; `shown` is the moment
 * being drawn, which moves smoothly from one to the next. Only the first decides
 * anything, so an animated, a stepped and a headless run agree.
 */
import { EventQueue } from "./clock";
import type { ActiveTransit } from "./types";

/** One way across a link that has no latency of its own set. */
export const DEFAULT_LATENCY_MS = 10;
export const linkDelay = (link: { latency?: number } | null | undefined): number => {
  const ms = Number(link?.latency);
  return ms > 0 ? ms : DEFAULT_LATENCY_MS;
};

export type Due =
  | { kind: "lands"; transit: ActiveTransit }
  | { kind: "timer"; device: string; connection: string; revision: number };

/** A wire carries one frame at a time each way: the next one starts this much later. */
export const FRAME_GAP_MS = 2;

/** The slowest a link may look: this many times a 10 ms one. */
const SLOWEST = 20;

export class RunClock {
  readonly queue = new EventQueue<Due>();
  /** When something last happened: `now` also passes timers that had nothing left to do. */
  last = 0;
  shown = 0;
  hold = 0;
  private wall: number | null = null;
  private free = new Map<string, number>();   // when each direction of each wire is free again

  get now(): number { return this.queue.now; }

  /** At equal times what lands comes before what expires. */
  lands(transit: ActiveTransit, delay: number): void {
    const wire = `${transit.linkId} ${transit.fromDeviceId}`, sent = Math.max(this.now, this.free.get(wire) ?? 0);
    this.free.set(wire, sent + FRAME_GAP_MS);
    transit.due = { sent, lands: sent + delay };
    this.queue.schedule(transit.due.lands, 0, { kind: "lands", transit });
  }
  expires(at: number, timer: { device: string; connection: string; revision: number }): void {
    this.queue.schedule(at, 1, { kind: "timer", ...timer });
  }

  /** Something is about to be sent of somebody's own accord: at the moment shown, or, with nothing in flight, at the last one there was. */
  resume(moving: boolean): void {
    if (moving) this.queue.advance(Math.floor(this.shown));
    else { this.shown = this.now; this.hold = 0; this.rest(); }
  }

  /** After a pause the animation goes on from where it stopped. */
  rest(): void { this.wall = null; }

  /** The real time since the last frame, never more than one hop's worth (a hidden tab draws none for a while). */
  elapsed(wall: number, speed: number): number {
    const passed = this.wall == null ? 0 : Math.min(wall - this.wall, speed);
    this.wall = wall;
    return passed;
  }

  /** Move the shown time on: a 10 ms link takes one `speed` to cross, a slower one longer, within reason. */
  run(elapsed: number, speed: number, transits: readonly ActiveTransit[]): void {
    let longest = 0;
    for (const t of transits) if (t.due) longest = Math.max(longest, t.due.lands - t.due.sent);
    this.shown += elapsed * Math.max(DEFAULT_LATENCY_MS, longest / SLOWEST) / speed;
  }

  place(transits: readonly ActiveTransit[]): void {
    for (const t of transits) if (t.due) t.progress = Math.min(1, Math.max(0, (this.shown - t.due.sent) / (t.due.lands - t.due.sent)));
  }
}
