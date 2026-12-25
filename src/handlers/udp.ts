/**
 * Plain UDP at a host: `nc -u` sending a datagram, and a host taking one in.
 * One send is one datagram. Nobody acknowledges it and nobody sends it again,
 * so the sender learns of a failure only from an ICMP error.
 *
 * Handlers never import engine.ts. See docs/src/netcat.md.
 */
import type { Device, EthernetFrame, Ipv4Payload, UdpDatagram } from "../types";
import { state } from "../state";
import { hostRoute } from "../utils";
import { createArpRequest, createIcmpDestUnreachable, createUdpDatagram, icmpOriginalOf } from "../frame";
import { quoted } from "../services/tcp-apps";
import { listenerOn, showInShell, udpServices } from "../listeners";
import { emitHostReply, holdForArp, hostReplyPath, logStep } from "./shared";
import type { OutgoingFrame } from "./shared";

/** The frame that opens the run: its datagram, or the ARP request it waits behind. */
export function sendDatagram(device: Device, ip: string, vlanTag: number | null = null): EthernetFrame[] {
  const send = state.simulation.udp, config = device.config;
  if (!send) return [];
  const own = config.ipv4Address || "", mac = config.macAddress || "";
  const route = hostRoute(config, ip);
  const next = route.via === "gateway" ? route.nextHop : ip;
  const frame = (dstMac: string) => createUdpDatagram(mac, dstMac, own, ip, send.srcPort, send.dstPort, send.data, 64, vlanTag);
  const known = (config.arpTable || []).find(e => e.ipv4Address === next);
  if (known) return [frame(known.macAddress)];
  holdForArp(`${device.id}:${next}`, frame("00:00:00:00:00:00"));
  return [createArpRequest(mac, own, next, vlanTag)];
}

/** Give a datagram to the program that has its port. False when none does. */
function takeDatagram(device: Device, from: string, port: number, data: string): boolean {
  const sim = state.simulation;
  const what = `UDP datagram from ${from} on port ${port}`;
  const listener = listenerOn(device.id, "udp", port);
  const program = listener ? "nc" : udpServices(device).find(s => s.port === port)?.program;
  if (!program) return false;
  if (sim.udp) sim.udp.readBy = { device: device.name, program };
  if (!listener) { logStep(device, "sim-udp", `${what} — ${program} has that port, and this is no message it knows: ignored`); return true; }
  logStep(device, "sim-udp", `${what} — nc shows ${quoted(data)}`);
  if (!sim.headless) showInShell(device.id, data);
  return true;
}

/** A datagram of plain data addressed to this host has arrived. */
export function receiveDatagram(device: Device, ipv4: Ipv4Payload, udp: UdpDatagram, data: string, frame: EthernetFrame, fromDeviceId: string | null, outgoing: OutgoingFrame[]): void {
  if (takeDatagram(device, `${ipv4.srcIp}:${udp.srcPort}`, udp.dstPort, data)) return;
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
  if (takeDatagram(device, `${ip}:${send.srcPort}`, send.dstPort, send.data)) { logStep(device, "sim-udp", own); return; }
  sim.pingUnreachableFrom = ip;
  logStep(device, "sim-drop", `${own} — and nothing listens on UDP port ${send.dstPort}: ${device.name} refuses it itself`);
}
