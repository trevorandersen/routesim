/**
 * Layer 1-2 devices: `processAtSwitch` (switch, access point), `processAtHub`, and the passive `processAtIds` sensor.
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { EthernetFrame, Device } from "../types";
import { linkedPortsFor, switchVlanView, vlanViewCarries } from "../devices";
import { normalisePortVlans, normalisePortModes, normaliseTrunkAllowedVlans, normaliseMacTable } from "../normalise";
import { normaliseMacAddress, deriveMac } from "../utils";
import { BROADCAST_MAC, frameLabel } from "../frame";
import { runIdsRules } from "../snort";
import { logStep, isGroupMac } from "./shared";
import type { OutgoingFrame } from "./shared";
import { handleDot11, handleDot1x } from "./access";

// ─── Spanning-tree BPDU relay ────────────────────────────────────────────────

// ─── Switch processing ───────────────────────────────────────────────────────

export function processAtSwitch(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const outgoing: OutgoingFrame[] = [];
  if (device.poweredOff) return outgoing;
  const config = device.config;
  if (!config) return outgoing;
  // An access point answers the 802.11 association handshake (it does not bridge
  // these management frames onward — they live only on the air between AP/client).
  if (device.type === "access-point" && frame.payload.type === "dot11") return handleDot11(device, frame, fromDeviceId);
  // A managed switch is the 802.1X authenticator — it terminates EAPOL (it never
  // floods these) and relays to RADIUS.
  if (frame.payload.type === "dot1x") return handleDot1x(device, frame, fromDeviceId);
  // A BPDU is for the bridge itself (stp-run.ts delivers it there): it is never
  // flooded or learnt from as data.
  if (frame.payload.type === "bpdu") return outgoing;

  frame = { ...frame, srcMac: normaliseMacAddress(frame.srcMac), dstMac: normaliseMacAddress(frame.dstMac) };

  const ports = linkedPortsFor(device.id);
  // linkedPortsFor can be sparse (null gaps) when explicit port numbers skip a
  // slot — guard the peer access on every lookup below.
  const ingressIdx = fromDeviceId ? ports.findIndex(p => p?.peer?.id === fromDeviceId) : -1;
  const ingressPortName = ingressIdx >= 0 ? `Ethernet${ingressIdx + 1}` : null;

  // The switch's VLAN settings, read once for this frame (switchVlanView).
  const vlanView = switchVlanView(device);
  const managed = vlanView.managed;
  const { portVlans, portModes, trunkAllowed: trunkAllowedVlans } = vlanView;
  const trunkNativeVlans = managed ? normalisePortVlans(config.trunkNativeVlans || {}) : {};

  // 802.1Q ingress — determine VLAN for this frame
  let ingressVlan: number | null = null;
  if (managed && ingressPortName) {
    const mode = portModes[ingressPortName] || "access";
    if (mode === "trunk") {
      // Trunk: use frame tag, or native VLAN if untagged
      ingressVlan = frame.vlanTag ?? (trunkNativeVlans[ingressPortName] || 1);
      const allowed = trunkAllowedVlans[ingressPortName];
      if (allowed && allowed.length > 0 && !allowed.includes(ingressVlan)) {
        logStep(device, "sim-drop", `Drop ${frameLabel(frame)} — VLAN ${ingressVlan} not allowed on trunk ${ingressPortName}`);
        return outgoing;
      }
    } else {
      // Access: assign port VLAN, drop if frame is tagged
      if (frame.vlanTag != null) {
        logStep(device, "sim-drop", `Drop ${frameLabel(frame)} — tagged frame on access port ${ingressPortName}`);
        return outgoing;
      }
      ingressVlan = portVlans[ingressPortName] || 1;
    }
  }

  // MAC learning on ingress
  if (ingressPortName && frame.srcMac !== BROADCAST_MAC) {
    config.macTable = normaliseMacTable(config.macTable || []);
    const vlanStr = managed ? String(ingressVlan || 1) : "";
    // Learning is per VLAN: the table is keyed by (VLAN, address), as a real
    // bridge's is. One address can legitimately be in two VLANs — a router on
    // a stick presents its port's address in every VLAN of the trunk — and
    // keyed by address alone each sighting overwrote the other's VLAN, so
    // traffic to the router was flooded forever (review D09). An entry with no
    // VLAN recorded (learnt while unmanaged, or typed without one) is adopted.
    const known = config.macTable.filter((e) => e.macAddress === frame.srcMac && (!vlanStr || !e.vlan || e.vlan === vlanStr));
    // A STATIC entry is configuration: somebody said where this address lives,
    // and traffic does not overrule them. Learning used to rewrite its port —
    // the entry went on calling itself STATIC while it moved (review R7). What
    // the switch saw is still worth telling: the binding may be a mistake, and
    // replies will follow it, not the sender.
    const fixed = known.find(e => e.type === "STATIC");
    const existing = fixed ?? known[0];
    if (fixed) {
      logStep(device, "sim-learn", fixed.port === ingressPortName
        ? `${frame.srcMac} is a STATIC entry on ${fixed.port} — nothing to learn`
        : `${frame.srcMac} arrived on ${ingressPortName}, but its STATIC entry says ${fixed.port} — a static entry is not moved by traffic, so frames to it still go to ${fixed.port}`);
    } else if (existing) {
      existing.port = ingressPortName;
      if (vlanStr) existing.vlan = vlanStr;
    } else {
      config.macTable.push({
        macAddress: frame.srcMac,
        port: ingressPortName,
        type: "DYNAMIC",
        vlan: vlanStr
      });
    }
    if (!fixed) logStep(device, "sim-learn", `MAC learn ${frame.srcMac} → ${ingressPortName}${managed ? ` (VLAN ${ingressVlan})` : ""}`);
  }

  // Can this egress port carry this VLAN? The one rule (devices.ts), asked on
  // EVERY forwarding path below — flooding and known unicast alike.
  const portCarriesVlan = (portName: string, vlan: number): boolean => vlanViewCarries(vlanView, portName, vlan);

  // Forwarding decision
  const isBroadcast = frame.dstMac === BROADCAST_MAC;
  let forwardPorts: number[] = [];
  // Flood to all ports except ingress (same VLAN if managed)
  const floodPorts = () => ports
    .map((_, idx) => idx)
    .filter(idx => idx !== ingressIdx)
    .filter(idx => ingressVlan == null || portCarriesVlan(`Ethernet${idx + 1}`, ingressVlan));

  if (isBroadcast) {
    forwardPorts = floodPorts();
    const portNames = forwardPorts.map(i => `Ethernet${i + 1}`).join(", ");
    logStep(device, "sim-forward", `Flood ${frameLabel(frame)} → ${portNames || "(none)"}`);
  } else {
    // Lookup MAC table
    config.macTable = normaliseMacTable(config.macTable || []);
    const entry = config.macTable.find((e) => {
      if (e.macAddress !== frame.dstMac) return false;
      if (managed && ingressVlan != null && e.vlan && Number(e.vlan) !== ingressVlan) return false;
      return true;
    });

    // Known unicast — unless the entry names a port with no cable on it any
    // more. Link changes flush the table (linksChanged), so this is a backstop:
    // a stale entry must never strand the frame (the old "dest port is ingress"
    // drop) — forget it and treat the destination as unknown.
    const portIdx = entry ? ports.findIndex((_, idx) => `Ethernet${idx + 1}` === entry.port) : -1;
    let usable = !!entry && !!ports[portIdx]?.peer;
    if (entry && !usable) {
      if (entry.type !== "STATIC") config.macTable = config.macTable.filter(e => e !== entry);
      logStep(device, "sim-learn", `Stale MAC entry ${frame.dstMac} → ${entry.port} — no cable on that port now, so the entry is ${entry.type === "STATIC" ? "ignored" : "forgotten"}`);
    }
    // …or names a port that does not carry this frame's VLAN. Flooding has
    // always asked; a known destination used to go straight to the port its
    // entry named, so after that port moved to another VLAN the frame crossed
    // the VLAN boundary — the request was delivered and only the reply failed,
    // which the ping's verdict hid (review D09). A port edit forgets what was
    // learnt on it (forgetLearntMacs), so this too is a backstop — for an entry
    // from a file, or a STATIC one — and it must hold whatever the table says.
    if (entry && usable && ingressVlan != null && !portCarriesVlan(entry.port, ingressVlan)) {
      usable = false;
      if (entry.type !== "STATIC") config.macTable = config.macTable.filter(e => e !== entry);
      logStep(device, "sim-learn", `Stale MAC entry ${frame.dstMac} → ${entry.port} — that port does not carry VLAN ${ingressVlan} now, so the entry is ${entry.type === "STATIC" ? "ignored" : "forgotten"}`);
    }
    if (entry && usable) {
      if (portIdx !== ingressIdx) {
        forwardPorts = [portIdx];
        logStep(device, "sim-forward", `Forward ${frameLabel(frame)} → ${entry.port} (known unicast)`);
      } else {
        // 802.1D filtering: the destination was learnt on the port the frame
        // arrived on, so it is already on that segment — never sent back out.
        logStep(device, "sim-drop", `Drop ${frameLabel(frame)} — ${frame.dstMac} was learnt on ingress port ${entry.port}, so the switch filters it (the destination is on the segment it came from)`);
      }
    } else {
      // Unknown unicast — flood. A multicast frame (a routing protocol's
      // group address) is flooded the same way: the switch does not track
      // group membership, so every port in the VLAN gets a copy.
      forwardPorts = floodPorts();
      const portNames = forwardPorts.map(i => `Ethernet${i + 1}`).join(", ");
      logStep(device, "sim-forward", `Flood ${frameLabel(frame)} → ${portNames || "(none)"} (${isGroupMac(frame.dstMac) ? "multicast" : "unknown unicast"})`);
    }
  }

  // SPAN port mirroring: the monitor (destination) port carries only mirrored
  // traffic — exclude it from normal forwarding here, then copy matching ingress
  // frames to it below (where a passive IDS sensor listens).
  const mirror = managed ? config.mirror : undefined;
  let mirrorDestIdx = -1;
  if (mirror?.dest) {
    mirrorDestIdx = ports.findIndex((p, idx: number) => p?.peer && `Ethernet${idx + 1}` === mirror.dest);
    if (mirrorDestIdx >= 0) forwardPorts = forwardPorts.filter(idx => idx !== mirrorDestIdx);
  }

  // 802.1Q egress — tag/untag frames for each output port
  for (const idx of forwardPorts) {
    const peer = ports[idx]?.peer;
    if (peer) {
      const egressPort = `Ethernet${idx + 1}`;
      const egressFrame = { ...frame, id: frame.id + `-${idx}` };
      if (managed && ingressVlan != null) {
        const egressMode = portModes[egressPort] || "access";
        if (egressMode === "trunk") {
          // Trunk egress: tag frame (null if native VLAN)
          const native = trunkNativeVlans[egressPort] || 1;
          egressFrame.vlanTag = ingressVlan === native ? null : ingressVlan;
        } else {
          // Access egress: always strip tag
          egressFrame.vlanTag = null;
        }
      }
      outgoing.push({ frame: egressFrame, toDeviceId: peer.id });
    }
  }

  // Mirror this ingress frame to the monitor port (rx SPAN). Sources empty/absent
  // = mirror every port; otherwise only the listed source ports. The copy is the
  // frame as it ingressed (the sensor sees the real traffic, untouched).
  if (mirrorDestIdx >= 0 && ingressIdx !== mirrorDestIdx) {
    const sources = mirror!.sources;
    const srcOk = !sources || sources.length === 0 || (ingressPortName != null && sources.includes(ingressPortName));
    const destPeer = ports[mirrorDestIdx]?.peer;
    if (srcOk && destPeer) {
      outgoing.push({ frame: { ...frame, id: frame.id + "-span" }, toDeviceId: destPeer.id });
      logStep(device, "sim-forward", `SPAN: mirror ${frameLabel(frame)} → ${mirror!.dest} (monitor)`);
    }
  }

  return outgoing;
}

// A hub is a layer-1 repeater: it copies every incoming frame out all other
// ports, with no MAC learning and no forwarding logic (the dumb predecessor to
// a switch — one collision domain, every port sees every frame). The teaching
// contrast with a switch is exactly that it floods unicast too.
export function processAtHub(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const outgoing: OutgoingFrame[] = [];
  if (device.poweredOff) return outgoing;
  const ports = linkedPortsFor(device.id);
  const ingressIdx = fromDeviceId ? ports.findIndex(p => p?.peer?.id === fromDeviceId) : -1;
  const repeated: string[] = [];
  ports.forEach((port, idx) => {
    if (idx === ingressIdx || !port?.peer) return;
    outgoing.push({ frame: { ...frame, id: `${frame.id}-${idx}` }, toDeviceId: port.peer.id });
    repeated.push(`Ethernet${idx + 1}`);
  });
  logStep(device, "sim-forward", `Repeat ${frameLabel(frame)} → ${repeated.join(", ") || "(none)"}`);
  return outgoing;
}

// ─── IDS processing ──────────────────────────────────────────────────────────

// A passive Snort sensor on a SPAN/monitor port: inspect the mirrored frame
// against the rule set and raise an alert on a match. It never forwards — it's
// not in the data path, so it can only watch, not block.
export function processAtIds(device: Device, frame: EthernetFrame, _fromDeviceId: string | null): OutgoingFrame[] {
  if (device.poweredOff) return [];
  const cfg = device.config;
  if (!cfg) return [];
  const hits = runIdsRules(cfg.idsRules, frame);
  if (hits.length) {
    cfg.alerts = cfg.alerts || [];
    for (const h of hits) {
      cfg.alerts.push(h.alert);
      logStep(device, "sim-ids", `Snort alert [${h.rule.gid}:${h.rule.sid}] ${h.rule.msg}`);
    }
    if (cfg.alerts.length > 500) cfg.alerts.splice(0, cfg.alerts.length - 500);   // FIFO cap (memory safety net for a single high-traffic run)
  }
  return [];   // passive sink — never forwards mirrored traffic
}
