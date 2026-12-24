/**
 * End systems: `processAtComputer` (computer, laptop) and `processAtServer` (dnsmasq DNS + DHCP, HTTP, then everything a computer does).
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { EthernetFrame, ArpPayload, Ipv4Payload, DhcpPayload, TcpPayload, DnsPayload, DnsQueryRecord, Device, DeviceConfig } from "../types";
import { state } from "../state";
import { assignIpv4 } from "../devices";
import { normaliseDhcpLeases } from "../normalise";
import { sameSubnet, prefixOf, setPrefix, hostRoute, normaliseMacAddress } from "../utils";
import { createArpRequest, createArpReply, createIcmpEchoRequest, createIcmpEchoReply, createIcmpDestUnreachable, icmpOriginalOf, createDhcpOffer, createDhcpRequest, createDhcpAck, createTcpSegment, createHttpRequest, createHttpResponse, createDnsResponse, BROADCAST_MAC, frameLabel } from "../frame";
import { applicationOf, transportTuple, DNS_PORT } from "../transport/wire";
import { ephemeralPort } from "../prng";
import { hostnameToIp } from "../simulation";
import { forwardIntercepted, recordArpPoison } from "../security/offensive/engine-logic";
import type { AttackContext } from "../security/offensive/engine-logic";
import { logStep, hostNicDropsTagged, hostNicDropsForeign, learnArp, learnOnLinkArp, hostReplyPath, emitHostReply, hostHasReturnRoute } from "./shared";
import type { OutgoingFrame } from "./shared";
import { allocateServerDhcpIp } from "./dhcp";
import { handleDot11, handleDot1x } from "./access";

// The helpers the offensive logic (src/security/offensive) needs, injected so
// that module never imports the engine or this file (either would form a cycle).
export const attackCtx: AttackContext = { logStep, processAtComputer };

// ─── Computer processing ─────────────────────────────────────────────────────

export function processAtComputer(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const sim = state.simulation;
  const outgoing: OutgoingFrame[] = [];
  if (device.poweredOff) return outgoing;
  const config = device.config;
  if (!config) return outgoing;
  if (hostNicDropsTagged(device, frame)) return outgoing;
  if (hostNicDropsForeign(device, frame)) return outgoing;   // unicast for another card (review D08)
  // A laptop drives the client side of the 802.11 association handshake.
  if (frame.payload.type === "dot11") return handleDot11(device, frame, fromDeviceId);
  // A host is the 802.1X supplicant (and a server may also be the RADIUS back end).
  if (frame.payload.type === "dot1x") return handleDot1x(device, frame, fromDeviceId);

  frame = { ...frame, srcMac: normaliseMacAddress(frame.srcMac), dstMac: normaliseMacAddress(frame.dstMac) };

  if (frame.payload.type === "arp") {
    const arp = frame.payload as ArpPayload;

    if (arp.operation === "request") {
      // Is this ARP for our IP?
      if (arp.targetIp === config.ipv4Address) {
        // Learn sender
        learnArp(config, arp.senderIp, arp.senderMac);
        logStep(device, "sim-arp", `Received ARP Request for ${arp.targetIp} — sending ARP Reply`);

        // Send ARP reply back
        const reply = createArpReply(config.macAddress || "", config.ipv4Address || "", arp.senderMac, arp.senderIp, frame.vlanTag);
        if (fromDeviceId) outgoing.push({ frame: reply, toDeviceId: fromDeviceId });
      } else {
        logStep(device, "sim-arp", `Received ARP Request for ${arp.targetIp} — not our IP, ignoring`);
      }
    } else if (arp.operation === "reply") {
      // Learn sender
      learnArp(config, arp.senderIp, arp.senderMac);
      recordArpPoison(device, arp, attackCtx);
      logStep(device, "sim-arp", `Received ARP Reply: ${arp.senderIp} is-at ${arp.senderMac}`);

      // Check if we have a pending ICMP to send
      const pendingKey = `${device.id}:${arp.senderIp}`;
      const pending = sim.pendingArp[pendingKey];
      if (pending && pending.length > 0) {
        for (const pf of pending) {
          // Rewrite dstMac now that we know it
          pf.dstMac = arp.senderMac;
          logStep(device, "sim-icmp", `Sending deferred ${frameLabel(pf)} to ${arp.senderIp}`);
          if (fromDeviceId) outgoing.push({ frame: pf, toDeviceId: fromDeviceId });
        }
        delete sim.pendingArp[pendingKey];
      }
    }
  } else if (frame.payload.type === "ipv4") {
    const ipv4 = frame.payload as Ipv4Payload;
    const message = applicationOf(ipv4);   // a UDP datagram's message; otherwise the IP payload itself

    // A routing-protocol packet on the LAN: the switch floods the routers'
    // multicast to every port, so a host hears it — and takes no notice.
    if (ipv4.payload.type === "ospf") {
      logStep(device, "sim-learn", `${frameLabel(frame)} is OSPF, for the routers on this segment (${ipv4.dstIp}) — a host does not listen for it, ignored`);
      return outgoing;
    }
    if (message.type === "rip") {
      logStep(device, "sim-learn", `${frameLabel(frame)} is RIP, for the routers on this segment (${ipv4.dstIp}, UDP port 520) — a host does not listen for it, ignored`);
      return outgoing;
    }

    // IP forwarding (net.ipv4.ip_forward): a frame unicast to OUR MAC but bound
    // for another IP was handed to us — the signature of an arpspoof victim
    // whose ARP cache we poisoned. With forwarding on, relay it toward its true
    // destination from our own (unpoisoned) ARP cache instead of dropping it:
    // the silent MITM the tool is known for, and the ping still succeeds. Off by
    // default; a broadcast/flooded frame (dstMac ≠ our MAC) is never forwarded.
    if (config.ipForward
        && ipv4.dstIp !== config.ipv4Address
        && frame.dstMac === normaliseMacAddress(config.macAddress || "")
        && frame.dstMac !== BROADCAST_MAC) {
      forwardIntercepted(device, config, frame, ipv4, fromDeviceId, outgoing, attackCtx);
      return outgoing;
    }

    if (ipv4.payload.type === "icmp") {
      // Hosts only answer ICMP addressed to their own IP — a frame that leaks
      // here (e.g. flooded unknown unicast) must not be answered for someone else.
      if (ipv4.dstIp !== config.ipv4Address) return outgoing;
      if (ipv4.payload.icmpType === 8) {
        // A reply to a cross-subnet source needs a route back (the default
        // gateway) — without one, a real host cannot answer at all.
        if (!hostHasReturnRoute(config, ipv4.srcIp)) {
          logStep(device, "sim-drop", `Cannot reply to ${ipv4.srcIp} — no route (no default gateway)`);
          return outgoing;
        }
        // ICMP Echo Request — send reply
        logStep(device, "sim-icmp", `Received ICMP Echo Request from ${ipv4.srcIp} — sending Reply`);
        sim.answeredBy = device.id;
        const seq = ipv4.payload.sequence;
        emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac),
          dstMac => createIcmpEchoReply(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, 64, frame.vlanTag, seq),
          fromDeviceId, outgoing, frame.vlanTag);
      } else if (ipv4.payload.icmpType === 0) {
        // ICMP Echo Reply — ping success only if it came from the pinged address.
        if (device.id === sim.originDeviceId && ipv4.srcIp === sim.pingTargetIp) {
          sim.pingSuccess = true;
          sim.pingTtl = ipv4.ttl;
          sim.pingResponderIp = ipv4.srcIp;
          sim.responderId = sim.answeredBy;
          logStep(device, "sim-icmp", `Received ICMP Echo Reply from ${ipv4.srcIp} (TTL=${ipv4.ttl})`);
          // Don't generate outgoing — simulation will end after this step
        }
      } else if (ipv4.payload.icmpType === 11) {
        // ICMP Time-Exceeded — a router dropped the packet at TTL 0 (traceroute hop).
        if (device.id === sim.originDeviceId) {
          sim.pingResponderIp = ipv4.srcIp;
          sim.pingTimeExceeded = true;
          logStep(device, "sim-icmp", `Received ICMP Time-Exceeded from ${ipv4.srcIp}`);
        }
      } else if (ipv4.payload.icmpType === 3) {
        // ICMP Destination Unreachable — a filter REJECTed the flow somewhere
        // along the path (real ping prints this; the run still reads as failed).
        // Recorded apart from pingResponderIp, which traceroute reads as "the hop".
        const quoted = ipv4.payload.original;
        const ours = quoted?.proto !== "udp" || (quoted.flowId === sim.dnsQuery?.srcPort && quoted.dstIp === sim.dnsQuery.serverIp);
        if (device.id === sim.originDeviceId && ours) {
          sim.pingUnreachableFrom = ipv4.srcIp;
          logStep(device, "sim-icmp", `Received ICMP Destination Unreachable from ${ipv4.srcIp}`);
        }
      }
    } else if (ipv4.payload.type === "tcp") {
      const tcp = ipv4.payload as TcpPayload;
      if (ipv4.dstIp !== config.ipv4Address) return outgoing; // not for us
      if (tcp.flags === "syn") {
        if (!hostHasReturnRoute(config, ipv4.srcIp)) {
          logStep(device, "sim-drop", `Cannot answer ${ipv4.srcIp} — no route (no default gateway)`);
          return outgoing;
        }
        // Listener model: no openPorts list = accept on any port; otherwise RST.
        const listening = !Array.isArray(config.openPorts) || config.openPorts.includes(tcp.dstPort);
        learnOnLinkArp(config, ipv4.srcIp, frame.srcMac);
        if (listening) {
          logStep(device, "sim-tcp", `TCP SYN on port ${tcp.dstPort} — sending SYN-ACK`);
          sim.answeredBy = device.id;
          emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac),
            dstMac => createTcpSegment(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, tcp.dstPort, tcp.srcPort, "syn-ack", 64, frame.vlanTag),
            fromDeviceId, outgoing, frame.vlanTag);
        } else {
          logStep(device, "sim-drop", `TCP SYN on closed port ${tcp.dstPort} — sending RST`);
          sim.answeredBy = device.id;
          emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac),
            dstMac => createTcpSegment(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, tcp.dstPort, tcp.srcPort, "rst", 64, frame.vlanTag),
            fromDeviceId, outgoing, frame.vlanTag);
        }
      } else if (tcp.flags === "syn-ack") {
        logStep(device, "sim-tcp", `TCP SYN-ACK from ${ipv4.srcIp}:${tcp.srcPort} — sending ACK (connection established)`);
        if (device.id === sim.originDeviceId) {
          sim.tcpSuccess = true;
          sim.pingResponderIp = ipv4.srcIp;
          sim.responderId = sim.answeredBy;
        }
        outgoing.push({ frame: createTcpSegment(config.macAddress || "", frame.srcMac, config.ipv4Address || "", ipv4.srcIp, tcp.dstPort, tcp.srcPort, "ack", 64, frame.vlanTag), toDeviceId: fromDeviceId! });
        // HTTP: once the connection is up, the client immediately sends its GET.
        if (sim.mode === "http" && device.id === sim.originDeviceId) {
          const host = sim.dnsName || ipv4.srcIp;
          logStep(device, "sim-tcp", `HTTP GET ${sim.httpPath} (Host: ${host})`);
          outgoing.push({ frame: createHttpRequest(config.macAddress || "", frame.srcMac, config.ipv4Address || "", ipv4.srcIp, tcp.dstPort, tcp.srcPort, sim.httpPath, host, 64, frame.vlanTag), toDeviceId: fromDeviceId! });
        }
      } else if (tcp.flags === "rst") {
        if (device.id === sim.originDeviceId) {
          sim.tcpRefused = true;
          sim.refusedBy = sim.answeredBy;
          logStep(device, "sim-drop", `TCP RST from ${ipv4.srcIp}:${tcp.srcPort} — connection refused`);
        }
      } else if (tcp.flags === "ack" && tcp.http?.kind === "request") {
        // Server side: an HTTP GET arrived on the established connection. The web
        // service listens on port 80 — a GET to any other (open) port goes
        // unanswered, like connecting to a port with no HTTP server behind it.
        if (config.httpEnabled && tcp.dstPort === 80) {
          const title = config.httpTitle || `${device.name} — RouteSim web server`;
          logStep(device, "sim-tcp", `HTTP ${tcp.http.method} ${tcp.http.path} → 200 OK`);
          sim.answeredBy = device.id;
          emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac), dstMac => createHttpResponse(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, tcp.dstPort, tcp.srcPort, 200, "OK", title, 64, frame.vlanTag), fromDeviceId, outgoing, frame.vlanTag);
        } else {
          logStep(device, "sim-drop", `HTTP ${tcp.http.method} ${tcp.http.path} on port ${tcp.dstPort} — no web service (no response)`);
        }
      } else if (tcp.flags === "ack" && tcp.http?.kind === "response") {
        // Client side: the HTTP response came back.
        if (device.id === sim.originDeviceId) {
          sim.responderId = sim.answeredBy;
          sim.httpStatus = tcp.http.status ?? null;
          sim.httpStatusText = tcp.http.statusText ?? null;
          sim.httpServerTitle = tcp.http.title ?? null;
          sim.httpSuccess = (tcp.http.status ?? 0) >= 200 && (tcp.http.status ?? 0) < 300;
          logStep(device, "sim-tcp", `HTTP ${tcp.http.status} ${tcp.http.statusText} from ${ipv4.srcIp}`);
        }
      } else if (tcp.flags === "ack") {
        logStep(device, "sim-tcp", `TCP ACK from ${ipv4.srcIp} — handshake complete`);
      }
    } else if (message.type === "dns") {
      const dns = message;
      if (ipv4.dstIp !== config.ipv4Address) return outgoing; // not for us
      if (dns.op === "query") {
        // A query sent to a host that is not a nameserver (a PC named in
        // resolv.conf by mistake). It used to vanish without a word — a stopped
        // dnsmasq was explained, a plain host was not. Nothing listens on
        // UDP/53 here, so answer as a real host does: ICMP Port Unreachable,
        // which the asker's nslookup reads as "connection refused".
        logStep(device, "sim-drop", `DNS query for ${dns.name} — ${device.name} runs no DNS service (UDP/53 closed), sending ICMP Port Unreachable`);
        emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac),
          dstMac => createIcmpDestUnreachable(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, 64, frame.vlanTag, icmpOriginalOf(ipv4)),
          fromDeviceId, outgoing, frame.vlanTag);
        return outgoing;
      }
      const query = sim.dnsQuery;
      if (dns.op === "response" && device.id === sim.originDeviceId && query) {
        const mismatch = dnsAnswerMismatch(ipv4, dns, query);
        if (mismatch) {
          logStep(device, "sim-learn", `DNS answer for ${dns.name} ignored — ${mismatch}`);
          return outgoing;
        }
        query.answered = true;
        const followOn = takeDnsAnswer(device, config, dns.name, dns.address, frame.vlanTag);
        if (fromDeviceId) for (const f of followOn) outgoing.push({ frame: f, toDeviceId: fromDeviceId });
      }
    } else if (message.type === "dhcp") {
      const dhcp = message;
      // Only process DHCP meant for this client
      if (dhcp.clientMac !== config.macAddress) return outgoing;

      if (dhcp.messageType === "offer") {
        // First offer wins: with several DHCP servers on the segment the
        // client requests from whoever answered first and ignores the rest.
        if (sim.dhcpOfferTaken) {
          logStep(device, "sim-dhcp", `Ignoring competing DHCP Offer from ${dhcp.serverIp} (already requesting)`);
          return outgoing;
        }
        sim.dhcpOfferTaken = true;
        logStep(device, "sim-dhcp", `Received DHCP Offer: ${dhcp.assignedIp} from ${dhcp.serverIp}`);
        const request = createDhcpRequest(config.macAddress, dhcp.assignedIp!, dhcp.serverIp!, dhcp.transactionId, frame.vlanTag);
        if (fromDeviceId) outgoing.push({ frame: request, toDeviceId: fromDeviceId });
      } else if (dhcp.messageType === "ack") {
        logStep(device, "sim-dhcp", `Received DHCP ACK: assigned ${dhcp.assignedIp}, gateway ${dhcp.gatewayIp}`);
        assignIpv4(config, dhcp.assignedIp || "");   // a new lease: neighbours forget the address it had
        config.ipSource = "dhcp";
        setPrefix(config, dhcp.prefixLength);   // subnet-mask option (one already in effect is left as it is)
        config.gatewayIpv4Address = dhcp.gatewayIp || "";
        if (dhcp.dnsServerIp) config.dnsServerIp = dhcp.dnsServerIp; // DNS option (6)
        // Learn router MAC in ARP table — but only when the box that answered
        // IS the gateway (server==gateway, the usual router-runs-DHCP case). A
        // standalone DHCP server on a different IP has a different MAC, so
        // binding it to the gateway IP would poison the client's ARP table;
        // there, let the client ARP for its gateway on the first off-subnet send.
        if (dhcp.gatewayIp && dhcp.gatewayIp === dhcp.serverIp && frame.srcMac && frame.srcMac !== BROADCAST_MAC) {
          learnArp(config, dhcp.gatewayIp, frame.srcMac);
        }
        sim.dhcpSuccess = true;
        sim.dhcpAssignedIp = dhcp.assignedIp || null;
        sim.dhcpAssignedGateway = dhcp.gatewayIp || null;
      }
    }
  }

  return outgoing;
}

// Why a DNS answer is not the one this client is waiting for, or null when it
// is. A real resolver checks the same four things (RFC 5452 §9.1): who sent it,
// which of our ports it came to, the transaction id, and the question.
function dnsAnswerMismatch(ipv4: Ipv4Payload, dns: DnsPayload, query: DnsQueryRecord): string | null {
  const ports = transportTuple(ipv4);
  if (query.answered) return "the query was already answered";
  if (ipv4.srcIp !== query.serverIp || ports?.srcPort !== DNS_PORT) return `it came from ${ipv4.srcIp}:${ports?.srcPort}, and the query went to ${query.serverIp}:${DNS_PORT}`;
  if (ports.dstPort !== query.srcPort) return `it is addressed to UDP port ${ports.dstPort}, and the query was sent from port ${query.srcPort}`;
  if (dns.id !== query.id) return "its transaction id is not the query's";
  if (dns.name !== query.name) return `the query asked for ${query.name}`;
  return null;
}

// The origin has its DNS answer, from a nameserver on the wire or from its own
// service (answerOwnAddress). Returns the frames that open the flow the lookup
// was for; none for a bare lookup, an unknown name, or the host's own name.
function takeDnsAnswer(device: Device, config: DeviceConfig, name: string, address: string | null, vlanTag: number | null): EthernetFrame[] {
  const sim = state.simulation;
  if (!address) {
    logStep(device, "sim-drop", `DNS: ${name} — NXDOMAIN (no such name)`);
    return [];
  }
  sim.dnsResolvedIp = address;
  logStep(device, "sim-dns", `DNS: ${name} is ${address}`);
  if (!sim.resolveThen) return [];
  sim.pingTargetIp = address;
  // The name was this host's own: it ends here, as it does when the address is
  // known without asking (review R5).
  if (address === config.ipv4Address) return answerOwnAddress(device, sim.resolveThen, sim.tcpTargetPort);
  const followOn = buildFollowOnFrames(device, config, address, sim.resolveThen, sim.tcpTargetPort, vlanTag);
  if (typeof followOn !== "string") return followOn;
  // The name resolved, and the host has no way to send to the answer. The run
  // has begun, so it cannot be refused: its diagnosis states it, in the words
  // the same flow is refused with when the address is typed (originBlocked).
  sim.originBlocked = followOn;
  logStep(device, "sim-drop", `${followOn} — ${sim.resolveThen === "ping" ? "the ping" : "the connection"} to ${address} is not sent`);
  return [];
}

// A host reaching its OWN address: its network stack answers, and nothing goes
// on the wire — no ARP, no packet. The one place such a flow ends, whether the
// destination was known at the start (beginRun, from PingSetup.loopback) or
// only once a nameserver had answered (above). The second way used to ARP for
// the host's own address, which nobody answers, so `ping A` from A failed with
// Instant DNS off and succeeded with it on (reviews D14, R5). The outcome is
// the one the host would have given a neighbour: the same listener and web
// service rules as the TCP branches above, and for a lookup ("dns": the host is
// its own nameserver) the same DNS service rules as processAtServer.
//
// Only a lookup can lead on to something that does use the wire: the frames
// that open the flow it was for are returned, for the caller to send.
export function answerOwnAddress(device: Device, flow: "ping" | "tcp" | "http" | "dns", port: number | null): EthernetFrame[] {
  const sim = state.simulation;
  const config = device.config;
  const ip = config.ipv4Address || "";
  const own = `${ip} is this host's own address`;
  if (flow === "dns") {
    const name = sim.dnsName || "";
    if (device.type !== "server") {
      // What ICMP Port Unreachable tells a neighbour who asks a plain host.
      sim.pingUnreachableFrom = ip;
      logStep(device, "sim-drop", `DNS query for ${name} — ${own}, and ${device.name} runs no DNS service (UDP/53 closed) — connection refused by ${device.name} itself, nothing is sent on the wire`);
      return [];
    }
    if (dnsServiceStopped(device, config, name)) return [];
    logStep(device, "sim-dns", `${own} — ${device.name}'s own dnsmasq takes the query for ${name}, nothing is sent on the wire`);
    return takeDnsAnswer(device, config, name, lookUpInZone(device, config, name), null);
  }
  sim.pingTargetIp = ip;
  if (flow === "ping") {
    sim.pingSuccess = true;
    sim.pingTtl = 64;
    sim.pingResponderIp = ip;
    sim.responderId = device.id;
    logStep(device, "sim-icmp", `${own} — answered by ${device.name} itself, nothing is sent on the wire`);
    return [];
  }
  const to = port ?? 80;
  if (Array.isArray(config.openPorts) && !config.openPorts.includes(to)) {
    sim.tcpRefused = true;
    sim.refusedBy = device.id;
    logStep(device, "sim-drop", `${own}, and port ${to} on it is closed — connection refused by ${device.name} itself, nothing is sent on the wire`);
    return [];
  }
  sim.tcpSuccess = true;
  sim.pingResponderIp = ip;
  sim.responderId = device.id;
  logStep(device, "sim-tcp", `${own} — connected to port ${to} on ${device.name} itself, nothing is sent on the wire`);
  if (flow !== "http") return [];
  if (!config.httpEnabled || to !== 80) {
    logStep(device, "sim-drop", `HTTP GET ${sim.httpPath} on port ${to} — no web service (no response)`);
    return [];
  }
  sim.httpStatus = 200;
  sim.httpStatusText = "OK";
  sim.httpServerTitle = config.httpTitle || `${device.name} — RouteSim web server`;
  sim.httpSuccess = true;
  logStep(device, "sim-tcp", `HTTP GET ${sim.httpPath} → 200 OK, from ${device.name} itself`);
  return [];
}

// After a DNS answer, the origin host starts the flow it resolved the name
// for: an ICMP echo (ping) or a TCP SYN (nc). The next hop is the decision the
// setup builders make for a typed address — hostRoute, including its refusal of
// a gateway outside the host's subnet (consolidation review 1) — with the real
// frame buffered behind an ARP request when the MAC is unknown. A string is the
// refusal, worded as the builders word it.
function buildFollowOnFrames(device: Device, config: DeviceConfig, dstIp: string, then: "ping" | "tcp" | "http", port: number | null, vlanTag: number | null): EthernetFrame[] | string {
  const sim = state.simulation;
  // The origin host just received a DNS answer addressed to it, so both are set
  // (the `|| ""` is the same fallback the other host handlers use).
  const srcIp = config.ipv4Address || "";
  const srcMac = config.macAddress || "";
  const route = hostRoute(config, dstIp);
  if (route.via === "unreachable") return `Network is unreachable (${route.reason})`;
  const nextHopIp = route.via === "local" ? dstIp : route.nextHop;   // "local" is answered before this is asked (takeDnsAnswer)
  const srcPort = ephemeralPort();
  // tcp and http both open with a SYN (HTTP sends its GET once established); ping is ICMP.
  const make = (dstMac: string) => then === "ping"
    ? createIcmpEchoRequest(srcMac, dstMac, srcIp, dstIp, 64, vlanTag)
    : createTcpSegment(srcMac, dstMac, srcIp, dstIp, srcPort, port ?? 80, "syn", 64, vlanTag);
  const arpEntry = (config.arpTable || []).find((e) => e.ipv4Address === nextHopIp);
  if (arpEntry) return [make(arpEntry.macAddress)];
  const pendingKey = `${device.id}:${nextHopIp}`;
  if (!sim.pendingArp[pendingKey]) sim.pendingArp[pendingKey] = [];
  sim.pendingArp[pendingKey].push(make("00:00:00:00:00:00"));
  return [createArpRequest(srcMac, srcIp, nextHopIp, vlanTag)];
}

// Relay an intercepted frame (net.ipv4.ip_forward on): the host forwards an
// IPv4 frame addressed to its MAC but bound for another IP — issue #4. A real
// host router: decrement TTL, rewrite the source MAC to its own, resolve the
// true next hop from its OWN (unpoisoned) ARP cache, and send it back out the
// one NIC toward that hop. The source/destination IPs are untouched (no NAT),
// so the victim's traffic reaches its destination and the reply still returns —
// a silent man-in-the-middle. A cold next-hop MAC is ARP-resolved first (the
// frame buffered in pendingArp, flushed by the host's ARP-reply handler).
// ─── Server processing (dnsmasq: DNS + DHCP) ─────────────────────────────────

// The server's DNS service, asked by a neighbour's query (processAtServer) or by
// the server itself (answerOwnAddress). A stopped dnsmasq answers neither.
function dnsServiceStopped(device: Device, config: DeviceConfig, name: string): boolean {
  if (config.dnsmasqRunning !== false) return false;
  logStep(device, "sim-drop", `DNS query for ${name} — dnsmasq is not running`);
  return true;
}

// Manual A-records first, then the auto-zone: any device's hostname resolves to
// its IP without a configured record. Null is NXDOMAIN.
function lookUpInZone(device: Device, config: DeviceConfig, name: string): string | null {
  const record = (config.dnsRecords || []).find(r => r.name === name.toLowerCase());
  const address = record?.ip ?? hostnameToIp(name);
  logStep(device, address ? "sim-dns" : "sim-drop",
    address ? `DNS query: ${name} → ${address}` : `DNS query: ${name} — NXDOMAIN`);
  return address;
}

// A server is a host that also runs dnsmasq. Service frames (DNS queries to
// its address, DHCP broadcasts) are answered here; everything else — ARP,
// ICMP, TCP, its own client flows — falls through to the host handler.
export function processAtServer(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const config = device.config;
  if (!device.poweredOff && config && (hostNicDropsTagged(device, frame) || hostNicDropsForeign(device, frame))) return [];   // its services sit behind the same card
  if (!device.poweredOff && config && frame.payload.type === "ipv4") {
    const ipv4 = frame.payload as Ipv4Payload;
    const message = applicationOf(ipv4);
    const running = config.dnsmasqRunning !== false;

    // DHCP: dnsmasq serves leases once a dhcp-range is configured.
    if (running && ipv4.dstIp === "255.255.255.255" && message.type === "dhcp"
        && config.dhcpRangeStart && config.dhcpRangeEnd && config.ipv4Address) {
      return handleServerDhcp(device, fromDeviceId!, message, frame);
    }

    // DNS: answer A-record queries addressed to this server.
    if (message.type === "dns" && message.op === "query" && ipv4.dstIp === config.ipv4Address) {
      if (dnsServiceStopped(device, config, message.name)) return [];
      if (!hostHasReturnRoute(config, ipv4.srcIp)) {
        logStep(device, "sim-drop", `Cannot answer ${ipv4.srcIp} — no route (no default gateway)`);
        return [];
      }
      learnOnLinkArp(config, ipv4.srcIp, frame.srcMac);
      const dns = message;
      const clientPort = transportTuple(ipv4)?.srcPort;   // the answer goes back to the port that asked
      const address = lookUpInZone(device, config, dns.name);
      const out: OutgoingFrame[] = [];
      emitHostReply(device, config, hostReplyPath(config, ipv4.srcIp, frame.srcMac),
        dstMac => createDnsResponse(config.macAddress || "", dstMac, config.ipv4Address || "", ipv4.srcIp, dns.name, address, dns.id, 64, frame.vlanTag, clientPort),
        fromDeviceId, out, frame.vlanTag);
      return out;
    }
  }
  return processAtComputer(device, frame, fromDeviceId);
}

// The dnsmasq DHCP side: offer an address from the configured dhcp-range,
// ACK requests addressed to this server, and hand out the subnet mask, the
// router option (option:router, defaulting to the server itself — dnsmasq's
// own default) and this server as the nameserver (option 6).
function handleServerDhcp(device: Device, fromDeviceId: string, dhcp: DhcpPayload, frame: EthernetFrame): OutgoingFrame[] {
  const outgoing: OutgoingFrame[] = [];
  const config = device.config;
  const serverIp = config.ipv4Address || "";
  const routerIp = config.dhcpRouterIp || serverIp;

  if (dhcp.messageType === "discover") {
    const allocatedIp = allocateServerDhcpIp(device, dhcp.clientMac);
    if (!allocatedIp) {
      logStep(device, "sim-drop", `DHCP Discover from ${dhcp.clientMac}: no addresses available in dhcp-range`);
      return outgoing;
    }
    logStep(device, "sim-dhcp", `DHCP Discover from ${dhcp.clientMac} — offering ${allocatedIp}`);
    const offer = createDhcpOffer(config.macAddress || "", serverIp, dhcp.clientMac, allocatedIp,
      dhcp.transactionId, frame.vlanTag, prefixOf(config), routerIp, serverIp);
    outgoing.push({ frame: offer, toDeviceId: fromDeviceId });
  } else if (dhcp.messageType === "request") {
    // Only ACK requests addressed to this server (the client may have taken a
    // competing server's offer).
    if (dhcp.serverIp && dhcp.serverIp !== serverIp) return outgoing;
    const requestedIp = dhcp.requestedIp || "";
    if (!Array.isArray(config.dhcpLeases)) config.dhcpLeases = [];
    config.dhcpLeases = normaliseDhcpLeases(config.dhcpLeases);
    const existingLease = config.dhcpLeases.find(l => l.macAddress === dhcp.clientMac);
    if (existingLease) existingLease.ipv4Address = requestedIp;
    else config.dhcpLeases.push({ macAddress: dhcp.clientMac, ipv4Address: requestedIp });
    learnArp(config, requestedIp, dhcp.clientMac);
    logStep(device, "sim-dhcp", `DHCP Request from ${dhcp.clientMac} for ${requestedIp} — sending ACK`);
    const ack = createDhcpAck(config.macAddress || "", serverIp, dhcp.clientMac, requestedIp,
      dhcp.transactionId, frame.vlanTag, prefixOf(config), routerIp, serverIp);
    outgoing.push({ frame: ack, toDeviceId: fromDeviceId });
  }

  return outgoing;
}
