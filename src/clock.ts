/**
 * Virtual time: a queue of things due to happen, taken in order of when.
 *
 * A run with timers in it (spanning tree) needs a frame that lands at 10 ms, a
 * hello at 2 s and a forward delay at 15 s to come out in that order, whatever
 * the animation speed and whether or not anything is drawn. Times are virtual
 * milliseconds; nothing here knows about wall time, frames or devices.
 * See docs/src/scheduler.md.
 */

export interface QueuedEvent<T> { readonly at: number; readonly priority: number; readonly serial: number; readonly item: T }

/** Due time, then priority (lower first), then the order they were scheduled in. */
function before<T>(a: QueuedEvent<T>, b: QueuedEvent<T>): boolean {
  if (a.at !== b.at) return a.at < b.at;
  if (a.priority !== b.priority) return a.priority < b.priority;
  return a.serial < b.serial;
}

export class EventQueue<T> {
  /** The time of the event taken last. Only `take` and `advance` move it, and never back. */
  now: number;
  private heap: QueuedEvent<T>[] = [];
  private serial = 0;

  constructor(start = 0) { this.now = start; }

  get size(): number { return this.heap.length; }

  /** Queue `item` for `at`. An event cannot be due before the present. */
  schedule(at: number, priority: number, item: T): void {
    if (!(at >= this.now)) throw new Error(`event due at ${at} ms, but it is already ${this.now} ms`);
    const heap = this.heap, event = { at, priority, serial: this.serial++, item };
    let i = heap.length;
    heap.push(event);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(event, heap[parent])) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = event;
  }

  /** Move on to `at`, but not past anything still due. */
  advance(at: number): void { this.now = Math.max(this.now, Math.min(at, this.nextTime() ?? at)); }

  /** When the next event is due, or null when nothing is queued. */
  nextTime(): number | null { return this.heap.length ? this.heap[0].at : null; }

  /** Take the next event and move the clock to it. */
  take(): QueuedEvent<T> | null {
    const heap = this.heap;
    if (!heap.length) return null;
    const first = heap[0], last = heap.pop()!;
    if (heap.length) {
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= heap.length) break;
        if (child + 1 < heap.length && before(heap[child + 1], heap[child])) child++;
        if (!before(heap[child], last)) break;
        heap[i] = heap[child];
        i = child;
      }
      heap[i] = last;
    }
    this.now = first.at;
    return first;
  }
}
