/**
 * Plain UDP at a host: `nc -u` sending a datagram, and a host taking one in.
 * One send is one datagram. Nobody acknowledges it and nobody sends it again,
 * so the sender learns of a failure only from an ICMP error.
 *
 * Handlers never import engine.ts. See docs/src/netcat.md.
 */
import type { Device, EthernetFrame, Ipv4Payload, NcListener, Talk, UdpDatagram, UdpSend } from "../types";
import { state } from "../state";
import { hostRoute } from "../utils";
import { createArpRequest, createIcmpDestUnreachable, createUdpDatagram, icmpOriginalOf } from "../frame";
import { quoted } from "../services/tcp-apps";
import { listenerOn, udpServices } from "../listeners";
import { endTalk, showInShell, startTalk, talksNow, tell } from "../talks";
import { findFirstHop } from "../simulation";
import { emitHostReply, holdForArp, hostReplyPath, logStep } from "./shared";
import type { OutgoingFrame } from "./shared";

/** The frame that opens the run: its datagram, or the ARP request it waits behind. */
export function sendDatagram(device: Device, ip: string, vlanTag: number | null = null): EthernetFrame[] {
  const send = state.simulation.udp;
  return send ? datagramTo(device, ip, send, vlanTag) : [];
}

function datagramTo(device: Device, ip: string, send: Pick<UdpSend, "srcPort" | "dstPort" | "data">, vlanTag: number | null): EthernetFrame[] {
  const config = device.config;
  const own = config.ipv4Address || "", mac = config.macAddress || "";
  const route = hostRoute(config, ip);
  const next = route.via === "gateway" ? route.nextHop : ip;
  const frame = (dstMac: string) => createUdpDatagram(mac, dstMac, own, ip, send.srcPort, send.dstPort, send.data, 64, vlanTag);
  const known = (config.arpTable || []).find(e => e.ipv4Address === next);
  if (known) return [frame(known.macAddress)];
  const asked = holdForArp(`${device.id}:${next}`, frame("00:00:00:00:00:00"));
  return asked ? [] : [createArpRequest(mac, own, next, vlanTag)];
}

/** A line typed at an `nc -u`: one datagram to its peer. */
export function sendTyped(device: Device, talk: Talk, data: string): OutgoingFrame[] {
  const { ip, port } = talk.peer, own = device.config.ipv4Address;
  if (ip === own) {
    if (!takeDatagram(device, ip, talk.port, port, data)) refuseTalk(talk, ip);
    return [];
  }
  const route = hostRoute(device.config, ip), hop = findFirstHop(device);
  const blocked = !own ? "it has no address" : route.via === "unreachable" ? route.reason : "blocked" in hop ? hop.blocked : null;
  if (blocked != null || "blocked" in hop) { endTalk(talk, "error", `nc: Network is unreachable (${blocked})`); return []; }
  logStep(device, "sim-udp", `Sends ${quoted(data)} to ${ip}:${port} in one UDP datagram`);
  return datagramTo(device, ip, { srcPort: talk.port, dstPort: port, data }, null).map(frame => ({ frame, toDeviceId: hop.peerId }));
}

const refuseTalk = (talk: Talk, by: string) => endTalk(talk, "error", `nc: Connection refused: ${by} answered ICMP Port Unreachable`);

/** An ICMP error quotes a datagram from this port to that address: the `nc -u` that sent it, if one did, is told. */
export function talkUnreachable(device: Device, port: number, ip: string, by: string): boolean {
  const talk = talksNow().find(t => t.protocol === "udp" && t.deviceId === device.id && t.port === port && t.peer.ip === ip);
  if (talk) refuseTalk(talk, by);
  return !!talk;
}

/** Give a datagram to the program that has its port. False when none does. */
function takeDatagram(device: Device, ip: string, srcPort: number, port: number, data: string): boolean {
  const sim = state.simulation;
  const what = `UDP datagram from ${ip}:${srcPort} on port ${port}`;
  const listener = listenerOn(device.id, "udp", port);
  // The `nc -u` that sends from this port takes only what its peer sends it.
  const client = talksNow().find(t => t.protocol === "udp" && !t.listener && t.deviceId === device.id && t.port === port && t.peer.ip === ip && t.peer.port === srcPort);
  const program = listener || client ? "nc" : udpServices(device).find(s => s.port === port)?.program;
  if (!program) return false;
  if (sim.udp) sim.udp.readBy = { device: device.name, program };
  if (!listener && !client) { logStep(device, "sim-udp", `${what} — ${program} has that port, and this is no message it knows: ignored`); return true; }
  logStep(device, "sim-udp", `${what} — nc shows ${quoted(data)}`);
  if (listener && sim.talks) answerTo(device, listener, ip, srcPort);
  if (!sim.headless) showInShell(device.id, data);
  return true;
}

// What is typed at an `nc -u -l` goes to whoever sent to it last.
function answerTo(device: Device, listener: NcListener, ip: string, port: number): void {
  let talk = talksNow().find(t => t.listener === listener);
  if (talk?.peer.ip === ip && talk.peer.port === port) return;
  if (talk) talk.peer = { ip, port };
  else talk = startTalk({ deviceId: device.id, protocol: "udp", port: listener.port, peer: { ip, port }, listener, open: true });
  tell(talk, "muted", `From ${ip} port ${port}.${listener.background ? "" : " What you type goes there."}`);
}

/** A datagram of plain data addressed to this host has arrived. */
export function receiveDatagram(device: Device, ipv4: Ipv4Payload, udp: UdpDatagram, data: string, frame: EthernetFrame, fromDeviceId: string | null, outgoing: OutgoingFrame[]): void {
  if (takeDatagram(device, ipv4.srcIp, udp.srcPort, udp.dstPort, data)) return;
  const config = device.config;
  logStep(device, "sim-drop", `UDP datagram from ${ipv4.srcIp}:${udp.srcPort} — nothing listens on UDP port ${udp.dstPort}, sending ICMP Port Unreachable`);
  emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac),
    dstMac => createIcmpDestUnreachable(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, 64, frame.vlanTag, icmpOriginalOf(ipv4)),
    fromDeviceId, outgoing, frame.vlanTag);
}

/** A datagram to the host's own address: its own stack takes it, and nothing goes on the wire. */
export function datagramToSelf(device: Device): void {
  const sim = state.simulation, send = sim.udp;
  if (!send) return;
  const ip = device.config.ipv4Address || "", own = `${ip} is this host's own address, so nothing is sent on the wire`;
  if (takeDatagram(device, ip, send.srcPort, send.dstPort, send.data)) { logStep(device, "sim-udp", own); return; }
  sim.pingUnreachableFrom = ip;
  logStep(device, "sim-drop", `${own} — and nothing listens on UDP port ${send.dstPort}: ${device.name} refuses it itself`);
}
