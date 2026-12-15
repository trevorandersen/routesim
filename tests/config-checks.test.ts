// A scenario's `config` check is data from a file. Both halves are defined
// (scenarios.ts): which fields it may read, with the kind of value each holds,
// and what "equals" means. It used to read any property by name and compare
// with `===` — so a misspelt field with no `equals` PASSED (two absent values
// are identical) and `openPorts` equal to [80,443] could never pass (two
// arrays are never the same object). Review D13.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { checkScenario, isValidScenarioCheck, scenarioIssue, CONFIG_CHECK_FIELDS, SCENARIOS, type Scenario } from "../src/scenarios";
import { runConsoleScript } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => {
  resetState();
  expect(runConsoleScript("add computer A\nadd server SRV\nadd switch S\nip A 10.0.0.1/24\nports A 80,443").filter(r => !r.ok)).toEqual([]);
});

const dev = (name: string) => state.devices.find(d => d.name === name)!;
const check = (device: string, field: string, equals?: unknown) =>
  ({ kind: "config", device, field, label: "l", ...(equals === undefined ? {} : { equals }) });
const scenario = (...checks: object[]) =>
  ({ id: "x", name: "X", objective: "", topology: { version: 1, devices: [], links: [] }, checks });
const grade = (device: string, field: string, equals: unknown) => {
  const c = check(device, field, equals);
  expect(isValidScenarioCheck(c)).toBe(true);
  return checkScenario(scenario(c) as unknown as Scenario).checks[0];
};
const passes = (device: string, field: string, equals: unknown) => grade(device, field, equals).passed;

describe("import: a config check must say what it expects, of a field that exists (D13)", () => {
  it("the reviewer's two checks: the list is accepted, the misspelt field with no expectation is refused", () => {
    expect(isValidScenarioCheck(check("A", "openPorts", [80, 443]))).toBe(true);
    expect(isValidScenarioCheck(check("A", "ipv4Adress"))).toBe(false);
    expect(scenarioIssue(scenario(check("A", "openPorts", [80, 443]), check("A", "ipv4Adress"))))
      .toBe(`"x" check 2 names the field "ipv4Adress", which a config check cannot read (it can read: ${Object.keys(CONFIG_CHECK_FIELDS).join(", ")})`);
  });

  it("no `equals` is refused — `equals: null` is how a check says \"not set\"", () => {
    expect(scenarioIssue(scenario(check("A", "gatewayIpv4Address")))).toBe(`"x" check 1 has no "equals" — say what gatewayIpv4Address must be (null for "not set")`);
    expect(scenarioIssue(scenario(check("A", "ipForward")))).toBe(`"x" check 1 has no "equals" — say what ipForward must be`);
    expect(scenarioIssue(scenario(check("A", "gatewayIpv4Address", null)))).toBeNull();
  });

  it("the expectation must have the field's kind", () => {
    const refused: [string, unknown, string][] = [
      ["ipv4Address", 167772161, `expects ipv4Address to equal 167772161, but ipv4Address holds text, or null for "not set"`],
      ["prefixLength", "24", `expects prefixLength to equal "24", but prefixLength holds a number, or null for "not set"`],
      ["ipForward", "true", `expects ipForward to equal "true", but ipForward holds true or false`],
      ["ipForward", null, `expects ipForward to equal null, but ipForward holds true or false`],
      ["openPorts", 80, `expects openPorts to equal 80, but openPorts holds a list of whole numbers, or null for "none"`],
      ["openPorts", ["80"], `expects openPorts to equal ["80"], but openPorts holds a list of whole numbers, or null for "none"`],
      ["openPorts", { 0: 80 }, `expects openPorts to equal {"0":80}, but openPorts holds a list of whole numbers, or null for "none"`],
    ];
    for (const [field, equals, why] of refused) expect(scenarioIssue(scenario(check("A", field, equals)))).toBe(`"x" check 1 ${why}`);
    const accepted: [string, unknown][] = [["ipv4Address", ""], ["ipv4Address", null], ["prefixLength", 0], ["prefixLength", null],
      ["ipForward", false], ["openPorts", []], ["openPorts", null], ["httpTitle", "Hello"]];
    for (const [field, equals] of accepted) expect(scenarioIssue(scenario(check("A", field, equals)))).toBeNull();
  });

  it("a field is only a field: nothing inherited from Object is one, and structures are not readable", () => {
    for (const field of ["constructor", "toString", "__proto__", "hasOwnProperty", "arpTable", "interfaces", "dot1x", "vlans"]) {
      expect(isValidScenarioCheck(check("A", field, null))).toBe(false);
    }
  });

  it("every built-in scenario still validates", () => {
    for (const s of SCENARIOS) expect(scenarioIssue(s)).toBeNull();
  });
});

describe("grading: what equals means, value by value (D13)", () => {
  it("equal lists pass; one item different, missing or extra fails; order and repeats do not matter", () => {
    expect(passes("A", "openPorts", [80, 443])).toBe(true);
    expect(passes("A", "openPorts", [443, 80])).toBe(true);
    expect(passes("A", "openPorts", [80, 80, 443])).toBe(true);
    expect(passes("A", "openPorts", [80, 8443])).toBe(false);
    expect(passes("A", "openPorts", [80])).toBe(false);
    expect(passes("A", "openPorts", [80, 443, 22])).toBe(false);
    expect(passes("A", "openPorts", [])).toBe(false);
    expect(grade("A", "openPorts", [80, 8443]).why![0]).toBe("A's openPorts is [80,443]; the goal needs [80,8443].");
  });

  it("not set: null, an empty string and an empty list all mean it, on both sides", () => {
    expect(dev("A").config.gatewayIpv4Address || "").toBe("");
    for (const nothing of [null, ""]) expect(passes("A", "gatewayIpv4Address", nothing)).toBe(true);
    expect(passes("A", "ipv4Address", null)).toBe(false);
    expect(grade("A", "ipv4Address", null).why![0]).toBe(`A's ipv4Address is "10.0.0.1"; the goal needs it not set.`);
    delete dev("A").config.openPorts;
    expect([passes("A", "openPorts", null), passes("A", "openPorts", []), passes("A", "openPorts", [80])]).toEqual([true, true, false]);
    dev("A").config.openPorts = [];
    expect([passes("A", "openPorts", null), passes("A", "openPorts", [])]).toEqual([true, true]);
  });

  it("zero is a value, not \"not set\"", () => {
    dev("A").config.prefixLength = 0;
    expect([passes("A", "prefixLength", 0), passes("A", "prefixLength", null), passes("A", "prefixLength", 24)]).toEqual([true, false, false]);
    delete dev("A").config.prefixLength;
    expect([passes("A", "prefixLength", 0), passes("A", "prefixLength", null)]).toEqual([false, true]);
    dev("A").config.prefixLength = 24;
    expect([passes("A", "prefixLength", 24), passes("A", "prefixLength", 0)]).toEqual([true, false]);
  });

  it("false is a value: an untouched flag reads as its default, and never as \"anything\"", () => {
    expect(dev("A").config.ipForward).toBeUndefined();
    expect([passes("A", "ipForward", false), passes("A", "ipForward", true)]).toEqual([true, false]);
    dev("A").config.ipForward = true;
    expect([passes("A", "ipForward", false), passes("A", "ipForward", true)]).toEqual([false, true]);
    // dnsmasq runs on a server unless stopped; a computer has none to run.
    expect([passes("SRV", "dnsmasqRunning", true), passes("SRV", "dnsmasqRunning", false)]).toEqual([true, false]);
    dev("SRV").config.dnsmasqRunning = false;
    expect([passes("SRV", "dnsmasqRunning", true), passes("SRV", "dnsmasqRunning", false)]).toEqual([false, true]);
    expect([passes("A", "dnsmasqRunning", true), passes("A", "dnsmasqRunning", false)]).toEqual([false, false]);
    expect(grade("SRV", "dnsmasqRunning", true).why![0]).toBe("SRV's dnsmasqRunning is false; the goal needs true.");
  });

  it("text is compared exactly, and a number is never text", () => {
    expect([passes("A", "ipv4Address", "10.0.0.1"), passes("A", "ipv4Address", "10.0.0.10"), passes("A", "ipv4Address", "")]).toEqual([true, false, false]);
    expect(grade("A", "gatewayIpv4Address", "10.0.0.254").why![0]).toBe(`A's gatewayIpv4Address is not set; the goal needs "10.0.0.254".`);
  });

  it("a device that is not there fails with that reason, whatever is expected", () => {
    for (const equals of [null, "", "x"]) expect(passes("Nobody", "ipv4Address", equals)).toBe(false);
  });
});
