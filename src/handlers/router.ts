/**
 * Layer 3 devices: `processAtRouter` (ARP, DHCP, TTL, routing, NAT, filtering) and the `processAtInternet` transit cloud.
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { EthernetFrame, ArpPayload, Ipv4Payload, DhcpPayload, TcpPayload, RouterInterface, Device } from "../types";
import { state } from "../state";
import { getDevice, linkedPortsFor } from "../devices";
import { normaliseDhcpLeases } from "../normalise";
import { sameSubnet, prefixOf, normaliseMacAddress, deriveMac, internetGatewayIp } from "../utils";
import { createArpRequest, createArpReply, createIcmpEchoReply, createIcmpTimeExceeded, icmpOriginalOf, createDhcpOffer, createDhcpAck, BROADCAST_MAC, frameLabel } from "../frame";
import { applicationOf, transportTuple } from "../transport/wire";
import { recordArpPoison } from "../security/offensive/engine-logic";
import { routingLookup, buildRoutingTable } from "../routing";
import { logStep, noteArpDrop, isGroupMac, learnRouterArp, ifaceName, holdForArp } from "./shared";
import type { OutgoingFrame } from "./shared";
import { firewallUsesConntrack, connectionState, trackConnection, rejectResponse, evaluateFirewall } from "./firewall";
import { natTranslateOutbound, natRestoreInbound, dnatInbound, dnatReturn } from "./nat";
import { allocateDhcpIp } from "./dhcp";
import { attackCtx } from "./host";
import { handleOspfPacket } from "./ospf";
import { handleRipPacket } from "./rip";

// ─── Red Team (attacker) processing ──────────────────────────────────────────

// A Red Team host is a normal host that also tallies attack results: during an
// "attack" run, replies addressed to it record open ports (SYN-ACK), closed
// ports (RST), and live hosts (ICMP echo reply). Everything else — ARP
// resolution that flushes the deferred scan/sweep frames, being pinged — is
// ordinary host behaviour (processAtComputer).

// ─── Internet cloud (L3 transit between routers) ─────────────────────────────

// A router's interface facing the cloud — the one whose peer is this Internet
// device (a primary interface, not a VLAN sub-interface). Read straight off the
// normalised config (its macAddress is already populated), so this stays cheap
// on the per-frame path.
function internetFacingIface(router: Device, internetId: string): RouterInterface | undefined {
  const ifaces: RouterInterface[] = (router.config?.interfaces as RouterInterface[]) || [];
  return ifaces.find((i) => i.peerId === internetId && i.vlanTag == null);
}

// Whether `ip` is a gateway address the cloud presents on one of its links —
// the highest host address of a connected router's public subnet.
function isInternetGatewayIp(internetId: string, ports: ReturnType<typeof linkedPortsFor>, ip: string): boolean {
  for (const port of ports) {
    const peer = port?.peer;
    if (!peer || peer.type !== "router") continue;
    const wan = internetFacingIface(peer, internetId);
    if (wan?.ipv4Address && internetGatewayIp(wan.ipv4Address, prefixOf(wan)) === ip) return true;
  }
  return false;
}

// The internet cloud is NOT an L2 bridge — it represents the public internet and
// routes IPv4 between the routers cabled to it, each on its own public subnet.
// It presents a gateway address per link (answering ARP for it, so a connected
// router can default-route to it) and forwards each packet to the router whose
// public (WAN) subnet owns the destination. It does not bridge, MAC-learn, or
// flood. Unroutable destinations are dropped (no router on the internet owns
// them). One L3 hop: TTL is decremented, and an expired packet earns an ICMP
// Time-Exceeded from the gateway the cloud presents to the sender — so
// traceroute sees the cloud as a single hop standing in for the many real ones.
// That gateway answers ping (and refuses everything else, with the reason).
export function processAtInternet(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  if (device.poweredOff) return [];
  const out: OutgoingFrame[] = [];
  const cloudMac = deriveMac(device.id);          // the gateway MAC the cloud presents on every link
  const ports = linkedPortsFor(device.id);

  // ARP: answer for our gateway address on the asking router's WAN subnet, so
  // the router can resolve its default next-hop (us).
  if (frame.payload.type === "arp") {
    const arp = frame.payload;
    if (arp.operation !== "request" || !fromDeviceId) return out;
    const ingress = getDevice(fromDeviceId);
    if (!ingress || ingress.type !== "router") return out;
    const wan = internetFacingIface(ingress, device.id);
    if (!wan?.ipv4Address) return out;
    const gw = internetGatewayIp(wan.ipv4Address, prefixOf(wan));
    if (gw && arp.targetIp === gw) {
      logStep(device, "sim-arp", `ARP: ${gw} is-at ${cloudMac} (internet gateway) → ${ingress.name}`);
      out.push({ frame: createArpReply(cloudMac, gw, arp.senderMac, arp.senderIp, frame.vlanTag), toDeviceId: fromDeviceId });
    }
    return out;
  }

  if (frame.payload.type !== "ipv4") return out;  // the cloud only routes IPv4
  const ipv4 = frame.payload;
  // Same L2 admission as a router: only a frame sent to the gateway MAC the
  // cloud presents is a request to route it.
  const dstMac = normaliseMacAddress(frame.dstMac);
  if (dstMac !== cloudMac) {
    logStep(device, "sim-learn", `${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} is for ${dstMac}, not the internet gateway MAC ${cloudMac} — not ours to route, ignoring`);
    return out;
  }

  // Addressed to the cloud itself: one of the gateway addresses it presents.
  // It answers ARP for that address and sources Time-Exceeded from it (it is a
  // traceroute hop), so it answers ping there too — the routing loop below
  // skips the sender's own subnet, and an echo to the gateway used to fall
  // through to "No route to <gateway> on the internet". Nothing else is served
  // at the gateway, and it says so as a router does for its own address.
  if (fromDeviceId && isInternetGatewayIp(device.id, ports, ipv4.dstIp)) {
    const inner = applicationOf(ipv4);
    if (inner.type === "icmp" && inner.icmpType === 8) {
      logStep(device, "sim-icmp", `Received ICMP Echo Request for the internet gateway (${ipv4.dstIp}) — sending Reply`);
      state.simulation.answeredBy = device.id;
      out.push({ frame: createIcmpEchoReply(cloudMac, frame.srcMac, ipv4.dstIp, ipv4.srcIp, 64, null, inner.sequence), toDeviceId: fromDeviceId });
    } else if ((inner.type === "tcp" && inner.flags === "syn") || (inner.type === "dns" && inner.op === "query") || inner.type === "bytes") {
      logStep(device, "sim-drop", inner.type === "tcp"
        ? `TCP SYN to ${ipv4.dstIp}:${inner.dstPort} — the internet gateway answers ping only, no service listens there; sending RST`
        : inner.type === "bytes" ? `UDP data to ${ipv4.dstIp}:${transportTuple(ipv4)?.dstPort} — the internet gateway answers ping only, no service listens there; sending ICMP Port Unreachable`
        : `DNS query to ${ipv4.dstIp} — the internet gateway answers ping only, it runs no DNS service (UDP/53 closed); sending ICMP Port Unreachable`);
      const resp = rejectResponse(frame, ipv4, cloudMac, ipv4.dstIp, null, fromDeviceId, device.id);
      if (resp) out.push(resp);
    } else {
      logStep(device, "sim-drop", `${frameLabel(frame)} addressed to the internet gateway itself (${ipv4.dstIp}) — it answers ping only, dropped`);
    }
    return out;
  }

  // Route by destination: hand the frame to the connected router whose public
  // subnet owns the destination address (or is the destination itself).
  for (const port of ports) {
    const peer = port?.peer;
    if (!peer || peer.id === fromDeviceId || peer.type !== "router") continue;
    const wan = internetFacingIface(peer, device.id);
    if (!wan?.ipv4Address) continue;
    if (ipv4.dstIp === wan.ipv4Address || sameSubnet(ipv4.dstIp, wan.ipv4Address, prefixOf(wan))) {
      if (ipv4.ttl <= 1) {
        // One L3 hop: an expired packet earns an ICMP Time-Exceeded from the
        // gateway the cloud presents to the sending router — so the internet
        // shows up as a real traceroute hop, not a silent gap.
        const ingress = fromDeviceId ? getDevice(fromDeviceId) : undefined;
        const ingressWan = ingress?.type === "router" ? internetFacingIface(ingress, device.id) : undefined;
        const gwIp = ingressWan?.ipv4Address ? internetGatewayIp(ingressWan.ipv4Address, prefixOf(ingressWan)) : null;
        if (gwIp && fromDeviceId) {
          logStep(device, "sim-drop", `TTL expired on the internet for ${ipv4.dstIp} — sending ICMP Time-Exceeded to ${ipv4.srcIp}`);
          out.push({ frame: createIcmpTimeExceeded(cloudMac, frame.srcMac, gwIp, ipv4.srcIp, 64, null, icmpOriginalOf(ipv4)), toDeviceId: fromDeviceId });
        } else {
          logStep(device, "sim-drop", `TTL expired on the internet for ${ipv4.dstIp} — dropping`);
        }
        return out;
      }
      const routed: EthernetFrame = {
        ...frame,
        id: frame.id + "-inet",
        srcMac: cloudMac,
        dstMac: wan.macAddress || deriveMac(peer.id),
        vlanTag: null,
        payload: { ...ipv4, ttl: ipv4.ttl - 1 }
      };
      logStep(device, "sim-forward", `Internet routes ${ipv4.srcIp}→${ipv4.dstIp} → ${peer.name} (TTL ${ipv4.ttl}→${ipv4.ttl - 1})`);
      out.push({ frame: routed, toDeviceId: peer.id });
      return out;
    }
  }
  logStep(device, "sim-drop", `No route to ${ipv4.dstIp} on the internet — dropping`);
  return out;
}

// ─── Router processing ──────────────────────────────────────────────────────

export function processAtRouter(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const outgoing: OutgoingFrame[] = [];
  if (device.poweredOff) return outgoing;
  const config = device.config;
  if (!config?.interfaces) return outgoing;

  frame = { ...frame, srcMac: normaliseMacAddress(frame.srcMac), dstMac: normaliseMacAddress(frame.dstMac) };

  // Find ingress interface — support sub-interfaces (multiple ifaces with same peerId, different vlanTag)
  const ifaces: RouterInterface[] = config.interfaces;
  let ingressIface = null;
  if (fromDeviceId) {
    const peerIfaces = ifaces.filter((iface) => iface.peerId === fromDeviceId);
    // The frame belongs to the entry that carries its tag — the port's own
    // (untagged) entry for an untagged frame, a sub-interface for a tagged
    // one. Always: the check used to run only when the port had more than one
    // entry, so a port with a single sub-interface answered untagged hosts and
    // learned from frames of any VLAN (review D04). Two interfaces on the same
    // segment (two cables to one hub or switch) share a tag, so prefer the one
    // the frame is addressed to — the L2 admission below checks that MAC.
    const tag = frame.vlanTag ?? null;
    const sameTag = peerIfaces.filter((iface) => (iface.vlanTag ?? null) === tag);
    ingressIface = sameTag.find((iface) => normaliseMacAddress(iface.macAddress || "") === frame.dstMac) ?? sameTag[0] ?? null;
    if (!ingressIface && peerIfaces.length) {
      // Nothing is processed and nothing is learned: say which VLANs the port does answer for.
      const port = ifaceName(device, peerIfaces[0]).split(".")[0];
      const tags = peerIfaces.map((iface) => iface.vlanTag).filter((t): t is number => t != null).sort((a, b) => a - b);
      const subs = tags.length === 1 ? `the sub-interface for VLAN ${tags[0]}` : `the sub-interfaces for VLAN ${tags.join(", ")}`;
      const reason = tag == null
        ? `it arrived untagged on ${port}, which has only ${subs} (an untagged frame belongs to the port's own address)`
        : `it is tagged VLAN ${tag} and ${port} has no sub-interface for that VLAN (it has ${tags.length ? `VLAN ${tags.join(", ")}` : "none"})`;
      logStep(device, "sim-drop", `Dropped ${frameLabel(frame)} — ${reason}`);
      noteArpDrop(frame, device, tag == null
        ? `${device.name}'s ${port} answers only for VLAN ${tags.join(", ")} and the frame arrived untagged`
        : `${device.name}'s ${port} has no sub-interface for VLAN ${tag}`);
      return outgoing;
    }
  }

  if (!ingressIface) {
    logStep(device, "sim-drop", `Received frame but no matching interface for peer`);
    return outgoing;
  }

  if (frame.payload.type === "arp") {
    return handleRouterArp(device, frame, ifaces, ingressIface, fromDeviceId!);
  } else if (frame.payload.type === "ipv4") {
    const ipv4 = frame.payload as Ipv4Payload;
    const message = applicationOf(ipv4);
    const ifaceMac = normaliseMacAddress(ingressIface.macAddress || "");

    // L2 admission, as a real NIC filters: a router takes up an IPv4 frame only
    // when it is addressed to the ingress interface's MAC, or to a link-layer
    // group address (broadcast/multicast). A unicast frame for another host —
    // repeated by a hub, or flooded by a switch that has not learned the
    // destination yet — is not ours to route: routing it would hand the real
    // recipient a duplicate with TTL already decremented.
    const groupAddressed = isGroupMac(frame.dstMac);
    if (frame.dstMac !== ifaceMac && !groupAddressed) {
      logStep(device, "sim-learn", `${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} is for ${frame.dstMac}, not this interface's MAC ${ifaceMac} — not ours to route, ignoring`);
      return outgoing;
    }

    // A routing-protocol packet is for the routers on this segment: taken up
    // here (or ignored, with the reason), never routed onward.
    if (ipv4.payload.type === "ospf") return handleOspfPacket(device, frame, ipv4, ingressIface);
    if (message.type === "rip") return handleRipPacket(device, frame, ipv4, ingressIface);

    // Handle broadcast DHCP messages before any routing
    if (ipv4.dstIp === "255.255.255.255" && message.type === "dhcp") {
      return handleRouterDhcp(device, ingressIface, fromDeviceId!, message, ipv4);
    }

    // A link-layer broadcast/multicast is delivered to every station on the
    // segment; a router never forwards it beyond that segment (only a frame
    // sent to its own MAC is a request to route).
    if (groupAddressed) {
      logStep(device, "sim-learn", `${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} was sent to link-layer ${frame.dstMac === BROADCAST_MAC ? "broadcast" : "multicast"} — a router does not route it off the segment, ignoring`);
      return outgoing;
    }

    return routeIpv4Frame(device, frame, ifaces, ingressIface, fromDeviceId!, ipv4);
  }

  return outgoing;
}

function handleRouterArp(device: Device, frame: EthernetFrame, ifaces: RouterInterface[], ingressIface: RouterInterface, fromDeviceId: string): OutgoingFrame[] {
  const sim = state.simulation;
  const outgoing: OutgoingFrame[] = [];
  const arp = frame.payload as ArpPayload;

  if (arp.operation === "request" && arp.targetIp === ingressIface.ipv4Address) {
    learnRouterArp(ingressIface, arp.senderIp, arp.senderMac);
    logStep(device, "sim-arp", `Received ARP Request for ${arp.targetIp} on ${ifaceName(device, ingressIface)} — sending Reply`);
    const reply = createArpReply(
      ingressIface.macAddress, ingressIface.ipv4Address,
      arp.senderMac, arp.senderIp, ingressIface.vlanTag ?? null
    );
    outgoing.push({ frame: reply, toDeviceId: fromDeviceId });
  } else if (arp.operation === "reply") {
    // Learn only from a reply meant for this interface: one sent to its MAC (the
    // answer to our own request), or a broadcast (gratuitous) reply that
    // refreshes an entry we already hold or are resolving — as Linux does with
    // arp_accept off. A reply unicast to another host (repeated by a hub, or
    // flooded) is not ours: learning from it would let any on-link exchange
    // write the router's cache.
    const pendingKey = `${device.id}:${arp.senderIp}`;
    const pending = sim.pendingArp[pendingKey];
    const ifaceMac = normaliseMacAddress(ingressIface.macAddress || "");
    const known = (ingressIface.arpTable || []).some((e) => e.ipv4Address === arp.senderIp);
    const forUs = frame.dstMac === ifaceMac
      || (frame.dstMac === BROADCAST_MAC && (known || !!pending?.length));
    if (!forUs) {
      logStep(device, "sim-learn", `ARP Reply ${arp.senderIp} is-at ${arp.senderMac} is for ${frame.dstMac}, not this interface's MAC ${ifaceMac} — not learned, ignoring`);
      return outgoing;
    }
    learnRouterArp(ingressIface, arp.senderIp, arp.senderMac);
    recordArpPoison(device, arp, attackCtx);
    logStep(device, "sim-arp", `Received ARP Reply on ${ifaceName(device, ingressIface)}: ${arp.senderIp} is-at ${arp.senderMac}`);

    // Check for buffered frames
    if (pending && pending.length > 0) {
      const table = buildRoutingTable(device); // build once for the whole flush
      for (const pf of pending) {
        if (pf.payload.type !== "ipv4") continue; // only IPv4 frames are ever buffered for ARP
        const ipv4 = pf.payload;
        // Re-run the routing decision: the buffered frame may be destined for a
        // network reached VIA the next-hop we just resolved (static/RIP route),
        // so the egress lookup must use the route, not the final destination.
        const route = routingLookup(device, ipv4.dstIp, table);
        if (route && route.nextHopIp === arp.senderIp) {
          // A fresh frame with a fresh payload, as the immediate-forward path
          // builds: the buffered frame shares its payload object with the
          // inbound frame the capture, the wire's history and the inspector
          // still hold, so decrementing the TTL in place rewrote those rows
          // too (PC→router shown at TTL 63).
          const forwarded: EthernetFrame = {
            ...pf,
            srcMac: route.egressIface.macAddress,
            dstMac: arp.senderMac,
            vlanTag: route.egressIface.vlanTag ?? null,
            payload: { ...ipv4, ttl: ipv4.ttl - 1 }
          };
          logStep(device, "sim-forward", `Forward deferred ${frameLabel(pf)} to ${ipv4.dstIp} via ${ifaceName(device, route.egressIface)} (TTL ${ipv4.ttl}→${ipv4.ttl - 1})`);
          outgoing.push({ frame: forwarded, toDeviceId: route.egressIface.peerId });
        } else {
          logStep(device, "sim-drop", `Deferred frame to ${ipv4.dstIp}: no route via ${arp.senderIp} — dropping`);
        }
      }
      delete sim.pendingArp[pendingKey];
    }
  } else {
    logStep(device, "sim-arp", `Received ARP for ${arp.targetIp} — not our IP, ignoring`);
  }

  return outgoing;
}

function handleRouterDhcp(device: Device, ingressIface: RouterInterface, fromDeviceId: string, dhcp: DhcpPayload, ipv4: Ipv4Payload): OutgoingFrame[] {
  const outgoing: OutgoingFrame[] = [];

  if (dhcp.messageType === "discover") {
    const allocatedIp = allocateDhcpIp(ingressIface, device, dhcp.clientMac);
    if (!allocatedIp) {
      logStep(device, "sim-drop", `DHCP Discover from ${dhcp.clientMac}: no addresses available`);
      return outgoing;
    }
    logStep(device, "sim-dhcp", `DHCP Discover from ${dhcp.clientMac} — offering ${allocatedIp}`);
    const offer = createDhcpOffer(
      ingressIface.macAddress, ingressIface.ipv4Address,
      dhcp.clientMac, allocatedIp, dhcp.transactionId, ingressIface.vlanTag ?? null,
      prefixOf(ingressIface)
    );
    outgoing.push({ frame: offer, toDeviceId: fromDeviceId });
  } else if (dhcp.messageType === "request") {
    // Only ACK requests addressed to this server — the client may have taken
    // a competing DHCP server's offer (its Request names that server).
    if (dhcp.serverIp && dhcp.serverIp !== ingressIface.ipv4Address) return outgoing;
    const requestedIp = dhcp.requestedIp || "";
    // Record lease
    if (!ingressIface.dhcpLeases) ingressIface.dhcpLeases = [];
    ingressIface.dhcpLeases = normaliseDhcpLeases(ingressIface.dhcpLeases);
    const existingLease = ingressIface.dhcpLeases.find((l) => l.macAddress === dhcp.clientMac);
    if (existingLease) {
      existingLease.ipv4Address = requestedIp;
    } else {
      ingressIface.dhcpLeases.push({ macAddress: dhcp.clientMac, ipv4Address: requestedIp });
    }
    learnRouterArp(ingressIface, requestedIp, dhcp.clientMac);
    logStep(device, "sim-dhcp", `DHCP Request from ${dhcp.clientMac} for ${requestedIp} — sending ACK`);
    const ack = createDhcpAck(
      ingressIface.macAddress, ingressIface.ipv4Address,
      dhcp.clientMac, requestedIp, dhcp.transactionId, ingressIface.vlanTag ?? null,
      prefixOf(ingressIface)
    );
    outgoing.push({ frame: ack, toDeviceId: fromDeviceId });
  }

  return outgoing;
}

function routeIpv4Frame(device: Device, frame: EthernetFrame, ifaces: RouterInterface[], ingressIface: RouterInterface, fromDeviceId: string, ipv4: Ipv4Payload): OutgoingFrame[] {
  const sim = state.simulation;
  const outgoing: OutgoingFrame[] = [];

  // NAT return path: traffic addressed to an outside interface IP may belong
  // to a translated flow — restore the inside endpoint and route it onward.
  const restored = natRestoreInbound(device, ipv4, ifaces);
  if (restored) {
    logStep(device, "sim-nat", `NAT ${ipv4.dstIp} → ${restored.dstIp} (un-PAT return flow)`);
    ipv4 = restored;
    frame = { ...frame, payload: restored };
  } else {
    // DNAT (static port-forward): a new connection to a published outside
    // IP:port is redirected to the inside server before the self/route decision,
    // so the packet is forwarded on rather than consumed by the router.
    const forwarded = dnatInbound(device, ipv4);
    if (forwarded) {
      const tcp = ipv4.payload as TcpPayload;
      logStep(device, "sim-nat", `NAT ${ipv4.dstIp}:${tcp.dstPort} → ${forwarded.dstIp}:${(forwarded.payload as TcpPayload).dstPort} (port-forward)`);
      ipv4 = forwarded;
      frame = { ...frame, payload: forwarded };
    }
  }

  // Check if it's for the router itself (e.g., ping the router's interface IP)
  const selfIface = ifaces.find((iface) => iface.ipv4Address === ipv4.dstIp);
  if (selfIface) {
    // Router-destined traffic traverses the INPUT chain (netfilter is always
    // present on a router; an empty ruleset accepts).
    const inStateful = firewallUsesConntrack(device);
    const inputConn = inStateful ? connectionState(device, ipv4) : "new";
    const inputVerdict = evaluateFirewall(device, ipv4, "input", inputConn);
    if (inputVerdict !== "accept") {
      logStep(device, "sim-drop", `Firewall ${inputVerdict.toUpperCase()} ${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} (${inStateful ? `INPUT, ${inputConn}` : "INPUT"})`);
      if (inputVerdict === "reject") {
        const resp = rejectResponse(frame, ipv4, ingressIface.macAddress, selfIface.ipv4Address, ingressIface.vlanTag ?? null, fromDeviceId);
        if (resp) outgoing.push(resp);
      }
      return outgoing;
    }
    if (inStateful) trackConnection(device, ipv4);
    const inner = applicationOf(ipv4);
    if (inner.type === "icmp" && inner.icmpType === 8) {
      logStep(device, "sim-icmp", `Received ICMP Echo Request for self (${ipv4.dstIp}) — sending Reply`);
      state.simulation.answeredBy = device.id;
      const reply = createIcmpEchoReply(
        ingressIface.macAddress, frame.srcMac,
        ipv4.dstIp, ipv4.srcIp,
        64, ingressIface.vlanTag ?? null, inner.sequence
      );
      outgoing.push({ frame: reply, toDeviceId: fromDeviceId });
    } else if ((inner.type === "tcp" && inner.flags === "syn") || (inner.type === "dns" && inner.op === "query") || inner.type === "bytes") {
      // INPUT accepted it, but nothing on the router listens — answer the way a
      // real kernel does (TCP RST / ICMP Port Unreachable), so `nc` reads
      // "refused" rather than timing out like a DROP would.
      logStep(device, "sim-drop", inner.type === "tcp"
        ? `TCP SYN to ${ipv4.dstIp}:${inner.dstPort} — no service listens on this port of the router, sending RST`
        : inner.type === "bytes" ? `UDP data to ${ipv4.dstIp}:${transportTuple(ipv4)?.dstPort} — no service listens on this port of the router, sending ICMP Port Unreachable`
        : `DNS query to ${ipv4.dstIp} — the router runs no DNS service (UDP/53 closed), sending ICMP Port Unreachable`);
      const resp = rejectResponse(frame, ipv4, ingressIface.macAddress, selfIface.ipv4Address, ingressIface.vlanTag ?? null, fromDeviceId, device.id);
      if (resp) outgoing.push(resp);
    } else {
      logStep(device, "sim-drop", `${frameLabel(frame)} addressed to the router itself (${ipv4.dstIp}) — nothing on the router handles it, dropped`);
    }
    return outgoing;
  }

  // TTL check happens BEFORE the forwarding decision (as on a real router): when
  // it expires, drop the packet and — if the ingress interface has an address —
  // send an ICMP Time-Exceeded back to the source. This is exactly the signal
  // traceroute relies on to discover each hop, regardless of whether the
  // destination is routable.
  if (ipv4.ttl <= 1) {
    if (ingressIface.ipv4Address) {
      logStep(device, "sim-drop", `TTL expired for packet to ${ipv4.dstIp} — sending ICMP Time-Exceeded to ${ipv4.srcIp}`);
      const timeExceeded = createIcmpTimeExceeded(
        ingressIface.macAddress, frame.srcMac,
        ingressIface.ipv4Address, ipv4.srcIp,
        64, ingressIface.vlanTag ?? null,
        icmpOriginalOf(ipv4)
      );
      outgoing.push({ frame: timeExceeded, toDeviceId: fromDeviceId });
    } else {
      logStep(device, "sim-drop", `TTL expired for packet to ${ipv4.dstIp} — dropping`);
    }
    return outgoing;
  }

  // Route: find egress interface via routing table lookup
  const routeResult = routingLookup(device, ipv4.dstIp);
  if (!routeResult) {
    logStep(device, "sim-drop", `No route to ${ipv4.dstIp} — dropping`);
    return outgoing;
  }
  const { egressIface, nextHopIp } = routeResult;

  // FORWARD chain (post-routing-decision, like netfilter).
  const fwStateful = firewallUsesConntrack(device);
  const forwardConn = fwStateful ? connectionState(device, ipv4) : "new";
  const forwardVerdict = evaluateFirewall(device, ipv4, "forward", forwardConn);
  if (forwardVerdict !== "accept") {
    logStep(device, "sim-drop", `Firewall ${forwardVerdict.toUpperCase()} ${frameLabel(frame)} ${ipv4.srcIp}→${ipv4.dstIp} (${fwStateful ? `FORWARD, ${forwardConn}` : "FORWARD"})`);
    if (forwardVerdict === "reject") {
      const resp = rejectResponse(frame, ipv4, ingressIface.macAddress, ingressIface.ipv4Address, ingressIface.vlanTag ?? null, fromDeviceId);
      if (resp) outgoing.push(resp);
    }
    return outgoing;
  }
  if (fwStateful) trackConnection(device, ipv4);   // remember the accepted flow (for ESTABLISHED)

  // NAT. A port-forward reply (from an inside server's published port) is
  // source-translated back to the outside IP:port the client connected to —
  // checked first, so it isn't PAT'd to a fresh port instead.
  const back = dnatReturn(device, ipv4);
  if (back) {
    const tcp = ipv4.payload as TcpPayload;
    logStep(device, "sim-nat", `NAT ${ipv4.srcIp}:${tcp.srcPort} → ${back.srcIp}:${(back.payload as TcpPayload).srcPort} (port-forward reply)`);
    ipv4 = back;
    frame = { ...frame, payload: back };
  } else if (ingressIface.natRole === "inside" && egressIface.natRole === "outside" && egressIface.ipv4Address) {
    // PAT overload: inside→outside flows are source-translated onto the egress
    // interface address before leaving.
    const translated = natTranslateOutbound(device, ipv4, egressIface);
    if (translated) {
      logStep(device, "sim-nat", `NAT ${ipv4.srcIp} → ${translated.srcIp} (PAT via ${ifaceName(device, egressIface)})`);
      ipv4 = translated;
      frame = { ...frame, payload: translated };
    }
  }

  // ARP lookup on egress interface — resolve next-hop IP (may differ from dstIp for static/RIP routes)
  const egressVlanTag = egressIface.vlanTag ?? null;
  const arpEntry = (egressIface.arpTable || []).find((e) => e.ipv4Address === nextHopIp);
  if (arpEntry) {
    // Known next-hop — rewrite L2 and forward, set vlanTag for sub-interface
    const rewrittenFrame: EthernetFrame = {
      ...frame,
      id: frame.id + "-routed",
      srcMac: egressIface.macAddress,
      dstMac: arpEntry.macAddress,
      vlanTag: egressVlanTag,
      payload: { ...ipv4, ttl: ipv4.ttl - 1 }
    };
    const viaStr = nextHopIp !== ipv4.dstIp ? ` next-hop ${nextHopIp}` : "";
    logStep(device, "sim-forward", `Route ${ipv4.srcIp}→${ipv4.dstIp} via ${ifaceName(device, egressIface)}${viaStr} (TTL ${ipv4.ttl}→${ipv4.ttl - 1})`);
    outgoing.push({ frame: rewrittenFrame, toDeviceId: egressIface.peerId });
  } else {
    // Need ARP for next-hop — buffer the (already-translated) frame and ARP
    const pendingKey = `${device.id}:${nextHopIp}`;
    holdForArp(pendingKey, { ...frame, id: frame.id + "-buffered" });
    logStep(device, "sim-arp", `ARP miss for ${nextHopIp} on ${ifaceName(device, egressIface)} — buffering frame, sending ARP Request`);

    const arpReq = createArpRequest(egressIface.macAddress, egressIface.ipv4Address, nextHopIp, egressVlanTag);
    outgoing.push({ frame: arpReq, toDeviceId: egressIface.peerId });
  }

  return outgoing;
}
