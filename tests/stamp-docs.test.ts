/**
 * The docs stamp build-derived figures (the scenario count and the version) from the
 * code, so the Markdown can't drift from the source of truth. These tests pin
 * `stampDoc`'s substitution and guards, and — the point of the whole exercise —
 * assert the committed README, ROADMAP and HTML user guide already carry them, so a
 * new scenario that isn't re-stamped fails CI instead of shipping a stale "28".
 */
import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stampDoc, docParams, DOCS } from "../stamp-docs";
import { getScenario } from "../src/scenarios";
import { CURRICULUM } from "../src/scenario-library";
import { DEVICE_DOCS } from "../src/help";
import { DEVICE_SPECS } from "../src/device-registry";

// The built-in scenarios: connect-lan (scenarios.ts) plus the curriculum. Not
// `SCENARIOS` — other suites register scenarios into that at runtime.
const BUILT_IN = [getScenario("connect-lan"), ...CURRICULUM];

describe("stamp-docs — figures build from the code", () => {
  it("replaces the value between markers and keeps the markers", () => {
    expect(stampDoc("the <!--param:N-->0<!--/param--> cases", { N: 7 }))
      .toBe("the <!--param:N-->7<!--/param--> cases");
  });

  it("is idempotent — stamping twice changes nothing", () => {
    const once = stampDoc("x <!--param:N-->0<!--/param-->", { N: 7 });
    expect(stampDoc(once, { N: 7 })).toBe(once);
  });

  it("fills every occurrence of a repeated marker", () => {
    expect(stampDoc("<!--param:N-->1<!--/param--> … <!--param:N-->2<!--/param-->", { N: 9 }))
      .toBe("<!--param:N-->9<!--/param--> … <!--param:N-->9<!--/param-->");
  });

  it("throws on a marker nothing fills", () => {
    expect(() => stampDoc("<!--param:NOPE-->1<!--/param-->", {})).toThrow("unknown build parameter: {NOPE}");
  });

  it("throws on an opening marker with no close", () => {
    expect(() => stampDoc("<!--param:N-->1 and on", { N: 7 })).toThrow("missing its <!--/param--> close");
  });

  it("counts every scenario the chooser lists, connect-lan included", () => {
    expect(BUILT_IN.every(Boolean)).toBe(true);
    expect(new Set(BUILT_IN.map(s => s!.id)).size).toBe(BUILT_IN.length);
    expect(docParams().SCENARIO_COUNT).toBe(BUILT_IN.length);
  });

  it("the committed docs already carry the live figures", () => {
    const root = join(import.meta.dir, "..");
    const params = docParams();
    for (const file of DOCS) {
      const text = readFileSync(join(root, file), "utf8");
      expect(stampDoc(text, params)).toBe(text);
    }
  });

  // The HTML user guide is hand-written prose, so it can only be held to what
  // is checkable: its stamped figures (above), every scenario by name, and
  // every device the in-app Guide documents.
  it("the user guide names every scenario and every documented device", () => {
    const guide = readFileSync(join(import.meta.dir, "..", "docs", "user-guide.html"), "utf8");
    expect(guide).toContain("<!--param:SCENARIO_COUNT-->");
    expect(guide).toContain("<!--param:VERSION-->");
    const text = guide.replace(/&amp;/g, "&").toLowerCase();
    const missing = BUILT_IN.map(s => s!.name).filter(name => !text.includes(name.toLowerCase()));
    expect(missing).toEqual([]);
    const undocumented = DEVICE_DOCS.map(d => DEVICE_SPECS[d.type].label).filter(l => !text.includes(l.toLowerCase()));
    expect(undocumented).toEqual([]);
  });
});
