/**
 * Learner levels: scope the tool to what a class has reached.
 *
 * Two independent choices (Settings → Learner level):
 *   - the **networking level** — Basic, Intermediate or Advanced, cumulative;
 *   - the **cybersecurity track** — on or off, alongside any level.
 *
 * Together they decide which device tools the ribbon offers and which
 * scenarios the chooser lists. A tool's need is a row in `TOOL_NEEDS`; a
 * scenario states its own — its `level`, and the `security` tag for the
 * track (scenario-tags.ts). An item is offered when the chosen level reaches
 * it and, for a track item, the track is on. The default — Advanced with the
 * track on — offers everything, so nothing changes until a level is chosen.
 *
 * This is a view over what is OFFERED, never over what works: a loaded network
 * that contains a device above the level still runs, the console and scripts
 * can still add and load anything, and a scenario that states no level (an
 * imported one may not) is always listed.
 *
 * Pure (reads `state` only). See docs/src/levels.md.
 */
import { state } from "./state";
import { hasTag, SECURITY_TAG } from "./scenario-tags";
import type { Tagged } from "./scenario-tags";

import type { NetworkLevel } from "./types";
import { ownEntry } from "./utils";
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
  return ownEntry(RANK, value) !== undefined;   // not `in`: "constructor" is in every object (review R9)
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

/** What a scenario needs: the level it states and, when it carries the
 *  `security` tag, the cybersecurity track. Null when it states no level — it
 *  then asks for nothing. */
export function scenarioNeed(scenario: Tagged): Need | null {
  if (!scenario.level) return null;
  return hasTag(scenario, SECURITY_TAG) ? { level: scenario.level, security: true } : { level: scenario.level };
}

/** Is this scenario listed at the current level? One that states no level
 *  always is. */
export function scenarioAvailable(scenario: Tagged): boolean {
  const need = scenarioNeed(scenario);
  return !need || needMet(need, state.level, state.options.securityTrack);
}

/** A level's name as the learner reads it ("Intermediate"). */
export function levelLabel(level: NetworkLevel): string {
  return LEVELS.find(l => l.id === level)!.label;
}

/** Where a level sorts: Basic first; no level stated, last. */
export function levelRank(level: NetworkLevel | undefined): number {
  return level ? RANK[level] : LEVELS.length;
}

// What the current choice lacks for this need: the level, the track, or both.
function missingFor(need: Need): string[] {
  const missing: string[] = [];
  if (RANK[state.level] < RANK[need.level]) missing.push(`the ${levelLabel(need.level)} networking level`);
  if (need.security && !state.options.securityTrack) missing.push("the cybersecurity track");
  return missing;
}

/** Why a tool is not offered, in the learner's words — or null when it is. */
export function toolBlockReason(tool: string, toolLabel: string): string | null {
  if (toolAvailable(tool)) return null;
  return `${toolLabel} needs ${missingFor(toolNeed(tool)).join(" and ")} — change the learner level in Settings.`;
}

/** What the chooser is waiting for before it lists this scenario ("the
 *  Advanced networking level and the cybersecurity track") — or null when it
 *  lists it now. */
export function scenarioUnlistedReason(scenario: Tagged): string | null {
  const need = scenarioNeed(scenario);
  return need && !scenarioAvailable(scenario) ? missingFor(need).join(" and ") : null;
}

/** One line describing the current choice, for the console and the status line. */
export function describeLevel(): string {
  return `Learner level: ${levelLabel(state.level)} networking, cybersecurity track ${state.options.securityTrack ? "on" : "off"}.`;
}
