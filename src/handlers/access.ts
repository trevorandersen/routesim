/**
 * Link-layer access control shared by hosts and switches: the 802.11 join and the 802.1X (EAP / RADIUS) exchange.
 *
 * Part of the simulation engine: split out of engine.ts, which keeps the run
 * loop, link admission and the `PROCESSORS` map. Handlers never import
 * engine.ts, so the engine stays out of every import cycle. See docs/src/engine.md.
 */
import type { EthernetFrame, Dot11Payload, Dot1xPayload, Device, Link } from "../types";
import { state } from "../state";
import { getDevice, linksFor, isPhysicalLink, dot1xPortFacing } from "../devices";
import { quoteArg } from "../tokenize";
import { deriveMac } from "../utils";
import { createDot11Frame, createDot1xFrame } from "../frame";
import { isDot1xSupplicant } from "../device-registry";
import { logStep } from "./shared";
import type { OutgoingFrame } from "./shared";

// ─── 802.11 association handshake ────────────────────────────────────────────

// The reactive association state machine, shared by the laptop (client) and the
// access point. Each device, on receiving one management frame, emits the next:
// Probe → open-system Auth → Association, then on a secured network the WPA2
// 4-way key handshake (EAPOL M1–M4). A response just swaps src/dst (the air is a
// single link), so it always goes back to the sender.
export function handleDot11(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const payload = frame.payload as Dot11Payload;
  const ssid = payload.ssid;
  const next = (subtype: Dot11Payload["subtype"]) =>
    fromDeviceId ? [{ frame: createDot11Frame(frame.dstMac, frame.srcMac, subtype, ssid), toDeviceId: fromDeviceId }] : [];
  const done = (): OutgoingFrame[] => {
    state.simulation.wifiAssociated = true;
    logStep(device, "sim-wifi", `Associated to "${ssid}"`);
    return [];
  };

  if (device.type === "access-point") {
    const secured = !!device.config?.wifiPassword;
    switch (payload.subtype) {
      case "probe-req": {
        // Answer only a probe for the network this AP broadcasts. A probe for a
        // different SSID is ignored, exactly as a real AP does — so changing the
        // laptop's SSID after the link exists stalls the handshake here.
        const apSsid = (device.config?.ssid || "").trim();
        if (ssid !== apSsid) {
          const who = getDevice(fromDeviceId || "")?.name || "client";
          state.simulation.wifiFailure = `${device.name} broadcasts "${apSsid}", not "${ssid}" — ${who} is probing for a different network (set matching SSIDs)`;
          logStep(device, "sim-drop", `Probe Request for "${ssid}" ignored — ${device.name} broadcasts "${apSsid}"`);
          return [];
        }
        logStep(device, "sim-wifi", `Probe Request for "${ssid}" — sending Probe Response`);
        return next("probe-resp");
      }
      case "auth-req": logStep(device, "sim-wifi", `Open-system Authentication — sending success`); return next("auth-resp");
      case "assoc-req": logStep(device, "sim-wifi", `Association Request — sending Association Response${secured ? " (WPA2 follows)" : ""}`); return next("assoc-resp");
      case "eapol-start": logStep(device, "sim-wifi", `WPA2 4-way handshake — sending Message 1`); return next("eapol-m1");
      case "eapol-m2": {
        // The Message-2 MIC is derived from the client's PSK: a wrong password
        // fails the check and the AP deauthenticates instead of sending M3.
        const client = getDevice(fromDeviceId || "");
        if ((client?.config?.wifiPassword || "") === (device.config?.wifiPassword || "")) return next("eapol-m3");
        logStep(device, "sim-drop", `WPA2 key mismatch from ${client?.name || "client"} — sending Deauthentication`);
        return next("deauth");
      }
      case "eapol-m4": return done(); // client confirmed the keys
    }
    return [];
  }
  // The laptop (client) side.
  const ap = getDevice(fromDeviceId || "");
  const secured = !!ap?.config?.wifiPassword;
  switch (payload.subtype) {
    case "probe-resp": logStep(device, "sim-wifi", `Found "${ssid}" — authenticating`); return next("auth-req");
    case "auth-resp": return next("assoc-req");
    case "assoc-resp":
      if (secured) { logStep(device, "sim-wifi", `Associated — beginning WPA2 key exchange`); return next("eapol-start"); }
      return done(); // open network: associated once the response lands
    case "eapol-m1": return next("eapol-m2");
    case "eapol-m3": return next("eapol-m4");
    case "deauth":
      logStep(device, "sim-drop", `Deauthenticated from "${ssid}" — wrong password (WPA2 handshake failed)`);
      return []; // wifiAssociated stays false: the join failed
  }
  return [];
}

// ─── 802.1X port authentication ──────────────────────────────────────────────

// The RADIUS server directly attached to an authenticator switch (the demo keeps
// the back-end adjacent; real RADIUS would route over IP).
function radiusServerFor(sw: Device): Device | null {
  for (const link of linksFor(sw.id)) {
    if (!isPhysicalLink(link) || link.shutdown) continue;
    const peer = getDevice(link.from === sw.id ? link.to : link.from);
    if (peer?.type === "server" && (peer.config)?.radius?.users?.length) return peer;
  }
  return null;
}

// The supplicant host on one of this switch's ports with a given MAC — the
// session key carried through the exchange, so the result lands on the port
// that started it (two hosts may present the same identity).
function supplicantByMac(sw: Device, mac: string | undefined): { host: Device; link: Link } | null {
  if (!mac) return null;
  for (const link of linksFor(sw.id)) {
    if (!isPhysicalLink(link) || link.shutdown || link.wireless) continue;
    const host = getDevice(link.from === sw.id ? link.to : link.from);
    if (host && host.config?.macAddress === mac) return { host, link };
  }
  return null;
}

// Fallback: the supplicant host on one of this switch's ports presenting a given identity.
function supplicantByIdentity(sw: Device, identity: string): { host: Device; link: Link } | null {
  for (const link of linksFor(sw.id)) {
    if (!isPhysicalLink(link) || link.shutdown || link.wireless) continue;
    const host = getDevice(link.from === sw.id ? link.to : link.from);
    if (host && isDot1xSupplicant(host.type) && host.config?.dot1x?.identity === identity) {
      return { host, link };
    }
  }
  return null;
}

// The reactive 802.1X exchange, routed by frame subtype across all three roles —
// supplicant (host), authenticator (switch), and RADIUS server. EAPOL/EAP runs
// host↔switch; RADIUS runs switch↔server. An `auto` port stays unauthorized
// (link.dot1xAuthorized) until EAP-Success.
//
// The authenticator obeys the port's control mode, as the 802.1X PAE state
// machine does: only an `auto` port runs the exchange. A force-unauthorized
// port answers with a canned EAP-Failure and a force-authorized one with a
// canned EAP-Success — neither asks RADIUS. (The handler used to ignore the
// mode: a force-unauthorized port relayed to RADIUS, recorded the link as
// authorised and reported success, while the data gate still held it closed.)
export function handleDot1x(device: Device, frame: EthernetFrame, fromDeviceId: string | null): OutgoingFrame[] {
  const p = frame.payload as Dot1xPayload;
  const identity = p.identity || "";
  // Source replies from THIS device's own unicast MAC, never the frame's
  // destination — an EAPOL frame is addressed TO the PAE group address, so
  // echoing frame.dstMac put that multicast group address in the source MAC (R94).
  const ownMac = device.config?.macAddress || deriveMac(device.id);
  const back = (subtype: Dot1xPayload["subtype"], id?: string) =>
    fromDeviceId ? [{ frame: createDot1xFrame(ownMac, frame.srcMac, subtype, id), toDeviceId: fromDeviceId }] : [];

  switch (p.subtype) {
    case "eapol-start": { // authenticator: obey the port's control mode, then kick off the identity request
      const port = dot1xPortFacing(device, fromDeviceId);
      if (port?.mode === "force-unauthorized") {
        state.simulation.dot1xFailure = `${device.name} ${port.port} is 802.1X force-unauthorized: the switch refuses every login on it without asking RADIUS, whatever the credentials — set it to auto to authenticate ("portauth ${quoteArg(device.name)} ${port.port} auto")`;
        logStep(device, "sim-drop", `EAPOL-Start on ${port.port} — the port is force-unauthorized: EAP-Failure without asking RADIUS (the port stays closed whatever the credentials)`);
        return back("eap-failure", identity);
      }
      if (port?.mode !== "auto") {
        logStep(device, "sim-dot1x", `EAPOL-Start on ${port?.port ?? "this port"} — the port is force-authorized (no 802.1X control): EAP-Success without asking RADIUS; nothing was authenticated`);
        return back("eap-success", identity);
      }
      logStep(device, "sim-dot1x", `EAPOL-Start — requesting the supplicant's identity`);
      return back("eap-req-id");
    }
    case "eap-req-id": { // supplicant: answer with its identity
      const id = device.config?.dot1x?.identity || "";
      logStep(device, "sim-dot1x", `EAP Identity request — responding "${id}"`);
      return back("eap-resp-id", id);
    }
    case "eap-resp-id": { // authenticator: relay to RADIUS
      const server = radiusServerFor(device);
      if (!server) {
        state.simulation.dot1xFailure = `${device.name} has no RADIUS server attached to check "${identity}" against — cable a server to it and add the user ("radius <server> <identity> <password>")`;
        logStep(device, "sim-drop", `802.1X: no RADIUS server reachable — cannot authenticate`);
        return [];
      }
      logStep(device, "sim-dot1x", `Relaying identity "${identity}" to RADIUS (${server.name})`);
      return [{ frame: createDot1xFrame(deriveMac(device.id), server.config?.macAddress || deriveMac(server.id), "radius-request", identity, frame.srcMac), toDeviceId: server.id }];
    }
    case "radius-request": { // RADIUS server: validate identity + the supplicant's password
      const users = (device.config)?.radius?.users || [];
      // The credentials of THIS session's supplicant (by MAC) — not whichever
      // device anywhere happens to present the same identity.
      const sup = (p.supplicantMac ? state.devices.find((d) => d.config?.macAddress === p.supplicantMac) : undefined)
        ?? state.devices.find((d) => d.config?.dot1x?.identity === identity);
      const supPw = sup?.config?.dot1x?.identity === identity ? sup?.config?.dot1x?.password : undefined;
      const ok = users.some((u) => u.identity === identity && u.password === supPw);
      logStep(device, "sim-dot1x", `RADIUS Access-Request "${identity}" — ${ok ? "Access-Accept" : "Access-Reject"}`);
      const reply = back(ok ? "radius-accept" : "radius-reject", identity);
      for (const r of reply) (r.frame.payload as Dot1xPayload).supplicantMac = p.supplicantMac;
      return reply;
    }
    case "radius-accept": { // authenticator: authorise the port, tell the supplicant
      const sup = supplicantByMac(device, p.supplicantMac) ?? supplicantByIdentity(device, identity);
      if (!sup) return [];
      sup.link.dot1xAuthorized = true;
      logStep(device, "sim-dot1x", `Access-Accept — authorising ${sup.host.name}`);
      return [{ frame: createDot1xFrame(ownMac, sup.host.config?.macAddress || "", "eap-success", identity), toDeviceId: sup.host.id }];
    }
    case "radius-reject": { // authenticator: keep the port closed
      const sup = supplicantByMac(device, p.supplicantMac) ?? supplicantByIdentity(device, identity);
      if (!sup) return [];
      sup.link.dot1xAuthorized = false;
      state.simulation.dot1xFailure = `RADIUS rejected "${identity}" — the identity or password ${sup.host.name} presents does not match a user on the server`;
      logStep(device, "sim-drop", `Access-Reject — ${sup.host.name} stays unauthorized`);
      return [{ frame: createDot1xFrame(ownMac, sup.host.config?.macAddress || "", "eap-failure", identity), toDeviceId: sup.host.id }];
    }
    case "eap-success": // supplicant: authenticated
      state.simulation.dot1xAuthorized = true;
      logStep(device, "sim-dot1x", `EAP-Success — the port is authorised, traffic may pass`);
      return [];
    case "eap-failure": { // supplicant: rejected
      const closed = dot1xPortFacing(getDevice(fromDeviceId), device.id)?.mode === "force-unauthorized";
      logStep(device, "sim-drop", closed
        ? `EAP-Failure — the switch port is force-unauthorized; no credentials can open it`
        : `EAP-Failure — 802.1X authentication denied (check the identity/password)`);
      return [];
    }
  }
  return [];
}
