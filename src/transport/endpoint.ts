/**
 * A device's TCP connections: which one a segment belongs to, and what a
 * listener does with an opening SYN. Pure, like tcp.ts: the caller says which
 * ports listen and hands in the addresses as seen at this device.
 * See docs/src/tcp.md.
 */
import { accept, has, isOpen, receive, resetFor } from "./tcp";
import type { Address, Connection, Reaction, Segment } from "./tcp";

export const MAX_CONNECTIONS = 64;   // live connections on one device
export const BACKLOG = 16;           // half-open children waiting on one port

/** `run` numbers the run it belongs to, so that no connection of another run has the same id. */
export interface Endpoint { device: string; name: string; run: number; serial: number; connections: Connection[] }

export const newEndpoint = (device: string, name: string, run = 0): Endpoint => ({ device, name, run, serial: 0, connections: [] });
export const nextId = (e: Endpoint): string => `${e.device}#${e.run}.${++e.serial}`;

const same = (a: Address, b: Address) => a.port === b.port && a.ip === b.ip;

export function find(e: Endpoint, local: Address, remote: Address): Connection | undefined {
  return e.connections.find(c => isOpen(c) && same(c.local, local) && same(c.remote, remote));
}

export interface Listening {
  listens(port: number): boolean;
  iss(): number;
}

export type Delivery =
  | { to: "connection"; connection: Connection }
  | { to: "new"; connection: Connection }                      // a listener made this child for a SYN
  | { to: "nobody"; why: "closed" | "unknown" | "full"; reset: Segment | null };

/** Hand a segment to the connection it belongs to; only a SYN to a listening port makes a new one. */
export function deliver(e: Endpoint, local: Address, remote: Address, s: Segment, now: number, on: Listening, out: Reaction): Delivery {
  const existing = find(e, local, remote);
  // A connection resting in TIME-WAIT gives way once its time is up.
  if (existing && !(existing.quietUntil != null && now >= existing.quietUntil)) {
    receive(existing, s, now, out);
    return { to: "connection", connection: existing };
  }
  if (existing) e.connections = e.connections.filter(c => c !== existing);
  if (s.flags !== "syn") return { to: "nobody", why: "unknown", reset: has(s.flags, "rst") ? null : resetFor(s) };
  if (!on.listens(local.port)) return { to: "nobody", why: "closed", reset: resetFor(s) };
  const live = e.connections.filter(isOpen);
  if (live.length >= MAX_CONNECTIONS || live.filter(c => c.state === "SYN-RECEIVED" && c.local.port === local.port).length >= BACKLOG) {
    return { to: "nobody", why: "full", reset: null };         // dropped: the client will ask again
  }
  const connection = accept(nextId(e), local, remote, on.iss(), s);
  e.connections.push(connection);
  return { to: "new", connection };
}
