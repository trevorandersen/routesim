import type { EthernetFrame, ArpPayload, Ipv4Payload, IcmpPayload, IcmpOriginal, DhcpPayload, TcpPayload, TcpFlags, HttpInfo, DnsPayload, Dot11Payload, Dot11Subtype, Dot1xPayload, Dot1xSubtype, ConfigBpdu, OspfPayload, OspfLsaHeader, OspfLsa, RipPayload, RipEntry } from "./types";
import { intToIpv4 } from "./utils";
import { udpDatagram, applicationOf, transportTuple, DNS_PORT, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, RIP_PORT, tcpFlagText } from "./transport/wire";
import { httpIn } from "./services/http";

let frameCounter = 0;
function nextFrameId(): string {
  // A monotonic counter already makes this unique per session; no wall-clock
  // component, so an identical run reproduces identical frame ids (determinism).
  return `frame-${++frameCounter}`;
}

export const BROADCAST_MAC = "FF:FF:FF:FF:FF:FF";

export function createArpRequest(
  senderMac: string,
  senderIp: string,
  targetIp: string,
  vlanTag: number | null = null
): EthernetFrame {
  const payload: ArpPayload = {
    type: "arp",
    operation: "request",
    senderMac,
    senderIp,
    targetMac: "00:00:00:00:00:00",
    targetIp
  };
  return {
    id: nextFrameId(),
    srcMac: senderMac,
    dstMac: BROADCAST_MAC,
    etherType: 0x0806,
    vlanTag,
    payload
  };
}

export function createArpReply(
  senderMac: string,
  senderIp: string,
  targetMac: string,
  targetIp: string,
  vlanTag: number | null = null
): EthernetFrame {
  const payload: ArpPayload = {
    type: "arp",
    operation: "reply",
    senderMac,
    senderIp,
    targetMac,
    targetIp
  };
  return {
    id: nextFrameId(),
    srcMac: senderMac,
    dstMac: targetMac,
    etherType: 0x0806,
    vlanTag,
    payload
  };
}

export function createIcmpEchoRequest(
  srcMac: string,
  dstMac: string,
  srcIp: string,
  dstIp: string,
  ttl: number,
  vlanTag: number | null = null,
  seq: number = 1
): EthernetFrame {
  const icmp: IcmpPayload = { type: "icmp", icmpType: 8, sequence: seq };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 1, payload: icmp };
  return {
    id: nextFrameId(),
    srcMac,
    dstMac,
    etherType: 0x0800,
    vlanTag,
    payload: ipv4
  };
}

export function createIcmpEchoReply(
  srcMac: string,
  dstMac: string,
  srcIp: string,
  dstIp: string,
  ttl: number,
  vlanTag: number | null = null,
  seq: number = 1
): EthernetFrame {
  const icmp: IcmpPayload = { type: "icmp", icmpType: 0, sequence: seq };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 1, payload: icmp };
  return {
    id: nextFrameId(),
    srcMac,
    dstMac,
    etherType: 0x0800,
    vlanTag,
    payload: ipv4
  };
}

// ICMP Time-Exceeded (type 11) — sent by a router when a packet's TTL hits 0.
// This is the mechanism traceroute relies on to discover each hop.
export function createIcmpTimeExceeded(
  srcMac: string,
  dstMac: string,
  srcIp: string,
  dstIp: string,
  ttl: number = 64,
  vlanTag: number | null = null,
  original?: IcmpOriginal
): EthernetFrame {
  const icmp: IcmpPayload = { type: "icmp", icmpType: 11, sequence: 0, ...(original ? { original } : {}) };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 1, payload: icmp };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

// ICMP Destination Unreachable (type 3) — a firewall/router sends this when it
// REJECTs a non-TCP packet (a TCP REJECT sends a RST instead, so a scan reads
// the port as closed).
export function createIcmpDestUnreachable(
  srcMac: string,
  dstMac: string,
  srcIp: string,
  dstIp: string,
  ttl: number = 64,
  vlanTag: number | null = null,
  original?: IcmpOriginal
): EthernetFrame {
  const icmp: IcmpPayload = { type: "icmp", icmpType: 3, code: 3, sequence: 0, ...(original ? { original } : {}) };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 1, payload: icmp };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

const isReset = (p: TcpPayload) => p.flags === "rst" || p.flags === "rst-ack";
const isHttpError = (http: HttpInfo) => http.kind === "response" && (http.status == null || http.status >= 400);

/** Sequence numbers counted from the start of each direction, as Wireshark shows
 *  them; the raw ones for a segment nothing says the start of. */
export function tcpNumbers(p: TcpPayload): { seq: number; ack: number | null } {
  const from = (n: number, start: number | undefined) => start == null ? n : (n - start) >>> 0;
  return { seq: from(p.seq, p.note?.iss), ack: p.flags === "syn" || p.flags === "rst" ? null : from(p.ack, p.note?.irs) };
}

// TCP segment (protocol 6). What a connection puts in one is decided by
// transport/tcp.ts; this only wraps it for the wire.
export function createTcpSegment(
  srcMac: string, dstMac: string,
  srcIp: string, dstIp: string,
  srcPort: number, dstPort: number,
  flags: TcpFlags,
  ttl = 64, vlanTag: number | null = null,
  rest: Partial<Pick<TcpPayload, "seq" | "ack" | "window" | "data" | "note">> = {}
): EthernetFrame {
  const tcp: TcpPayload = { type: "tcp", srcPort, dstPort, flags, seq: 0, ack: 0, window: 8192, data: "", ...rest };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 6, payload: tcp };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

/** One UDP datagram of plain data (`nc -u`). */
export function createUdpDatagram(
  srcMac: string, dstMac: string,
  srcIp: string, dstIp: string,
  srcPort: number, dstPort: number,
  data: string,
  ttl = 64, vlanTag: number | null = null
): EthernetFrame {
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 17, payload: udpDatagram(srcPort, dstPort, { type: "bytes", data }) };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

// DNS over UDP/53. One question per query; the response carries the A-record
// address or null (NXDOMAIN). The query leaves the client's own (ephemeral)
// port for 53 and the answer comes back from 53 to it.
let dnsIdCounter = 0;
const UNASSIGNED_CLIENT_PORT = 40000;   // for a frame built outside a run (tests, benchmarks); a run passes the port it drew

export function createDnsQuery(
  srcMac: string, dstMac: string,
  srcIp: string, dstIp: string,
  name: string,
  id: number = ++dnsIdCounter,
  ttl = 64, vlanTag: number | null = null,
  srcPort: number = UNASSIGNED_CLIENT_PORT
): EthernetFrame {
  const dns: DnsPayload = { type: "dns", op: "query", id, name, address: null };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 17, payload: udpDatagram(srcPort, DNS_PORT, dns) };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

export function createDnsResponse(
  srcMac: string, dstMac: string,
  srcIp: string, dstIp: string,
  name: string, address: string | null,
  id: number,
  ttl = 64, vlanTag: number | null = null,
  dstPort: number = UNASSIGNED_CLIENT_PORT
): EthernetFrame {
  const dns: DnsPayload = { type: "dns", op: "response", id, name, address };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl, protocol: 17, payload: udpDatagram(DNS_PORT, dstPort, dns) };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

// A DHCP transaction id as Wireshark prints it: `0x254ad`. The engine's ids
// carry an internal `dhcp-` tag in front of the hex xid; the Info column used
// to show the last eight characters of the whole string — "cp-254ad". An id
// that is not hex (a test's "t1") is shown as it is.
export function dhcpXidText(transactionId: string): string {
  const xid = String(transactionId ?? "").replace(/^dhcp-/i, "");
  return /^[0-9a-f]+$/i.test(xid) ? `0x${xid.toLowerCase()}` : xid;
}

export function createDhcpDiscover(clientMac: string, transactionId: string, vlanTag: number | null = null): EthernetFrame {
  const dhcp: DhcpPayload = { type: "dhcp", messageType: "discover", transactionId, clientMac };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp: "0.0.0.0", dstIp: "255.255.255.255", ttl: 64, protocol: 17, payload: udpDatagram(DHCP_CLIENT_PORT, DHCP_SERVER_PORT, dhcp) };
  return { id: nextFrameId(), srcMac: clientMac, dstMac: BROADCAST_MAC, etherType: 0x0800, vlanTag, payload: ipv4 };
}

export function createDhcpOffer(serverMac: string, serverIp: string, clientMac: string, assignedIp: string, transactionId: string, vlanTag: number | null = null, prefixLength?: number, gatewayIp: string = serverIp, dnsServerIp?: string): EthernetFrame {
  const dhcp: DhcpPayload = { type: "dhcp", messageType: "offer", transactionId, clientMac, assignedIp, prefixLength, gatewayIp, serverIp, ...(dnsServerIp ? { dnsServerIp } : {}) };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp: serverIp, dstIp: "255.255.255.255", ttl: 64, protocol: 17, payload: udpDatagram(DHCP_SERVER_PORT, DHCP_CLIENT_PORT, dhcp) };
  return { id: nextFrameId(), srcMac: serverMac, dstMac: BROADCAST_MAC, etherType: 0x0800, vlanTag, payload: ipv4 };
}

export function createDhcpRequest(clientMac: string, requestedIp: string, serverIp: string, transactionId: string, vlanTag: number | null = null): EthernetFrame {
  const dhcp: DhcpPayload = { type: "dhcp", messageType: "request", transactionId, clientMac, requestedIp, serverIp };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp: "0.0.0.0", dstIp: "255.255.255.255", ttl: 64, protocol: 17, payload: udpDatagram(DHCP_CLIENT_PORT, DHCP_SERVER_PORT, dhcp) };
  return { id: nextFrameId(), srcMac: clientMac, dstMac: BROADCAST_MAC, etherType: 0x0800, vlanTag, payload: ipv4 };
}

export function createDhcpAck(serverMac: string, serverIp: string, clientMac: string, assignedIp: string, transactionId: string, vlanTag: number | null = null, prefixLength?: number, gatewayIp: string = serverIp, dnsServerIp?: string): EthernetFrame {
  const dhcp: DhcpPayload = { type: "dhcp", messageType: "ack", transactionId, clientMac, assignedIp, prefixLength, gatewayIp, serverIp, ...(dnsServerIp ? { dnsServerIp } : {}) };
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp: serverIp, dstIp: "255.255.255.255", ttl: 64, protocol: 17, payload: udpDatagram(DHCP_SERVER_PORT, DHCP_CLIENT_PORT, dhcp) };
  return { id: nextFrameId(), srcMac: serverMac, dstMac: BROADCAST_MAC, etherType: 0x0800, vlanTag, payload: ipv4 };
}

// An 802.11 management / EAPOL frame (the join handshake between a laptop and
// its access point). etherType 0x888e is EAPOL's real value; the management
// subtypes reuse it as a single "this is a WiFi control frame" marker.
export function createDot11Frame(srcMac: string, dstMac: string, subtype: Dot11Subtype, ssid: string): EthernetFrame {
  const payload: Dot11Payload = { type: "dot11", subtype, ssid };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x888e, vlanTag: null, payload };
}

// An 802.1X EAPOL / EAP / RADIUS frame (etherType 0x888e — EAPOL; RADIUS is
// really UDP/1812, abstracted here to one authenticator↔server hop).
export function createDot1xFrame(srcMac: string, dstMac: string, subtype: Dot1xSubtype, identity?: string, supplicantMac?: string): EthernetFrame {
  const payload: Dot1xPayload = { type: "dot1x", subtype, ...(identity ? { identity } : {}), ...(supplicantMac ? { supplicantMac } : {}) };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x888e, vlanTag: null, payload };
}

// The IEEE 802.1D bridge group address — every bridge listens for BPDUs here.
export const BPDU_GROUP_MAC = "01:80:C2:00:00:00";

// A Spanning Tree Configuration BPDU. Always addressed to the bridge group MAC,
// never VLAN-tagged. (Real BPDUs are LLC-framed with no EtherType; we tag a
// sentinel 0x0802 — see BpduPayload.)
export function createConfigBpdu(srcMac: string, fields: Omit<ConfigBpdu, "type" | "flavour">): EthernetFrame {
  return { id: nextFrameId(), srcMac, dstMac: BPDU_GROUP_MAC, etherType: 0x0802, vlanTag: null, payload: { type: "bpdu", flavour: "config", ...fields } };
}

// A Topology Change Notification: sent toward the root, it says only that it is one.
export function createTcnBpdu(srcMac: string): EthernetFrame {
  return { id: nextFrameId(), srcMac, dstMac: BPDU_GROUP_MAC, etherType: 0x0802, vlanTag: null, payload: { type: "bpdu", flavour: "tcn" } };
}

// ── OSPF (IP protocol 89) ────────────────────────────────────────────────────

/** AllSPFRouters: every OSPF router on the segment listens here (Hellos, floods). */
export const OSPF_ALL_ROUTERS_IP = "224.0.0.5";
export const OSPF_ALL_ROUTERS_MAC = "01:00:5E:00:00:05";
/** AllDRouters: only the designated router and its backup listen here. */
export const OSPF_DESIGNATED_IP = "224.0.0.6";
export const OSPF_DESIGNATED_MAC = "01:00:5E:00:00:06";

// An OSPF packet rides straight on IPv4 (protocol 89, no UDP) with TTL 1: it is
// never routed — a router only ever speaks OSPF to the routers on its own segment.
export function createOspfFrame(srcMac: string, dstMac: string, srcIp: string, dstIp: string, ospf: OspfPayload, vlanTag: number | null = null): EthernetFrame {
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl: 1, protocol: 89, payload: ospf };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

// ── RIP (UDP port 520) ───────────────────────────────────────────────────────

/** The RIPv2 routers' group: every RIP router on the segment listens here. */
export const RIP_GROUP_IP = "224.0.0.9";
export const RIP_GROUP_MAC = "01:00:5E:00:00:09";
export { RIP_PORT, icmpOriginalOf } from "./transport/wire";

// A RIP message rides UDP (port 520 both ways) with TTL 1: it is never routed —
// a router only ever speaks RIP to the routers on its own segment.
export function createRipFrame(srcMac: string, dstMac: string, srcIp: string, dstIp: string, rip: RipPayload, vlanTag: number | null = null): EthernetFrame {
  const ipv4: Ipv4Payload = { type: "ipv4", srcIp, dstIp, ttl: 1, protocol: 17, payload: udpDatagram(RIP_PORT, RIP_PORT, rip) };
  return { id: nextFrameId(), srcMac, dstMac, etherType: 0x0800, vlanTag, payload: ipv4 };
}

/** One route entry in words — `10.0.2.0/24 metric 2`. Shared by the packet list, the inspector and the log. */
export function ripEntryText(entry: RipEntry): string {
  return `${entry.network === "0.0.0.0/0" ? "default (0.0.0.0/0)" : entry.network} metric ${entry.metric}`;
}

function ripInfo(p: RipPayload): string {
  if (p.command === "request") return "Request  whole routing table";
  const shown = p.routes.slice(0, 3).map(ripEntryText).join(", ");
  const count = `${p.routes.length} ${p.routes.length === 1 ? "route" : "routes"}`;
  return `Response${p.triggered ? " (triggered update)" : ""}  ${count}: ${shown}${p.routes.length > 3 ? ", …" : ""}`;
}

const OSPF_PACKET_NAMES: Record<OspfPayload["packet"], string> = {
  hello: "Hello", dbd: "DB Description", lsr: "LS Request", lsu: "LS Update", lsack: "LS Acknowledge",
};
const OSPF_SHORT_NAMES: Record<OspfPayload["packet"], string> = {
  hello: "OSPF Hello", dbd: "OSPF DBD", lsr: "OSPF LSR", lsu: "OSPF LSU", lsack: "OSPF LSAck",
};
const OSPF_LSA_NAMES: Record<OspfLsaHeader["kind"], string> = { router: "Router", summary: "Summary", external: "External" };

/** One LSA named as the packet list and the log lines do: `Router 1.1.1.1`,
 *  `Summary 10.0.3.0/24 (from 2.2.2.2)`. */
export function ospfLsaText(lsa: OspfLsaHeader): string {
  return lsa.kind === "router" ? `Router ${lsa.id}` : `${OSPF_LSA_NAMES[lsa.kind]} ${lsa.id} (from ${lsa.advRouter})`;
}

/** An LSA sequence number as a router prints it (they start at 0x80000001). */
export function ospfSeqText(seq: number): string {
  return `0x${(0x80000000 + seq).toString(16)}`;
}

/** A whole LSA in one line, for the frame inspector. */
export function ospfLsaDetail(lsa: OspfLsa): string {
  const head = `${ospfLsaText(lsa)}, seq ${ospfSeqText(lsa.seq)}, ${lsa.area === null ? "floods the whole OSPF domain" : `area ${intToIpv4(lsa.area)}`}`;
  if (lsa.kind === "router") {
    const links = (lsa.links ?? []).map(l => `${l.network} cost ${l.cost}${l.neighbours.length ? ` (neighbours ${l.neighbours.join(", ")})` : " (no other router)"}`);
    return `${head} — links: ${links.join("; ") || "none"}`;
  }
  return `${head} — ${lsa.kind === "external" ? "external route (E2)" : "a network in another area"}, metric ${lsa.metric ?? "?"}`;
}

/** The flags of a database description, as Wireshark brackets them. */
export function ospfDbdFlags(p: OspfPayload): string {
  const flags = [p.init ? "I" : "", p.more ? "M" : "", p.master ? "MS" : ""].filter(Boolean);
  return flags.length ? flags.join(", ") : "none";
}

function ospfInfo(p: OspfPayload): string {
  const lsas = (list: OspfLsaHeader[] | undefined) => {
    const all = list ?? [];
    if (all.length === 0) return "no LSAs";
    const shown = all.slice(0, 3).map(ospfLsaText).join(", ");
    return `${all.length} LSA${all.length === 1 ? "" : "s"}: ${shown}${all.length > 3 ? ", …" : ""}`;
  };
  const head = `${OSPF_PACKET_NAMES[p.packet]}  Router ${p.routerId}, Area ${intToIpv4(p.area)}`;
  switch (p.packet) {
    case "hello": return `${head}, neighbours: ${p.neighbours?.length ? p.neighbours.join(", ") : "none yet"}`;
    case "dbd": return `${head}, seq ${p.seq} [${ospfDbdFlags(p)}], ${lsas(p.headers)}`;
    case "lsr": return `${head}, wants ${lsas(p.headers)}`;
    case "lsu": return `${head}, ${lsas(p.lsas)}`;
    case "lsack": return `${head}, acknowledges ${lsas(p.headers)}`;
  }
}

// ── Packet-list columns (the Wireshark-style sim log) ────────────────────────

export interface PacketColumns {
  src: string;
  dst: string;
  protocol: string;
  info: string;
  tone: string;   // row colour class suffix: arp/icmp/icmp-reply/tcp/dns/dhcp/dot11/stp/bad
}

// Wireshark-style Info text for an 802.11 management / EAPOL frame.
function dot11Info(subtype: Dot11Subtype, ssid: string): string {
  switch (subtype) {
    case "probe-req": return `Probe Request, SSID="${ssid}"`;
    case "probe-resp": return `Probe Response, SSID="${ssid}"`;
    case "auth-req": return "Authentication, Open System (seq 1)";
    case "auth-resp": return "Authentication, Open System (seq 2, Successful)";
    case "assoc-req": return `Association Request, SSID="${ssid}"`;
    case "assoc-resp": return "Association Response, Successful (AID 1)";
    case "eapol-start": return "Key (EAPOL Start)";
    case "eapol-m1": return "Key (Message 1 of 4)";
    case "eapol-m2": return "Key (Message 2 of 4)";
    case "eapol-m3": return "Key (Message 3 of 4)";
    case "eapol-m4": return "Key (Message 4 of 4)";
    case "deauth": return "Deauthentication, reason 15 (4-way handshake timeout / MIC failure)";
  }
}

// Wireshark-style Info + protocol for an 802.1X EAPOL / EAP / RADIUS frame.
function dot1xInfo(subtype: Dot1xSubtype, identity?: string): { protocol: string; info: string } {
  const id = identity ? ` (id "${identity}")` : "";
  switch (subtype) {
    case "eapol-start": return { protocol: "EAPOL", info: "Start" };
    case "eap-req-id": return { protocol: "EAP", info: "Request, Identity" };
    case "eap-resp-id": return { protocol: "EAP", info: `Response, Identity${id}` };
    case "radius-request": return { protocol: "RADIUS", info: `Access-Request${id}` };
    case "radius-accept": return { protocol: "RADIUS", info: "Access-Accept" };
    case "radius-reject": return { protocol: "RADIUS", info: "Access-Reject" };
    case "eap-success": return { protocol: "EAP", info: "Success" };
    case "eap-failure": return { protocol: "EAP", info: "Failure" };
  }
}

export function dot1xLabel(subtype: Dot1xSubtype): string {
  const labels: Record<Dot1xSubtype, string> = {
    "eapol-start": "EAPOL Start", "eap-req-id": "EAP Req-ID", "eap-resp-id": "EAP Resp-ID",
    "radius-request": "RADIUS Req", "radius-accept": "RADIUS Accept", "radius-reject": "RADIUS Reject",
    "eap-success": "EAP Success", "eap-failure": "EAP Failure",
  };
  return labels[subtype];
}

// Short label for the canvas transit dot.
export function dot11Label(subtype: Dot11Subtype): string {
  const labels: Record<Dot11Subtype, string> = {
    "probe-req": "Probe Req", "probe-resp": "Probe Resp",
    "auth-req": "Auth", "auth-resp": "Auth OK",
    "assoc-req": "Assoc Req", "assoc-resp": "Assoc OK",
    "eapol-start": "EAPOL Start", "eapol-m1": "EAPOL M1", "eapol-m2": "EAPOL M2",
    "eapol-m3": "EAPOL M3", "eapol-m4": "EAPOL M4", "deauth": "Deauth",
  };
  return labels[subtype];
}

// Wireshark-conventional Source/Destination/Protocol/Info for one frame.
// ARP rows show L2 addresses (as Wireshark does); IPv4 rows show addresses
// from the IP header. "bad" tones (RST, NXDOMAIN, TTL exceeded) colour red.
export function packetColumns(frame: EthernetFrame): PacketColumns {
  if (frame.payload.type === "arp") {
    const arp = frame.payload;
    return arp.operation === "request"
      ? { src: frame.srcMac, dst: "Broadcast", protocol: "ARP", info: `Who has ${arp.targetIp}? Tell ${arp.senderIp}`, tone: "arp" }
      : { src: frame.srcMac, dst: frame.dstMac, protocol: "ARP", info: `${arp.senderIp} is at ${arp.senderMac}`, tone: "arp" };
  }
  if (frame.payload.type === "dot11") {
    const d = frame.payload;
    const eapol = d.subtype.startsWith("eapol");
    return { src: frame.srcMac, dst: frame.dstMac, protocol: eapol ? "EAPOL" : "802.11", info: dot11Info(d.subtype, d.ssid), tone: d.subtype === "deauth" ? "bad" : "dot11" };
  }
  if (frame.payload.type === "dot1x") {
    const d = frame.payload;
    const { protocol, info } = dot1xInfo(d.subtype, d.identity);
    const bad = d.subtype === "radius-reject" || d.subtype === "eap-failure";
    // Wired 802.1X gets its own tone/glyph — it isn't WiFi, so it must not borrow
    // the 802.11 "W" (R76). WiFi EAPOL (the WPA2 handshake) stays a dot11 frame.
    return { src: frame.srcMac, dst: frame.dstMac, protocol, info, tone: bad ? "bad" : "dot1x" };
  }
  if (frame.payload.type === "bpdu") {
    const b = frame.payload;
    const info = b.flavour === "tcn"
      ? "Topology Change Notification"
      : `Conf. ${b.topologyChange ? "TC " : ""}${b.topologyChangeAck ? "TCA " : ""}Root = ${b.rootId}  Cost = ${b.rootCost}  Bridge = ${b.bridgeId}  Port = ${b.portId}`;
    return { src: frame.srcMac, dst: "Spanning-tree (bridges)", protocol: "STP", info, tone: "stp" };
  }
  const ipv4 = frame.payload; // narrowed to Ipv4Payload after the arp/dot11/bpdu branches return
  const src = ipv4.srcIp;
  const dst = ipv4.dstIp;
  const p = applicationOf(ipv4);
  if (p.type === "icmp") {
    if (p.icmpType === 8) return { src, dst, protocol: "ICMP", info: `Echo (ping) request  seq=${p.sequence}, ttl=${ipv4.ttl}`, tone: "icmp" };
    if (p.icmpType === 0) return { src, dst, protocol: "ICMP", info: `Echo (ping) reply  seq=${p.sequence}, ttl=${ipv4.ttl}`, tone: "icmp-reply" };
    if (p.icmpType === 3) return { src, dst, protocol: "ICMP", info: "Destination unreachable (Port unreachable)", tone: "bad" };
    return { src, dst, protocol: "ICMP", info: "Time-to-live exceeded (Time to live exceeded in transit)", tone: "bad" };
  }
  if (p.type === "tcp") {
    const again = p.note?.again ? "[Retransmission] " : "";
    const http = httpIn(p.data);
    if (http) {
      const info = http.kind === "request"
        ? `${http.method} ${http.path} HTTP/1.1  (Host: ${http.host ?? "?"})`
        : `HTTP/1.1 ${http.status} ${http.statusText}`;
      return { src, dst, protocol: "HTTP", info: again + info, tone: isHttpError(http) ? "bad" : "http" };
    }
    const { seq, ack } = tcpNumbers(p);
    return { src, dst, protocol: "TCP", info: `${again}${p.srcPort} → ${p.dstPort} [${tcpFlagText(p.flags)}] Seq=${seq}${ack != null ? ` Ack=${ack}` : ""} Win=${p.window} Len=${p.data.length}`, tone: isReset(p) ? "bad" : "tcp" };
  }
  if (p.type === "dns") {
    const id = `0x${p.id.toString(16).padStart(4, "0")}`;
    if (p.op === "query") return { src, dst, protocol: "DNS", info: `Standard query ${id} A ${p.name}`, tone: "dns" };
    return p.address
      ? { src, dst, protocol: "DNS", info: `Standard query response ${id} A ${p.name} A ${p.address}`, tone: "dns" }
      : { src, dst, protocol: "DNS", info: `Standard query response ${id} No such name A ${p.name}`, tone: "bad" };
  }
  if (p.type === "dhcp") {
    const names: Record<string, string> = { discover: "DHCP Discover", offer: "DHCP Offer", request: "DHCP Request", ack: "DHCP ACK" };
    return { src, dst, protocol: "DHCP", info: `${names[p.messageType] || "DHCP"} - Transaction ID ${dhcpXidText(p.transactionId)}`, tone: "dhcp" };
  }
  if (p.type === "bytes") {
    const ports = transportTuple(ipv4);
    return { src, dst, protocol: "UDP", info: `${ports?.srcPort} → ${ports?.dstPort} Len=${p.data.length}`, tone: "udp" };
  }
  if (p.type === "ospf") return { src, dst, protocol: "OSPF", info: ospfInfo(p), tone: "ospf" };
  if (p.type === "rip") return { src, dst, protocol: "RIPv2", info: ripInfo(p), tone: "rip" };
  return { src, dst, protocol: "IPv4", info: "", tone: "" };
}

export function frameLabel(frame: EthernetFrame): string {
  let label: string;
  if (frame.payload.type === "arp") {
    label = frame.payload.operation === "request" ? "ARP Req" : "ARP Reply";
  } else if (frame.payload.type === "dot11") {
    label = dot11Label(frame.payload.subtype);
  } else if (frame.payload.type === "dot1x") {
    label = dot1xLabel(frame.payload.subtype);
  } else if (frame.payload.type === "bpdu") {
    label = frame.payload.flavour === "tcn" ? "STP TCN" : "BPDU";
  } else {
    const p = applicationOf(frame.payload);   // narrowed to Ipv4Payload after the arp branch returns
    if (p.type === "dhcp") {
      const labels: Record<string, string> = { discover: "DHCP Disc", offer: "DHCP Offer", request: "DHCP Req", ack: "DHCP ACK" };
      label = labels[p.messageType] || "DHCP";
    } else if (p.type === "tcp") {
      const http = httpIn(p.data);
      label = http ? (http.kind === "request" ? `HTTP ${http.method}` : `HTTP ${http.status}`)
        : p.data ? "TCP data" : { "syn": "TCP SYN", "syn-ack": "TCP SYN-ACK", "ack": "TCP ACK", "fin-ack": "TCP FIN", "rst": "TCP RST", "rst-ack": "TCP RST" }[p.flags];
    } else if (p.type === "dns") {
      label = p.op === "query" ? "DNS Query"
        : p.address ? "DNS Answer" : "DNS NXDOMAIN";
    } else if (p.type === "ospf") {
      label = OSPF_SHORT_NAMES[p.packet];
    } else if (p.type === "rip") {
      label = p.command === "request" ? "RIP Request" : "RIP Response";
    } else if (p.type === "bytes") {
      label = "UDP data";
    } else if (p.type === "icmp") {
      label = p.icmpType === 8 ? "ICMP Echo"
        : p.icmpType === 11 ? "ICMP TTL Exceeded"
        : p.icmpType === 3 ? "ICMP Unreachable"
        : "ICMP Reply";
    } else {
      label = "Frame";
    }
  }
  if (frame.vlanTag != null) label += ` [V${frame.vlanTag}]`;
  return label;
}

// A monochrome glyph per packet category — the redundant, colour-blind-safe
// channel that pairs with `frameColor`/the row tint, so meaning is never carried
// by colour alone (see the "Perceivable by everyone" principle in CLAUDE.md).
// Keyed off `packetColumns`' `tone`, so the packet list and the canvas transit
// dots speak the same language. Errors collapse to "✕" (the protocol still reads
// in the Protocol/Info columns); the mnemonic letters sit next to the protocol
// name in the list, so the mapping is self-documenting.
const TONE_GLYPH: Record<string, string> = {
  arp: "A", icmp: "I", "icmp-reply": "I", tcp: "T", http: "H",
  dns: "N", dhcp: "D", stp: "S", dot11: "W", dot1x: "X", macsec: "K", ospf: "O", rip: "R", udp: "U", bad: "✕",
};
export function toneGlyph(tone: string): string { return TONE_GLYPH[tone] ?? "•"; }
export function frameGlyph(frame: EthernetFrame): string { return toneGlyph(packetColumns(frame).tone); }

export function frameColor(frame: EthernetFrame): string {
  if (frame.payload.type === "arp") return "#f59e0b";    // amber
  if (frame.payload.type === "dot11") return frame.payload.subtype === "deauth" ? "#ef4444" : "#14b8a6";  // teal (802.11 management), red on deauth (R76)
  if (frame.payload.type === "dot1x") {
    const bad = frame.payload.subtype === "radius-reject" || frame.payload.subtype === "eap-failure";
    return bad ? "#ef4444" : "#d946ef"; // fuchsia (wired 802.1X), red on reject/failure
  }
  if (frame.payload.type === "bpdu") return "#818cf8";   // indigo (spanning-tree BPDU)
  const p = applicationOf(frame.payload);   // narrowed to Ipv4Payload after the arp/dot11/bpdu branches return
  if (p.type === "dhcp") return "#a78bfa";    // violet
  if (p.type === "ospf") return "#f472b6";    // pink (OSPF)
  if (p.type === "rip") return "#c08457";     // tan (RIP)
  if (p.type === "bytes") return "#94a3b8";  // slate (plain UDP data)
  if (p.type === "dns") return p.op === "response" && !p.address ? "#ef4444" : "#22d3ee"; // cyan (NXDOMAIN red)
  if (p.type === "tcp") {
    const http = httpIn(p.data);
    if (http) return isHttpError(http) ? "#ef4444" : "#a3e635"; // lime (HTTP); red on a 4xx/5xx
    return isReset(p) ? "#ef4444" : "#fb923c"; // orange (RST red)
  }
  if (p.type === "icmp" && p.icmpType === 8) return "#3b82f6"; // blue
  if (p.type === "icmp" && (p.icmpType === 11 || p.icmpType === 3)) return "#ef4444"; // red (TTL exceeded / unreachable)
  return "#22c55e";                                        // green
}

// ─── Packet callouts (issue #2) ──────────────────────────────────────────────

// One token of a callout line. `changed` marks a field the device at the last
// hop rewrote (vs the frame it received), so the callout can flag it — with a
// marker, never colour alone.
export interface CalloutToken { t: string; changed?: boolean; echoed?: boolean }

// A MAC shown short: the last two octets (…:aa:bb), enough to tell hops apart
// without widening the callout. Broadcast/zero stay recognisable.
export function shortMac(mac: string): string {
  if (!mac) return "—";
  if (/^ff:ff:ff:ff:ff:ff$/i.test(mac)) return "bcast";
  if (/^0{2}(:0{2}){5}$/.test(mac)) return "—";
  const parts = mac.split(":");
  return parts.length >= 2 ? `…${parts.slice(-2).join(":")}` : mac;
}

// A flat field map of a frame, for diffing one hop against the previous.
function calloutFieldMap(frame: EthernetFrame): Record<string, string> {
  const f: Record<string, string> = { srcMac: frame.srcMac || "", dstMac: frame.dstMac || "" };
  const p = frame.payload;
  if (p.type === "arp") { f.senderIp = p.senderIp; f.senderMac = p.senderMac; f.targetIp = p.targetIp; }
  else if (p.type === "ipv4") {
    f.srcIp = p.srcIp; f.dstIp = p.dstIp; f.ttl = String(p.ttl);
    const inner = applicationOf(p);
    if (p.payload.type === "udp") { f.srcPort = String(p.payload.srcPort); f.dstPort = String(p.payload.dstPort); }
    if (inner?.type === "tcp") { f.srcPort = String(inner.srcPort); f.dstPort = String(inner.dstPort); f.flags = inner.flags; }
    else if (inner?.type === "dns") { f.dnsName = inner.name; }
  }
  return f;
}

// The callout for a frame in flight: up to two lines of tokens — the network/
// transport summary, then the link (MAC) pair — with each field that the last
// hop rewrote flagged `changed`. `prevFrame` is the frame the hop received; with
// none (the first leg) nothing is flagged.
export function frameCalloutLines(frame: EthernetFrame, prevFrame?: EthernetFrame): CalloutToken[][] {
  const cur = calloutFieldMap(frame);
  const old = prevFrame ? calloutFieldMap(prevFrame) : null;
  const chg = (k: string) => !!old && k in old && k in cur && old[k] !== cur[k];
  const lines: CalloutToken[][] = [];
  const p: any = frame.payload;

  if (p.type === "arp") {
    if (p.operation === "request") lines.push([{ t: "who-has " }, { t: p.targetIp, changed: chg("targetIp") }]);
    // Reply: the senderIp is the address the request asked about — echoed back —
    // while is-at carries the new answer (the MAC).
    else lines.push([{ t: p.senderIp, changed: chg("senderIp"), echoed: true }, { t: " is-at " }, { t: shortMac(p.senderMac), changed: chg("senderMac") }]);
  } else if (p.type === "ipv4") {
    const inner = applicationOf(p);
    // A reply returns to whoever asked: its destination echoes the request's
    // source. Marked on the clear response types so the conversation is legible.
    const isReply = (inner?.type === "icmp" && inner.icmpType === 0)
      || (inner?.type === "tcp" && inner.flags === "syn-ack")
      || (inner?.type === "dns" && inner.op === "response");
    lines.push([{ t: p.srcIp, changed: chg("srcIp") }, { t: " → " }, { t: p.dstIp, changed: chg("dstIp"), echoed: isReply }]);
    if (inner?.type === "tcp") {
      // A SYN-ACK echoes the handshake's ports (swapped from the SYN).
      const echoed = inner.flags === "syn-ack";
      lines.push([{ t: `${inner.note?.again ? "again: " : ""}${inner.flags.toUpperCase()}${inner.data ? ` +${inner.data.length}` : ""} ` }, { t: `:${inner.dstPort}`, changed: chg("dstPort"), echoed }, { t: ` ←:${inner.srcPort}`, changed: chg("srcPort"), echoed }]);
    } else if (inner?.type === "dns") {
      // The response echoes the queried name; the address is the new answer.
      const echoed = inner.op === "response";
      const line: CalloutToken[] = [{ t: "dns " }, { t: inner.name, echoed }];
      if (inner.address) line.push({ t: ` = ${inner.address}` });
      // The datagram's ports, so a NAT router's rewrite shows on the way through.
      line.push({ t: ` :${p.payload.dstPort}`, changed: chg("dstPort"), echoed }, { t: ` ←:${p.payload.srcPort}`, changed: chg("srcPort"), echoed });
      lines.push(line);
    } else if (inner?.type === "bytes") {
      lines.push([{ t: `UDP +${inner.data.length} ` }, { t: `:${p.payload.dstPort}`, changed: chg("dstPort") }, { t: ` ←:${p.payload.srcPort}`, changed: chg("srcPort") }]);
    } else if (inner?.type === "dhcp") {
      lines.push([{ t: `dhcp ${inner.messageType}` }]);
    } else if (inner?.type === "ospf") {
      lines.push([{ t: `ospf ${inner.packet}` }]);
    } else if (inner?.type === "rip") {
      lines.push([{ t: `rip ${inner.command}` }]);
    }
  } else if (p.type === "bpdu") {
    lines.push([{ t: "BPDU" }]);
  } else if (p.type === "dot11" || p.type === "dot1x") {
    lines.push([{ t: String(p.subtype || p.type) }]);
  }

  // The link (MAC) pair — always, since it is what a router rewrites each hop.
  lines.push([{ t: shortMac(frame.srcMac), changed: chg("srcMac") }, { t: " ▸ " }, { t: shortMac(frame.dstMac), changed: chg("dstMac") }]);
  return lines;
}
