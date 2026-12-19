// A scenario's `config` check is data from a file. Both halves are defined
// (scenarios.ts): which fields it may read, with the kind of value each holds,
// and what "equals" means. It used to read any property by name and compare
// with `===` — so a misspelt field with no `equals` PASSED (two absent values
// are identical) and `openPorts` equal to [80,443] could never pass (two
// arrays are never the same object). Review D13.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { checkScenario, isValidScenarioCheck, scenarioIssue, CONFIG_CHECK_FIELDS, SCENARIOS, type Scenario } from "../src/scenarios";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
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

  // A host nobody gave a mask uses /24, so a goal that asks for 24 is met by it;
  // "not set" (null) still asks whether anyone stated one.
  it("an unstated mask reads as the /24 it is in effect", () => {
    expect(dev("SRV").config.prefixLength).toBeUndefined();
    expect([passes("SRV", "prefixLength", 24), passes("SRV", "prefixLength", 16), passes("SRV", "prefixLength", null)]).toEqual([true, false, true]);
    expect(grade("SRV", "prefixLength", 16).why![0]).toBe("SRV's prefixLength is 24; the goal needs 16.");
    expect(runConsoleScript("ip SRV 10.0.0.9/24").every(r => r.ok)).toBe(true);        // already so: nothing is stored
    expect([dev("SRV").config.prefixLength, passes("SRV", "prefixLength", 24), passes("SRV", "prefixLength", null)]).toEqual([undefined, true, true]);
    expect(runConsoleScript("ip SRV 10.0.0.9/16").every(r => r.ok)).toBe(true);
    expect([passes("SRV", "prefixLength", 16), passes("SRV", "prefixLength", 24), passes("SRV", "prefixLength", null)]).toEqual([true, false, false]);
    expect(grade("SRV", "prefixLength", null).why![0]).toBe("SRV's prefixLength is 16; the goal needs it not set.");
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

describe("a field the device cannot have: no expectation is met, and the reason says whose it is (R8)", () => {
  beforeEach(() => {
    expect(runConsoleScript("add router R\nadd firewall F\nadd laptop L\nadd access-point AP\nadd hub H\nadd kali K").filter(r => !r.ok)).toEqual([]);
  });

  it("the reviewer's three: a computer is not unmanaged, a switch has no open ports and no address", () => {
    expect(grade("A", "managed", false)).toMatchObject({ passed: false, why: ["A (Client PC) has no managed setting — that belongs to a switch, so this goal cannot be met on A."] });
    expect(grade("S", "openPorts", [])).toMatchObject({ passed: false, why: ["S (an unmanaged switch) has no openPorts setting — that belongs to a computer, laptop or server, so this goal cannot be met on S."] });
    expect(passes("S", "ipv4Address", null)).toBe(false);
  });

  // Who has what, device by device: everything not listed fails for every value.
  const has: Record<string, string[]> = {
    A: ["ipv4Address", "prefixLength", "ipSource", "gatewayIpv4Address", "macAddress", "dnsServerIp", "openPorts", "listening", "ipForward"],
    S: ["managed"], R: ["role", "ruleLang"], F: ["ruleLang"], AP: ["ssid", "wifiPassword"], H: [],
  };
  has.K = has.A;
  has.L = [...has.A, "ssid", "wifiPassword"];
  has.SRV = [...has.A, "dnsmasqRunning", "dhcpRangeStart", "dhcpRangeEnd", "dhcpRouterIp", "httpEnabled", "httpTitle"];
  for (const [name, fields] of Object.entries(has)) {
    it(`${name}: ${fields.join(", ") || "nothing"}`, () => {
      for (const [field, kind] of Object.entries(CONFIG_CHECK_FIELDS)) {
        const values: unknown[] = kind === "flag" ? [true, false] : kind === "numbers" ? [null, [], [80]] : kind === "listening" ? ["unrestricted", "closed", [80]] : kind === "number" ? [null, 0, 24] : [null, "", "x"];
        const results = values.map(v => grade(name, field, v));
        const refused = results.filter(r => r.why?.[0].includes(`has no ${field} setting`));
        expect([field, refused.length]).toEqual([field, fields.includes(field) ? 0 : values.length]);
        if (!fields.includes(field)) expect(results.some(r => r.passed)).toBe(false);
      }
    });
  }

  it("is asked when graded: a switch has a MAC address of its own only while it is managed", () => {
    const want = "02:00:00:00:00:0A";
    expect(passes("S", "macAddress", want)).toBe(false);
    expect(runConsoleScript("managed S on\nmac S 02:00:00:00:00:0a").every(r => r.ok)).toBe(true);
    expect(passes("S", "macAddress", want)).toBe(true);
    runConsoleScript("managed S off");
    expect(grade("S", "macAddress", want).why![0]).toContain("S (an unmanaged switch) has no macAddress setting");
  });

  it("every built-in scenario asks its config questions of a device that has the field", () => {
    let asked = 0;
    for (const s of SCENARIOS) {
      if (!s.checks.some(c => c.kind === "config")) continue;
      expect(exec(`scenario load ${s.id}`).ok).toBe(true);
      const graded = checkScenario(s).checks;
      s.checks.forEach((c, i) => {
        if (c.kind !== "config") return;
        asked++;
        expect([s.id, c.field, (graded[i].why ?? []).filter(w => w.includes(`has no ${c.field} setting`))]).toEqual([s.id, c.field, []]);
      });
    }
    expect(asked).toBeGreaterThanOrEqual(8);   // WiFi names and passwords, spanning tree on three bridges, the ISP server's gateway
  });
});

// `ports B none` accepts a connection on any port and `ports B closed` refuses
// every one — opposite behaviour — and both met `openPorts == null` and
// `openPorts == []` alike, so an author could not ask for either (consolidation
// review 2). `openPorts` keeps that meaning for the exercises written with it;
// `listening` states the policy.
describe("a host's listening policy: unrestricted, closed, or an exact set", () => {
  beforeEach(() => {
    expect(runConsoleScript("add computer B\nlink A B\nip B 10.0.0.2/24").filter(r => !r.ok)).toEqual([]);
  });
  const connects = (port = 80) => exec(`run connect A B ${port}`).ok;
  const policy = () => ["unrestricted", "closed", [80], [80, 443]].map(equals => passes("B", "listening", equals));

  it("the three states behave differently, and each meets only its own expectation", () => {
    expect(dev("B").config.openPorts).toBeUndefined();            // a new host: no list
    expect([connects(), connects(8080), policy()]).toEqual([true, true, [true, false, false, false]]);
    exec("ports B closed");
    expect([connects(), connects(8080), policy()]).toEqual([false, false, [false, true, false, false]]);
    exec("ports B 80");
    expect([connects(), connects(8080), policy()]).toEqual([true, false, [false, false, true, false]]);
    exec("ports B 443,80");
    expect(policy()).toEqual([false, false, false, true]);
    exec("ports B none");
    expect([connects(8080), policy()]).toEqual([true, [true, false, false, false]]);
  });

  it("the set is compared as a set, and an empty list is closed", () => {
    exec("ports B 80,443");
    expect([passes("B", "listening", [443, 80, 80]), passes("B", "listening", [80, 443, 22])]).toEqual([true, false]);
    exec("ports B closed");
    expect(passes("B", "listening", [])).toBe(true);
  });

  it("a failed goal says what the host does and what is needed, in words", () => {
    expect(grade("B", "listening", "closed").why![0]).toBe("B's listening policy is unrestricted (a connection to any port is accepted); the goal needs closed (every connection is refused).");
    exec("ports B closed");
    expect(grade("B", "listening", "unrestricted").why![0]).toBe("B's listening policy is closed (every connection is refused); the goal needs unrestricted (a connection to any port is accepted).");
    expect(grade("B", "listening", [443, 80]).why![0]).toBe("B's listening policy is closed (every connection is refused); the goal needs ports 80, 443 only.");
    exec("ports B 22");
    expect(grade("B", "listening", "closed").why![0]).toBe("B's listening policy is ports 22 only; the goal needs closed (every connection is refused).");
  });

  it("the expectation must be one of the three: null, another word or a bad port is refused at import", () => {
    const issue = (equals?: unknown) => scenarioIssue(scenario(check("B", "listening", equals)));
    for (const good of ["unrestricted", "closed", [], [80], [1, 65535]]) expect(issue(good)).toBeNull();
    for (const bad of [null, "", "none", "open", true, 80, [0], [70000], [80.5], ["80"]]) {
      expect(issue(bad)).toBe(`"x" check 1 expects listening to equal ${JSON.stringify(bad)}, but listening holds "unrestricted", "closed", or the list of ports it must listen on`);
    }
    expect(issue()).toBe(`"x" check 1 has no "equals" — say what listening must be`);
  });

  it("it belongs to hosts: a switch has no listening policy", () => {
    expect(grade("S", "listening", "closed")).toMatchObject({ passed: false, why: ["S (an unmanaged switch) has no listening setting — that belongs to a computer, laptop or server, so this goal cannot be met on S."] });
  });

  it("openPorts keeps its older meaning: none is none, whichever kind of none", () => {
    for (const set of ["ports B none", "ports B closed"]) {
      exec(set);
      expect([set, passes("B", "openPorts", null), passes("B", "openPorts", []), passes("B", "openPorts", [80])]).toEqual([set, true, true, false]);
    }
    exec("ports B 80,443");
    expect([passes("B", "openPorts", [443, 80]), passes("B", "openPorts", null)]).toEqual([true, false]);
  });

  it("no built-in exercise depends on the ambiguous form", () => {
    for (const s of SCENARIOS) for (const c of s.checks) {
      if (c.kind === "config" && c.field === "openPorts") expect([s.id, Array.isArray(c.equals) && c.equals.length > 0]).toEqual([s.id, true]);
    }
  });
});

