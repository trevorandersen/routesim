// "PC-1 has authenticated" is not "PC-1 can ping". The bundled 802.1X exercise
// graded only the ping, and a port forced open carries the ping with nobody
// having logged in: `portauth SW-1 Ethernet1 force-authorized` completed an
// exercise about authentication (consolidation review 2). The `dot1x` goal asks
// the first question — a session, on the port the host is cabled to now, under
// 802.1X control now — and the exercise states it beside the ping.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state, undo } from "../src/state";
import { dot1xSession } from "../src/devices";
import { runConsoleCommand as exec, runConsoleScript } from "../src/commands";
import { getScenario, checkScenario, isValidScenarioCheck, type Scenario } from "../src/scenarios";
import { buildConfigPayload, parseConfig, applyConfig } from "../src/config";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
const ID = "port-auth-8021x";
const SESSION = "PC-1 has authenticated on SW-1's 802.1X port";
const PING = "PC-1 can reach PC-2 through the authenticated port";
const SOLVE = "supplicant PC-1 emp01 Net$2024\nrun dot1x PC-1";
const dev = (name: string) => state.devices.find(d => d.name === name)!;
const script = (text: string) => expect(runConsoleScript(text).filter(r => !r.ok).map(r => r.output.join(" "))).toEqual([]);
const grade = () => Object.fromEntries(checkScenario(getScenario(ID)!).checks.map(c => [c.label, c.passed]));
const why = (label: string) => checkScenario(getScenario(ID)!).checks.find(c => c.label === label)!.why!.join(" ");

beforeEach(() => { resetState(); script(`scenario load ${ID}`); });

describe("the 802.1X exercise asks for the login, not only the ping", () => {
  it("starts with neither goal met", () => {
    expect(grade()).toEqual({ [SESSION]: false, [PING]: false });
    expect(why(SESSION)).toBe("SW-1 Ethernet1 is under 802.1X control and PC-1 has not authenticated — give it an identity with supplicant PC-1 <identity> <password>, then run dot1x PC-1.");
  });

  it("the reference route meets both", () => {
    script(SOLVE);
    expect(grade()).toEqual({ [SESSION]: true, [PING]: true });
    expect(exec("scenario check").ok).toBe(true);
  });

  it("forcing the port open delivers the ping and does not complete the exercise", () => {
    script("portauth SW-1 Ethernet1 force-authorized");
    expect(exec("run ping PC-1 10.10.0.20").ok).toBe(true);
    expect(grade()).toEqual({ [SESSION]: false, [PING]: true });
    expect(why(SESSION)).toContain("SW-1 Ethernet1 is not under 802.1X control (its port-control is force-authorized)");
    const result = exec("scenario check");
    expect(result.ok).toBe(false);
    expect(result.output!.join("\n")).toContain("without anyone authenticating");
  });

  it("a session earned and then overridden by hand no longer counts", () => {
    script(`${SOLVE}\nportauth SW-1 Ethernet1 force-authorized`);
    expect(grade()).toEqual({ [SESSION]: false, [PING]: true });
    script("portauth SW-1 Ethernet1 auto");            // back under control: the old session is gone
    expect(grade()).toEqual({ [SESSION]: false, [PING]: false });
    script("run dot1x PC-1");
    expect(grade()).toEqual({ [SESSION]: true, [PING]: true });
  });

  it("the session is the cable's: re-cabling PC-1 to an uncontrolled port earns nothing", () => {
    script(`${SOLVE}\nunlink PC-1 SW-1\nlink PC-1 SW-1 auto 4`);
    expect(grade()).toEqual({ [SESSION]: false, [PING]: true });
    expect(why(SESSION)).toContain("SW-1 Ethernet4 is not under 802.1X control");
  });

  it("reaching PC-2 by another switch is not authenticating on SW-1", () => {
    script("unlink PC-1 SW-1\nadd switch SW-2\nlink PC-1 SW-2\nlink SW-2 SW-1 auto 5");
    expect(grade()).toEqual({ [SESSION]: false, [PING]: true });
    expect(why(SESSION)).toBe("PC-1 is not cabled to SW-1.");
  });

  it("a forced-closed port, a rejected login and a missing device each say so", () => {
    script("portauth SW-1 Ethernet1 force-unauthorized");
    expect(why(SESSION)).toContain("SW-1 Ethernet1 is forced closed (force-unauthorized), so no login on it can succeed");
    script("portauth SW-1 Ethernet1 auto\nsupplicant PC-1 emp01 wrong");
    expect(exec("run dot1x PC-1").ok).toBe(false);
    expect(grade()).toEqual({ [SESSION]: false, [PING]: false });
    expect(why(SESSION)).toContain("PC-1 has not authenticated — run dot1x PC-1 first");
    script("remove PC-1");
    expect(why(SESSION)).toBe("There is no device called PC-1.");
  });

  it("turning management off is not a way through: port control still applies, and a session still counts", () => {
    script("managed SW-1 off");
    expect(grade()).toEqual({ [SESSION]: false, [PING]: false });
    script(SOLVE);
    expect(grade()).toEqual({ [SESSION]: true, [PING]: true });
  });

  it("undoing the login takes the session back", () => {
    script(SOLVE);
    expect(dot1xSession(dev("SW-1"), dev("PC-1")).authenticated).toBe(true);
    undo();   // the run's undo point
    expect(grade()[SESSION]).toBe(false);
  });

  it("a session is not saved: a reloaded network must authenticate again", () => {
    script(SOLVE);
    applyConfig(parseConfig(JSON.stringify(buildConfigPayload())));
    state.activeScenarioId = ID;
    expect(grade()).toEqual({ [SESSION]: false, [PING]: false });
    script("run dot1x PC-1");
    expect(grade()).toEqual({ [SESSION]: true, [PING]: true });
  });
});

describe("the dot1x goal in an author's own scenario", () => {
  it("needs a host and a switch, as text", () => {
    expect(isValidScenarioCheck({ kind: "dot1x", host: "A", switch: "S", label: "l" })).toBe(true);
    for (const bad of [{ host: "A" }, { switch: "S" }, { host: 1, switch: "S" }, { host: "A", switch: "" }]) {
      expect(isValidScenarioCheck({ kind: "dot1x", label: "l", ...bad })).toBe(false);
    }
  });

  it("a device that is not a switch, or a peer that cannot be a supplicant, fails with the reason", () => {
    resetState();
    script("add switch S\nmanaged S on\nadd router R\nadd computer A\nadd computer B\nlink R S\nlink A S");
    script("portauth S Ethernet1 auto");
    const one = (host: string, sw: string) => checkScenario({ id: "t", name: "t", objective: "", topology: {}, checks: [{ kind: "dot1x", host, switch: sw, label: "x" }] } as Scenario).checks[0];
    expect(one("R", "S")).toMatchObject({ passed: false, why: ["S Ethernet1 is under 802.1X control and R cannot authenticate (it is not an 802.1X supplicant)."] });
    expect(one("A", "S").why![0]).toContain("S Ethernet2 is not under 802.1X control");
    expect(one("S", "A").why![0]).toBe("A is not a switch, so it has no port to authenticate S on.");
    expect(one("A", "nobody").why![0]).toBe("There is no device called nobody.");
  });
});
