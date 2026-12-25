/**
 * What the `nc` in a shell does to a live run: opens a connection, sends a
 * typed line, says it has finished (Ctrl+D), or is killed (Ctrl+C). Each
 * returns the frames it puts on the wire, for the engine to send.
 *
 * Handlers never import engine.ts. See docs/src/netcat.md.
 */
import type { Device, EthernetFrame, Talk } from "../types";
import { getDevice } from "../devices";
import { octets } from "../transport/wire";
import { Netcat } from "../services/tcp-apps";
import { listenersOf, removeListener } from "../listeners";
import { sessionFor, state } from "../state";
import { endTalk, startTalk, talksIn, talksNow, tell } from "../talks";
import { dropLostConnections, giveUpOpening, noAddressFor, openConnection, withProgram } from "./tcp";
import { sendTyped } from "./udp";
import type { OutgoingFrame } from "./shared";

/** Start the conversation this run was made for, or (`joining`) one more in a run that is live already. */
export function openTalk(device: Device, ip: string, port: number, joining: { protocol: "tcp" | "udp"; srcPort: number } | null = null): EthernetFrame[] {
  const plan = state.simulation.tcp.plan;
  if ((joining?.protocol ?? plan.talk) === "tcp") return openConnection(device, ip, port, "live", joining?.srcPort);
  startTalk({ deviceId: device.id, protocol: "udp", port: joining?.srcPort ?? plan.srcPort!, peer: { ip, port }, listener: null, open: true });
  return [];
}

/** A line typed at an `nc`, with its newline: to its peer, or to every client of an `nc -l -k`. */
export function sendLine(device: Device, text: string): OutgoingFrame[] {
  const data = octets(`${text}\n`);
  return talksIn(device.id).filter(t => !t.finished).flatMap(t =>
    t.protocol === "udp" ? sendTyped(device, t, data) : onConnection(device, t, app => app.type(data)));
}

/** Ctrl+D: nothing more to send, and still listening. TCP says so with a FIN; UDP has no way to. */
export function finishInput(device: Device): OutgoingFrame[] {
  return talksIn(device.id).filter(t => !t.finished).flatMap(t => {
    t.finished = true;
    if (t.protocol === "tcp") return onConnection(device, t, app => app.finish());
    tell(t, "muted", "Nothing more will be sent. UDP has no way to say so: the other end is not told.");
    return [];
  });
}

/** Ctrl+C: the program is gone, and its port with it. The host closes its connections for it. */
export function hangUp(device: Device): OutgoingFrame[] {
  const talks = talksIn(device.id), session = sessionFor(device.id);
  const outgoing = talks.flatMap(t => {
    endTalk(t);
    if (t.protocol === "udp") return [];
    if (t.open) return onConnection(device, t, app => app.kill());
    giveUpOpening(t.connection!);
    return [];
  });
  for (const l of session ? listenersOf(device.id) : []) if (talks.some(t => t.listener === l)) removeListener(session!, l);
  return outgoing;
}

function onConnection(device: Device, talk: Talk, act: (app: Netcat) => void): OutgoingFrame[] {
  return withProgram(device, talk.connection!, app => { if (app instanceof Netcat) act(app); });
}

/** Nobody answered the ARP request these frames were waiting behind. */
export function noAnswer(device: Device, frames: EthernetFrame[]): void {
  for (const frame of frames) {
    const packet = frame.payload.type === "ipv4" ? frame.payload : null, body = packet?.payload;
    if (body?.type === "tcp") noAddressFor(device, body.note?.conn);
    if (body?.type !== "udp") continue;
    const talk = talksNow().find(t => t.protocol === "udp" && t.deviceId === device.id && t.port === body.srcPort && t.peer?.ip === packet!.dstIp);
    if (talk) endTalk(talk, "error", `nc: No route to host: nobody answered the ARP request for ${packet!.dstIp}, or for the way there`);
  }
}

/** Whether a device's change has cost it a connection, or its `nc`. */
export function dropWhatIsLost(): boolean {
  let lost = dropLostConnections();
  for (const talk of talksNow()) {
    const device = getDevice(talk.deviceId);
    if (talk.protocol === "tcp" || (device && !device.poweredOff)) continue;
    endTalk(talk);
    lost = true;
  }
  return lost;
}
