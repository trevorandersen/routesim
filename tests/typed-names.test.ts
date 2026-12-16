// A word the learner types is looked up in tables that are plain objects, and
// every object inherits `toString`, `constructor`, `__proto__`… `save __proto__`
// said "Saved" and nothing was; `load toString`, never saved, tried to read a
// function as a network (review R9). The same lookup served the command table
// itself, the help and the networking levels.
import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import { state } from "../src/state";
import { runConsoleScript, runConsoleCommand as exec } from "../src/commands";
import { registerNoopCallbacks, resetState } from "./helpers";

beforeAll(() => registerNoopCallbacks());
beforeEach(() => resetState());

const INHERITED = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];
const names = () => state.devices.map(d => d.name);

describe("a saved network may have any name (R9)", () => {
  for (const name of [...INHERITED, "lab 1", "Ω"]) {
    it(`"${name}": refused before it is saved; saved, loaded, and overwritten after`, () => {
      exec("add computer A");
      expect(exec(`load "${name}"`)).toEqual({ ok: false, output: [`No saved config named "${name}".`] });
      expect(names()).toEqual(["A"]);
      expect(exec(`save "${name}"`).ok).toBe(true);
      exec("clear"); exec("add computer B");
      expect(exec(`load "${name}"`)).toEqual({ ok: true, output: [`Loaded "${name}".`] });
      expect(names()).toEqual(["A"]);
      exec("add computer C"); exec(`save "${name}"`); exec("clear"); exec(`load "${name}"`);
      expect(names()).toEqual(["A", "C"]);
    });
  }

  it("the names do not touch one another, nor any other object", () => {
    INHERITED.forEach((name, i) => { exec("clear"); exec(`add computer Net-${i}`); exec(`save ${name}`); });
    INHERITED.forEach((name, i) => { exec(`load ${name}`); expect(names()).toEqual([`Net-${i}`]); });
    expect(({} as Record<string, unknown>).devices).toBeUndefined();
    expect(String({})).toBe("[object Object]");
  });
});

describe("the same words anywhere a word is looked up", () => {
  for (const word of INHERITED) {
    it(word, () => {
      expect(runConsoleScript("add computer A\nadd switch S\nadd router R\nadd firewall F\nmanaged S on\nlink A S").every(r => r.ok)).toBe(true);
      expect(exec(word)).toEqual({ ok: false, output: [`Unknown command: ${word.toLowerCase()}. Try "help".`] });
      expect(exec(`help ${word}`).output[0]).toBe("Commands:");
      for (const line of [`level ${word}`, `theme ${word}`, `topology ${word}`, `scenario ${word}`, `add ${word} X`, `show ${word}`, `port S ${word} vlan 1`, `linkset A S ${word} 5`, `cli A ${word}`, `cli S ${word}`, `cli R ${word}`, `cli F iptables -P ${word} DROP`]) {
        const result = exec(line);
        expect([line, typeof result.ok, result.ok && !line.startsWith("cli")]).toEqual([line, "boolean", false]);
        expect([line, /undefined|is not|instance of|native code|\[object|JSON/.test(result.output.join(" "))]).toEqual([line, false]);
      }
    });
  }
});
