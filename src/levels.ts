/**
 * Learner levels: scope the tool to what a class has reached.
 *
 * Two independent choices (Settings → Learner level):
 *   - the **networking level** — Basic, Intermediate or Advanced, cumulative;
 *   - the **cybersecurity track** — on or off, alongside any level.
 *
 * Together they decide which device tools the ribbon offers and which
 * scenarios the chooser lists. Each tool and built-in scenario states the
 * level it needs and whether it belongs to the cybersecurity track; it is
 * offered when the chosen level reaches it and, for a track item, the track
 * is on. The default — Advanced with the track on — offers everything, so
 * nothing changes until a level is chosen.
 *
 * This is a view over what is OFFERED, never over what works: a loaded network
 * that contains a device above the level still runs, the console and scripts
 * can still add anything, and an imported scenario is always listed.
 *
 * Pure (reads `state` only). See docs/src/levels.md.
 */
import { state } from "./state";

import type { NetworkLevel } from "./types";
export type { NetworkLevel } from "./types";

export const LEVELS: { id: NetworkLevel; label: string; covers: string }[] = [
  { id: "basic", label: "Basic", covers: "switching, addressing, static routes and internal routing protocols" },
  { id: "intermediate", label: "Intermediate", covers: "adds VLANs, spanning tree, NAT, WiFi and running the services" },
  { id: "advanced", label: "Advanced", covers: "adds external routing across the internet" },
];
export const DEFAULT_LEVEL: NetworkLevel = "advanced";

const RANK: Record<NetworkLevel, number> = { basic: 0, intermediate: 1, advanced: 2 };

/**
 * Whether a level starts with the routing protocols' own packets hidden
 * (Settings → Silent OSPF and Silent RIP). At Basic a routing protocol is something that
 * fills the routing table; from Intermediate up, how it does so — the Hellos,
 * the database exchange, the Requests and Responses — is part of the lesson. This is the one thing a level
 * sets beyond what is offered, and it is only a default: the switch stays the
 * learner's to flip.
 */
export function routingPacketsSilentAt(level: NetworkLevel): boolean {
  return level === "basic";
}

export function isNetworkLevel(value: string): value is NetworkLevel {
  return value in RANK;
}

/** What an item needs before it is offered. */
export interface Need { level: NetworkLevel; security?: boolean }

const BASIC: Need = { level: "basic" };

// A ribbon tool not listed here needs nothing (select, connect, configure and
// the Basic devices: computer, server, switch, router, hub).
export const TOOL_NEEDS: Record<string, Need> = {
  laptop: { level: "intermediate" },            // WiFi
  "access-point": { level: "intermediate" },
  "managed-switch": { level: "intermediate" },  // VLANs, spanning tree, SPAN
  "dns-server": { level: "intermediate" },      // running the services
  "dhcp-server": { level: "intermediate" },
  "web-server": { level: "intermediate" },
  "border-router": { level: "intermediate" },   // the natural home for NAT
  internet: { level: "advanced" },              // multi-site, external routing
  firewall: { level: "basic", security: true },
  kali: { level: "basic", security: true },
  attacker: { level: "basic", security: true },
  "radius-server": { level: "intermediate", security: true },  // 802.1X needs a managed switch
  ids: { level: "intermediate", security: true },              // fed by a managed switch's SPAN port
};

// Every built-in scenario (tests/levels.test.ts fails on one that is missing,
// or whose starting network holds a device above the level stated here).
export const SCENARIO_NEEDS: Record<string, Need> = {
  "connect-lan": BASIC,
  "static-routes": BASIC,
  "rip-convergence": BASIC,
  "ospf-single-area": BASIC,
  "dhcp-service": BASIC,
  "troubleshoot-gateway": BASIC,
  "troubleshoot-static-route": BASIC,
  "vlan-segmentation": { level: "intermediate" },
  "router-on-a-stick": { level: "intermediate" },
  "spanning-tree": { level: "intermediate" },
  "troubleshoot-vlan": { level: "intermediate" },
  "nat-gateway": { level: "intermediate" },
  "port-forward": { level: "intermediate" },
  "dns-service": { level: "intermediate" },
  "troubleshoot-dns": { level: "intermediate" },
  "server-dhcp": { level: "intermediate" },
  "web-service": { level: "intermediate" },
  "wifi-join": { level: "intermediate" },
  "troubleshoot-wifi": { level: "intermediate" },
  "wifi-dhcp": { level: "intermediate" },
  "across-the-internet": { level: "advanced" },
  "firewall-guard": { level: "basic", security: true },
  "troubleshoot-firewall": { level: "basic", security: true },
  "harden-gateway": { level: "basic", security: true },
  "stateful-firewall": { level: "basic", security: true },
  "port-auth-8021x": { level: "intermediate", security: true },
  "macsec-link": { level: "intermediate", security: true },
  "secure-access": { level: "intermediate", security: true },
  "ids-monitor": { level: "intermediate", security: true },
  "red-team-scan": { level: "intermediate", security: true },
};

/** The pure rule: is something with this need offered at this level and track? */
export function needMet(need: Need, level: NetworkLevel, securityTrack: boolean): boolean {
  return RANK[level] >= RANK[need.level] && (!need.security || securityTrack);
}

export function toolNeed(tool: string): Need {
  return TOOL_NEEDS[tool] ?? BASIC;
}

/** Is this ribbon tool offered at the current level? */
export function toolAvailable(tool: string): boolean {
  return needMet(toolNeed(tool), state.level, state.options.securityTrack);
}

/** Is this scenario listed at the current level? One the table does not know
 *  (an imported scenario) always is. */
export function scenarioAvailable(id: string): boolean {
  const need = SCENARIO_NEEDS[id];
  return !need || needMet(need, state.level, state.options.securityTrack);
}

const labelOf = (level: NetworkLevel) => LEVELS.find(l => l.id === level)!.label;

/** Why a tool is not offered, in the learner's words — or null when it is. */
export function toolBlockReason(tool: string, toolLabel: string): string | null {
  if (toolAvailable(tool)) return null;
  const need = toolNeed(tool);
  const missing: string[] = [];
  if (RANK[state.level] < RANK[need.level]) missing.push(`the ${labelOf(need.level)} networking level`);
  if (need.security && !state.options.securityTrack) missing.push("the cybersecurity track");
  return `${toolLabel} needs ${missing.join(" and ")} — change the learner level in Settings.`;
}

/** One line describing the current choice, for the console and the status line. */
export function describeLevel(): string {
  return `Learner level: ${labelOf(state.level)} networking, cybersecurity track ${state.options.securityTrack ? "on" : "off"}.`;
}
