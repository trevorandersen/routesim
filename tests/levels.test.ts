/**
 * Learner levels (levels.ts): the networking level and the cybersecurity track
 * decide which tools and scenarios are OFFERED. These tests pin the rule, the
 * classification of every ribbon tool and built-in scenario, and the front
 * doors (the console `level` command, the URL, the Guide).
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { state } from "../src/state";
import { LEVELS, DEFAULT_LEVEL, TOOL_NEEDS, SCENARIO_NEEDS, needMet, toolAvailable, scenarioAvailable, toolBlockReason, toolNeed, describeLevel } from "../src/levels";
import type { Need } from "../src/levels";
import type { NetworkLevel } from "../src/types";
import { getScenario, SCENARIOS, registerScenario, unregisterScenario } from "../src/scenarios";
import { CURRICULUM } from "../src/scenario-library";
import { runConsoleCommand } from "../src/commands";
import { parseSettingsFromUrl, buildSettingsQuery } from "../src/settings-url";
import { resetState, registerNoopCallbacks } from "./helpers";

const BUILT_IN = [getScenario("connect-lan")!, ...CURRICULUM];
const RANK: Record<NetworkLevel, number> = { basic: 0, intermediate: 1, advanced: 2 };
const template = readFileSync("template.html", "utf8");
const ribbonTools = [...new Set([...template.matchAll(/data-tool="([^"]+)"/g)].map(m => m[1]))];

beforeEach(() => { registerNoopCallbacks(); resetState(); });

describe("levels — the rule", () => {
  it("levels are cumulative and the track is independent of them", () => {
    expect(needMet({ level: "basic" }, "basic", false)).toBe(true);
    expect(needMet({ level: "intermediate" }, "basic", true)).toBe(false);
    expect(needMet({ level: "intermediate" }, "advanced", false)).toBe(true);
    expect(needMet({ level: "basic", security: true }, "advanced", false)).toBe(false);
    expect(needMet({ level: "basic", security: true }, "basic", true)).toBe(true);
    expect(needMet({ level: "intermediate", security: true }, "basic", true)).toBe(false);
  });

  it("the default offers everything, so nothing changes until a level is chosen", () => {
    expect(state.level).toBe(DEFAULT_LEVEL);
    expect(state.options.securityTrack).toBe(true);
    for (const tool of ribbonTools) expect(toolAvailable(tool), tool).toBe(true);
    for (const s of BUILT_IN) expect(scenarioAvailable(s.id), s.id).toBe(true);
  });
});

describe("levels — tools", () => {
  it("classifies only tools the ribbon has", () => {
    for (const tool of Object.keys(TOOL_NEEDS)) expect(ribbonTools, tool).toContain(tool);
  });

  it("Basic without the track offers switching and basic routing, and nothing above", () => {
    state.level = "basic"; state.options.securityTrack = false;
    const offered = ribbonTools.filter(toolAvailable).sort();
    expect(offered).toEqual(["computer", "configure", "connect", "hub", "router", "select", "server", "switch"]);
  });

  it("Intermediate adds VLANs, WiFi, NAT's border router and the service presets; Advanced adds the internet", () => {
    state.options.securityTrack = false;
    state.level = "intermediate";
    for (const tool of ["managed-switch", "laptop", "access-point", "border-router", "dns-server", "dhcp-server", "web-server"]) expect(toolAvailable(tool), tool).toBe(true);
    expect(toolAvailable("internet")).toBe(false);
    state.level = "advanced";
    expect(toolAvailable("internet")).toBe(true);
    for (const tool of ["firewall", "ids", "kali", "attacker", "radius-server"]) expect(toolAvailable(tool), tool).toBe(false);
  });

  it("the track adds the security tools its level can use", () => {
    state.level = "basic"; state.options.securityTrack = true;
    for (const tool of ["firewall", "kali", "attacker"]) expect(toolAvailable(tool), tool).toBe(true);
    for (const tool of ["ids", "radius-server"]) expect(toolAvailable(tool), tool).toBe(false);   // both need a managed switch
    state.level = "intermediate";
    for (const tool of ["ids", "radius-server"]) expect(toolAvailable(tool), tool).toBe(true);
  });

  it("a refused tool says what it needs", () => {
    state.level = "basic"; state.options.securityTrack = false;
    expect(toolBlockReason("switch", "The switch")).toBeNull();
    expect(toolBlockReason("internet", "The internet cloud")).toContain("Advanced networking level");
    expect(toolBlockReason("firewall", "The firewall")).toContain("cybersecurity track");
    const ids = toolBlockReason("ids", "The IDS")!;
    expect(ids).toContain("Intermediate networking level");
    expect(ids).toContain("cybersecurity track");
  });
});

describe("levels — scenarios", () => {
  it("classifies every built-in scenario, and nothing else", () => {
    expect(Object.keys(SCENARIO_NEEDS).sort()).toEqual(BUILT_IN.map(s => s.id).sort());
  });

  // A scenario must not be offered at a level whose ribbon cannot build what
  // its starting network already holds.
  it("no scenario's starting network holds a device above its stated level", () => {
    const toolOf = (d: { type: string; config?: Record<string, unknown> }): string => {
      if (d.type === "switch" && d.config?.managed) return "managed-switch";
      if (d.type === "router" && d.config?.role === "border") return "border-router";
      if (d.type === "server" && d.config?.radius) return "radius-server";
      return d.type;
    };
    for (const s of BUILT_IN) {
      const stated = SCENARIO_NEEDS[s.id];
      const devices = (s.topology as { devices: { type: string; config?: Record<string, unknown> }[] }).devices;
      for (const d of devices) {
        const need: Need = toolNeed(toolOf(d));
        expect(RANK[need.level] <= RANK[stated.level], `${s.id}: ${d.type} needs ${need.level}`).toBe(true);
        if (need.security) expect(stated.security, `${s.id}: ${d.type} is a security device`).toBe(true);
      }
    }
  });

  it("Basic lists the Basic scenarios only", () => {
    state.level = "basic"; state.options.securityTrack = false;
    expect(BUILT_IN.filter(s => scenarioAvailable(s.id)).map(s => s.id).sort())
      .toEqual(["connect-lan", "dhcp-service", "ospf-single-area", "rip-convergence", "static-routes", "troubleshoot-gateway", "troubleshoot-static-route"]);
  });

  it("only Advanced lists the scenario that crosses the internet", () => {
    state.level = "intermediate";
    expect(scenarioAvailable("across-the-internet")).toBe(false);
    state.level = "advanced";
    expect(scenarioAvailable("across-the-internet")).toBe(true);
  });

  it("an imported scenario is always listed", () => {
    state.level = "basic"; state.options.securityTrack = false;
    registerScenario({ id: "levels-test-import", name: "Imported", objective: "x", topology: { version: 1, devices: [], links: [] }, checks: [] });
    try { expect(scenarioAvailable("levels-test-import")).toBe(true); }
    finally { unregisterScenario("levels-test-import"); }
    expect(SCENARIOS.some(s => s.id === "levels-test-import")).toBe(false);
  });
});

describe("levels — front doors", () => {
  it("the console sets and reports the level", () => {
    expect(runConsoleCommand("level").output.join(" ")).toContain("Advanced networking, cybersecurity track on");
    expect(runConsoleCommand("level basic security off").ok).toBe(true);
    expect(state.level).toBe("basic");
    expect(state.options.securityTrack).toBe(false);
    expect(runConsoleCommand("level security on").ok).toBe(true);
    expect(state.level).toBe("basic");
    expect(state.options.securityTrack).toBe(true);
    expect(describeLevel()).toBe("Learner level: Basic networking, cybersecurity track on.");
  });

  it("the console refuses a level it does not know, changing nothing", () => {
    const result = runConsoleCommand("level expert");
    expect(result.ok).toBe(false);
    expect(state.level).toBe("advanced");
  });

  it("the level never stops the console adding a device above it", () => {
    runConsoleCommand("level basic security off");
    expect(runConsoleCommand("add firewall FW-1").ok).toBe(true);
    expect(state.devices.some(d => d.type === "firewall")).toBe(true);
  });

  it("an armed tool the new level does not offer is put down", () => {
    state.tool = "firewall";
    runConsoleCommand("level security off");
    expect(state.tool).toBe("select");
  });

  it("the URL carries the level and the track, and only when they differ from the default", () => {
    expect(buildSettingsQuery()).toBe("");
    const parsed = parseSettingsFromUrl("?level=Intermediate&security=0");
    expect(parsed.level).toBe("intermediate");
    expect(parsed.options.securityTrack).toBe(false);
    expect(parseSettingsFromUrl("?level=expert").ignored).toEqual(["level"]);
    state.level = "basic"; state.options.securityTrack = false;
    const query = buildSettingsQuery();
    expect(query).toContain("level=basic");
    expect(query).toContain("security=0");
  });

  it("the Settings pane offers every level", () => {
    for (const l of LEVELS) expect(template).toContain(`<option value="${l.id}">${l.label}</option>`);
    expect(template).toContain('id="optSecurity"');
  });
});
