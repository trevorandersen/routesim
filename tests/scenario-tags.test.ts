/**
 * Scenario classification: the `level` and `tags` each scenario states about
 * itself (scenarios.ts), the tag vocabulary and its helpers (scenario-tags.ts),
 * and the console's `scenario list [level|tag]`. The chooser's use of them is
 * in console.test.ts; the level rule is in levels.test.ts.
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCENARIO_TAGS, SECURITY_TAG, UNTAGGED_LABEL, canonicalTag, tagLabel, scenarioTags, hasTag, tagsInUse } from "../src/scenario-tags";
import { SCENARIOS, getScenario, registerScenario, unregisterScenario } from "../src/scenarios";
import { CURRICULUM } from "../src/scenario-library";
import { isNetworkLevel, levelLabel } from "../src/levels";
import { runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

const BUILT_IN = [getScenario("connect-lan")!, ...CURRICULUM];
const VOCABULARY = SCENARIO_TAGS.map(t => t.id);

beforeEach(() => { registerNoopCallbacks(); resetState(); });

describe("scenario tags — the vocabulary", () => {
  it("ids are lower-case words, unique, with a label each, and none is the untagged label", () => {
    expect(new Set(VOCABULARY).size).toBe(VOCABULARY.length);
    for (const tag of SCENARIO_TAGS) {
      expect(tag.id, tag.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(tag.label.trim().length, tag.id).toBeGreaterThan(0);
      expect(tag.label.toLowerCase()).not.toBe(UNTAGGED_LABEL.toLowerCase());
    }
    expect(VOCABULARY).toContain(SECURITY_TAG);
  });

  it("a tag is recognised by id or by label, in any case; any other text is kept as written", () => {
    expect(canonicalTag("routing")).toBe("routing");
    expect(canonicalTag("  Routing ")).toBe("routing");
    expect(canonicalTag("FIREWALLS")).toBe("firewall");           // the label, not the id
    expect(canonicalTag("web (http)")).toBe("web");
    expect(canonicalTag(" Week 3 ")).toBe("Week 3");
    expect(tagLabel("vlans")).toBe("VLANs");
    expect(tagLabel("Week 3")).toBe("Week 3");
  });
});

describe("scenario tags — reading a scenario's tags", () => {
  it("drops blanks and repeats, and keeps the order written", () => {
    expect(scenarioTags({ tags: ["Routing", "", "  ", "routing", "nat", "NAT", "Week 3", "week 3"] })).toEqual(["routing", "nat", "Week 3"]);
    expect(scenarioTags({})).toEqual([]);
    expect(scenarioTags({ tags: [] })).toEqual([]);
  });

  it("an older scenario's single group counts as its one tag — unless it states tags", () => {
    expect(scenarioTags({ group: "My course" })).toEqual(["My course"]);
    expect(scenarioTags({ group: "Security" })).toEqual(["security"]);
    expect(scenarioTags({ group: "My course", tags: ["dns"] })).toEqual(["dns"]);
    expect(scenarioTags({ group: "  " })).toEqual([]);
  });

  it("hasTag matches by id or label, ignoring case", () => {
    const s = { tags: ["firewall", "Week 3"] };
    expect(hasTag(s, "Firewalls")).toBe(true);
    expect(hasTag(s, "week 3")).toBe(true);
    expect(hasTag(s, "routing")).toBe(false);
  });

  it("tagsInUse lists the vocabulary's tags first, in its order, then any other as first met", () => {
    const tags = tagsInUse([{ tags: ["Zebra", "troubleshooting"] }, { tags: ["alpha", "dns", "zebra"] }, { group: "switching" }]);
    expect(tags).toEqual(["switching", "dns", "troubleshooting", "Zebra", "alpha"]);
  });
});

describe("scenario tags — the built-in curriculum", () => {
  it("every built-in scenario states a level and at least one tag", () => {
    for (const s of BUILT_IN) {
      expect(typeof s.level === "string" && isNetworkLevel(s.level), `${s.id} level`).toBe(true);
      expect((s.tags ?? []).length, `${s.id} tags`).toBeGreaterThan(0);
      expect(s.group, `${s.id} uses tags, not the older group`).toBeUndefined();
    }
  });

  it("built-in tags come from the vocabulary, written as its ids, with no repeats", () => {
    for (const s of BUILT_IN) {
      for (const tag of s.tags!) expect(VOCABULARY, `${s.id}: ${tag}`).toContain(tag);
      expect(new Set(s.tags).size, s.id).toBe(s.tags!.length);
    }
  });

  it("every tag in the vocabulary is used, so the chooser has no empty topic", () => {
    expect(tagsInUse(BUILT_IN)).toEqual(VOCABULARY);
  });

  it("a scenario about two things is filed under both", () => {
    const under = (tag: string) => BUILT_IN.filter(s => hasTag(s, tag)).map(s => s.id);
    for (const tag of ["firewall", "security", "troubleshooting"]) expect(under(tag), tag).toContain("troubleshoot-firewall");
    expect(under("wireless")).toContain("wifi-dhcp");
    expect(under("dhcp")).toContain("wifi-dhcp");
    expect(under("troubleshooting").sort()).toEqual(BUILT_IN.filter(s => s.id.startsWith("troubleshoot-")).map(s => s.id).sort());
  });
});

describe("scenario tags — the docs", () => {
  // docs/scenarios.md tables every built-in with its level and tags; they are
  // written by hand there, so hold them to what each scenario states.
  it("docs/scenarios.md lists each built-in scenario with its real level and tags", () => {
    const doc = readFileSync(join(import.meta.dir, "..", "docs", "scenarios.md"), "utf8");
    for (const s of BUILT_IN) {
      const row = doc.split("\n").find(line => line.startsWith(`| \`${s.id}\` |`));
      expect(row, s.id).toBeDefined();
      const cells = row!.split("|").map(c => c.trim());
      expect({ id: s.id, level: cells[3], tags: cells[4] })
        .toEqual({ id: s.id, level: levelLabel(s.level!), tags: s.tags!.map(tag => `\`${tag}\``).join(", ") });
    }
    for (const tag of SCENARIO_TAGS) expect(doc, tag.id).toContain(`| \`${tag.id}\` | ${tag.label} |`);
  });
});

describe("scenario list", () => {
  const ids = (lines: string[]) => lines.filter(l => l.startsWith("  ")).map(l => l.trim().split(" ")[0]);

  it("lists every scenario once, under its level, Basic first, with its tags", () => {
    const result = exec("scenario list");
    expect(result.ok).toBe(true);
    expect(ids(result.output).sort()).toEqual(SCENARIOS.map(s => s.id).sort());
    const headings = result.output.filter(l => !l.startsWith("  "));
    // The registry is shared by the whole test run: another suite's imported scenario may state no level.
    expect(headings).toEqual(["Basic:", "Intermediate:", "Advanced:", ...(SCENARIOS.some(s => !s.level) ? ["No level stated:"] : [])]);
    expect(result.output).toContain("  troubleshoot-firewall — Troubleshoot: overzealous firewall [firewall, security, troubleshooting]");
    const basic = result.output.slice(1, result.output.indexOf("Intermediate:"));
    expect(ids(basic)).toEqual(SCENARIOS.filter(s => s.level === "basic").map(s => s.id));
  });

  it("is not narrowed by the learner level — the console is ungated", () => {
    exec("level basic security off");
    expect(ids(exec("scenario list").output).length).toBe(SCENARIOS.length);
  });

  it("narrows to one tag (by id or label) or one level", () => {
    expect(ids(exec("scenario list wireless").output)).toEqual(["wifi-join", "troubleshoot-wifi", "wifi-dhcp"]);
    expect(ids(exec("scenario list Firewalls").output).sort()).toEqual(["firewall-guard", "harden-gateway", "stateful-firewall", "troubleshoot-firewall"]);
    expect(ids(exec("scenario list advanced").output)).toEqual(["across-the-internet"]);
    expect(exec("scenario list ADVANCED").output[0]).toBe("Advanced:");
  });

  it("returns the listed scenarios as data", () => {
    const data = exec("scenario list nat").data as { id: string; name: string; level: string | null; tags: string[] }[];
    expect(data.map(s => s.id).sort()).toEqual(["across-the-internet", "nat-gateway", "port-forward"]);
    expect(data.find(s => s.id === "port-forward")).toEqual({ id: "port-forward", name: "Publish a web server (port-forward)", level: "intermediate", tags: ["nat", "web"] });
  });

  it("a word that names nothing is refused, with the levels and tags there are", () => {
    const result = exec("scenario list quantum");
    expect(result.ok).toBe(false);
    expect(result.output[0]).toContain('"quantum"');
    expect(result.output[1]).toContain("basic, intermediate, advanced");
    for (const tag of VOCABULARY) expect(result.output[1], tag).toContain(tag);
  });

  it("an imported scenario is listed with its own tags; one with no level under its own heading", () => {
    const base = { objective: "x", topology: { version: 1, devices: [], links: [] }, checks: [] };
    registerScenario({ ...base, id: "zz-tagged", name: "Tagged", level: "basic", tags: ["Week 3", "Routing"] });
    registerScenario({ ...base, id: "zz-bare", name: "Bare" });
    try {
      const out = exec("scenario list").output;
      expect(out).toContain("  zz-tagged — Tagged [Week 3, routing]");
      const unlevelled = out.slice(out.indexOf("No level stated:"));
      expect(unlevelled[0]).toBe("No level stated:");                 // the last heading
      expect(unlevelled.slice(1).every(line => line.startsWith("  "))).toBe(true);
      expect(unlevelled).toContain("  zz-bare — Bare");
      expect(unlevelled).not.toContain("  zz-tagged — Tagged [Week 3, routing]");
      expect(ids(exec("scenario list \"week 3\"").output)).toEqual(["zz-tagged"]);
      expect(ids(exec("scenario list routing").output)).toContain("zz-tagged");
    } finally { unregisterScenario("zz-tagged"); unregisterScenario("zz-bare"); }
  });
});
