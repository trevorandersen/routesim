/**
 * Reading the transport header of an IPv4 packet: its UDP or TCP ports, the
 * application message a datagram carries, and the summary an ICMP error quotes.
 *
 * Everything that needs a port (NAT, connection tracking, the firewall, the
 * sensor, the packet filter, the inspector) reads it here, from the header, so
 * they cannot disagree about it. Pure: types in, values out — no state, no
 * devices, no handlers (tests/architecture.test.ts holds it to that).
 * See docs/src/transport.md.
 */
import type { Ipv4Payload, IcmpOriginal, UdpBody, UdpDatagram, IcmpPayload, TcpPayload, TcpFlags, OspfPayload } from "../types";

export const DNS_PORT = 53;
export const DHCP_SERVER_PORT = 67;
export const DHCP_CLIENT_PORT = 68;
export const RIP_PORT = 520;

/** The service a well-known UDP port belongs to, for display. */
export const UDP_SERVICE_NAMES: Record<number, string> = {
  [DNS_PORT]: "DNS", [DHCP_SERVER_PORT]: "DHCP server", [DHCP_CLIENT_PORT]: "DHCP client", [RIP_PORT]: "RIP",
};

export function udpDatagram(srcPort: number, dstPort: number, body: UdpBody): UdpDatagram {
  return { type: "udp", srcPort, dstPort, body };
}

/** What a packet carries for an application or a control protocol: the body of a
 *  UDP datagram, otherwise the IP payload itself (ICMP, TCP, OSPF). */
export function applicationOf(ipv4: Ipv4Payload): UdpBody | IcmpPayload | TcpPayload | OspfPayload {
  return ipv4.payload.type === "udp" ? ipv4.payload.body : ipv4.payload;
}

export interface TransportTuple {
  protocol: "tcp" | "udp";
  srcIp: string;
  srcPort: number;
  dstIp: string;
  dstPort: number;
}

/** The two endpoints of a TCP segment or a UDP datagram; null for anything with no ports. */
export function transportTuple(ipv4: Ipv4Payload): TransportTuple | null {
  const p = ipv4.payload;
  if (p.type !== "tcp" && p.type !== "udp") return null;
  return { protocol: p.type, srcIp: ipv4.srcIp, srcPort: p.srcPort, dstIp: ipv4.dstIp, dstPort: p.dstPort };
}

/** What an ICMP error quotes of the packet that caused it — the original IP
 *  header and the first 8 bytes, which for TCP and UDP hold both ports. Taken
 *  at the point of failure (after any NAT, as a real router copies the header
 *  in flight), so a NAT router on the way back can match it to a translation. */
export function icmpOriginalOf(ipv4: Ipv4Payload): IcmpOriginal | undefined {
  const p = ipv4.payload;
  if (p.type === "icmp") return { srcIp: ipv4.srcIp, dstIp: ipv4.dstIp, proto: "icmp", flowId: p.sequence };
  const ports = transportTuple(ipv4);
  return ports ? { srcIp: ipv4.srcIp, dstIp: ipv4.dstIp, proto: ports.protocol, flowId: ports.srcPort, dstPort: ports.dstPort } : undefined;
}

// ─── Octets ──────────────────────────────────────────────────────────────────

/** Text as the octets a wire carries (UTF-8), one character (0–255) for each:
 *  it slices, joins and compares like the byte stream it is, and survives JSON. */
export function octets(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) out += String.fromCharCode(byte);
  return out;
}

/** The text a run of octets spells. A character cut in half shows as U+FFFD. */
export function textOf(data: string): string {
  return new TextDecoder().decode(Uint8Array.from(data, ch => ch.charCodeAt(0)));
}

/** A TCP header's flags as they are usually written: "SYN, ACK". */
export const tcpFlagText = (flags: TcpFlags): string => flags.toUpperCase().replace("-", ", ");
