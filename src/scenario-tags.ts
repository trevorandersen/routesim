/**
 * Scenario tags: the topics a scenario is filed under.
 *
 * A scenario states two things about itself (the `Scenario` type, scenarios.ts):
 * the networking `level` it needs, and any number of `tags`. The level decides
 * when it is offered (levels.ts). The tags say what it is about, and a scenario
 * may carry several — a firewall troubleshooting exercise is filed under
 * Firewalls, Security and Troubleshooting alike. The chooser shows one submenu
 * per tag and `scenario list <tag>` filters by one.
 *
 * `SCENARIO_TAGS` is the vocabulary the built-in curriculum uses, in the order
 * the chooser shows it. An imported scenario may use any text as a tag: one
 * that matches the vocabulary (by id or by label, ignoring case) joins that
 * submenu, any other gets a submenu of its own after them.
 *
 * One tag means more than its label: `security` puts the scenario on the
 * cybersecurity track, so it is offered only while the track is on.
 *
 * Pure — types only, no state. See docs/scenarios.md.
 */
import type { NetworkLevel } from "./types";

export interface ScenarioTag { id: string; label: string }

/** The tag that puts a scenario on the cybersecurity track (levels.ts). */
export const SECURITY_TAG = "security";

export const SCENARIO_TAGS: ScenarioTag[] = [
  { id: "switching", label: "Switching" },
  { id: "vlans", label: "VLANs" },
  { id: "routing", label: "Routing" },
  { id: "nat", label: "NAT" },
  { id: "dhcp", label: "DHCP" },
  { id: "dns", label: "DNS" },
  { id: "web", label: "Web (HTTP)" },
  { id: "wireless", label: "Wireless" },
  { id: "firewall", label: "Firewalls" },
  { id: SECURITY_TAG, label: "Security" },
  { id: "troubleshooting", label: "Troubleshooting" },
];

/** Where a scenario with no tag at all is listed. */
export const UNTAGGED_LABEL = "Other";

/** What these helpers read of a scenario. `group` is the older single category
 *  an imported scenario may still carry: it counts as its one tag when the
 *  scenario states no tags. */
export interface Tagged { level?: NetworkLevel; tags?: string[]; group?: string }

const keyOf = (text: string): string => text.trim().toLowerCase();

const known = (text: string): ScenarioTag | undefined => {
  const key = keyOf(text);
  return SCENARIO_TAGS.find(t => t.id === key || t.label.toLowerCase() === key);
};

/** A tag as it is stored and compared: the vocabulary's id when it names one
 *  (by id or label, any case), otherwise the text as written, trimmed. */
export function canonicalTag(text: string): string {
  return known(text)?.id ?? text.trim();
}

/** The label a tag is shown under: the vocabulary's, or the tag itself. */
export function tagLabel(tag: string): string {
  return known(tag)?.label ?? tag.trim();
}

/** A scenario's tags — canonical, without blanks or repeats (ignoring case),
 *  in the order written. */
export function scenarioTags(s: Tagged): string[] {
  const written = Array.isArray(s.tags) && s.tags.length ? s.tags : typeof s.group === "string" ? [s.group] : [];
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const raw of written) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const tag = canonicalTag(raw);
    if (seen.has(keyOf(tag))) continue;
    seen.add(keyOf(tag));
    tags.push(tag);
  }
  return tags;
}

export function hasTag(s: Tagged, tag: string): boolean {
  const key = keyOf(canonicalTag(tag));
  return scenarioTags(s).some(t => keyOf(t) === key);
}

/** Every tag these scenarios carry: the vocabulary's first, in its order, then
 *  any other in the order first met. */
export function tagsInUse(scenarios: Tagged[]): string[] {
  const extra: string[] = [];
  const seen = new Set<string>();
  for (const s of scenarios) {
    for (const tag of scenarioTags(s)) {
      if (seen.has(keyOf(tag))) continue;
      seen.add(keyOf(tag));
      if (!known(tag)) extra.push(tag);
    }
  }
  return [...SCENARIO_TAGS.map(t => t.id).filter(id => seen.has(id)), ...extra];
}
