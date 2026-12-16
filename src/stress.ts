import type { AppState, Device } from "./types";
import { mulberry32 } from "./prng";
import { isHost } from "./device-registry";
import { quoteArg } from "./tokenize";

export const DEFAULT_STRESS_SEED = 20260706;
export const DEFAULT_STRESS_STEPS = 250;
export const MAX_STRESS_STEPS = 5000;

export interface StressCommandResult {
  ok: boolean;
  output: string[];
}

export interface StressAction {
  step: number;
  command: string;
  accepted: boolean;
  output: string[];
}

export interface StressReport {
  ok: boolean;
  seed: number;
  requestedSteps: number;
  completedSteps: number;
  rejectedCommands: number;
  actions: StressAction[];
  issues: string[];
}

type ExecuteCommand = (command: string) => StressCommandResult;

function pick<T>(values: readonly T[], random: () => number): T {
  return values[Math.floor(random() * values.length)];
}

function integer(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

// A device as a command names it. By name — quoted when it has a space, as a
// collapsed LAN's does ("SW1 LAN") — and never by id: ids are random, and the
// same seed must produce the same commands.
function ref(device: Device): string {
  return quoteArg(device.name);
}

function differentPair(devices: Device[], random: () => number): [Device, Device] | null {
  if (devices.length < 2) return null;
  const firstIndex = integer(random, 0, devices.length - 1);
  const offset = integer(random, 1, devices.length - 1);
  return [devices[firstIndex], devices[(firstIndex + offset) % devices.length]];
}

// One random console command against the network as it stands. Containers —
// collapsed LANs and workstation groups — are part of it: what is hidden in
// what, and the lines drawn for it, is where the model's derived state lives,
// so the generator makes groups, resizes and gathers them, collapses and
// expands LANs, cables groups, and points link commands at drawn lines as well
// as cables. (It used to leave containers out entirely, so nothing it ran could
// reach them.) Many of these are refused, which is the point: a refusal must
// leave the state as sound as an edit does.
function nextCommand(app: AppState, step: number, random: () => number): string {
  const devices = app.devices.filter(device => device.type !== "lan" && device.type !== "group");
  const shown = app.devices.filter(device => !device.hidden);            // what a learner can point at, containers included
  const hosts = devices.filter(device => isHost(device.type));
  const switches = devices.filter(device => device.type === "switch");
  const groups = app.devices.filter(device => device.type === "group");
  const containers = app.devices.filter(device => device.type === "lan" || device.type === "group");
  const visibleLinks = app.links.filter(link => !link.hidden);            // cables drawn as themselves, and lines
  const ends = (link: { from: string; to: string }): [Device, Device] | null => {
    const from = app.devices.find(device => device.id === link.from);
    const to = app.devices.find(device => device.id === link.to);
    return from && to ? [from, to] : null;
  };
  // Redo only means anything straight after an undo, before the next edit ends
  // the branch: drawn like any other command it was almost always empty (and
  // answered "Redone." regardless, so the run looked as if it covered redo).
  if (app.redoStack.length && random() < 0.4) return "redo";
  const roll = integer(random, 0, 19);

  if (roll === 0 && devices.length < 18) {
    const type = pick(["computer", "server", "switch", "router", "firewall", "hub"] as const, random);
    return `add ${type} Stress-${step} at ${integer(random, 20, 900)} ${integer(random, 20, 650)}`;
  }
  if (roll === 1 && shown.length) {
    return `move ${ref(pick(shown, random))} ${integer(random, -200, 1200)} ${integer(random, -200, 900)}`;
  }
  if (roll === 2) {
    // Mostly between what is on the canvas (a group cables every workstation);
    // sometimes by name to a device hidden inside a container.
    const pair = differentPair(random() < 0.8 ? shown : devices, random);
    if (pair) return `link ${ref(pair[0])} ${ref(pair[1])}`;
  }
  if (roll === 3 && visibleLinks.length) {
    const pair = ends(pick(visibleLinks, random));
    if (pair) return `unlink ${ref(pair[0])} ${ref(pair[1])}`;
  }
  if (roll === 4 && devices.length > 4) return `remove ${ref(pick(random() < 0.8 ? devices : app.devices, random))}`;
  if (roll === 5 && hosts.length) {
    const host = pick(hosts, random);
    return `ip ${ref(host)} 10.${integer(random, 1, 220)}.${integer(random, 0, 254)}.${integer(random, 1, 254)}/24`;
  }
  if (roll === 6 && switches.length) return `managed ${ref(pick(switches, random))} on`;
  if (roll === 7 && visibleLinks.length) {
    const pair = ends(pick(visibleLinks, random));
    if (pair) return `linkset ${ref(pair[0])} ${ref(pair[1])} latency ${integer(random, 0, 250)}`;
  }
  if (roll === 8) return random() < 0.55 ? "undo" : "redo";
  if (roll === 9) return `theme ${pick(["warm-light", "dark", "blueprint"] as const, random)}`;
  if (roll === 10) return `zoom ${(integer(random, 25, 250) / 100).toFixed(2)}`;
  if (roll === 11) return `topology ${pick(["basic", "vlan-roas", "router-mesh", "wifi-vlan"] as const, random)}`;
  if (roll === 12 && app.devices.length) return `select ${ref(pick(app.devices, random))}`;
  if (roll === 13 && devices.length < 30) return `add group StressGroup-${step} at ${integer(random, 20, 900)} ${integer(random, 20, 650)}`;
  if (roll === 14 && groups.length) return `groupsize ${ref(pick(groups, random))} ${integer(random, 1, 6)}`;
  if (roll === 15) {
    const computers = devices.filter(device => device.type === "computer");
    if (computers.length) {
      const first = integer(random, 0, computers.length - 1);
      const count = Math.min(computers.length, integer(random, 1, 3));
      const chosen = Array.from({ length: count }, (_, n) => computers[(first + n) % computers.length]);
      return `group StressGathered-${step} ${chosen.map(ref).join(" ")}`;
    }
  }
  if (roll === 16 && switches.length) return `collapse ${ref(pick(switches, random))}`;
  if (roll === 17 && containers.length) return `expand ${ref(pick(containers, random))}`;
  if (roll === 18 && app.links.length) {
    // Any link at all: a cable hidden inside a container is named by its ends.
    const pair = ends(pick(random() < 0.6 ? (visibleLinks.length ? visibleLinks : app.links) : app.links, random));
    if (pair) return `${random() < 0.6 ? "shut" : "noshut"} ${ref(pair[0])} ${ref(pair[1])}`;
  }
  if (hosts.length >= 2) {
    const pair = differentPair(hosts, random)!;
    return `run ping ${ref(pair[0])} ${ref(pair[1])}`;
  }
  return "topology basic";
}

/** Runs repeatable command mutations and checks state after every action. */
export function runStressTest(
  seed: number,
  steps: number,
  execute: ExecuteCommand,
  getState: () => AppState,
  diagnose: (app: AppState) => string[],
): StressReport {
  const random = mulberry32(seed);   // its own stream — the sim reseeds the shared one mid-run
  const actions: StressAction[] = [];
  const issues: string[] = [];
  let rejectedCommands = 0;

  for (let index = 0; index < steps; index++) {
    const command = index === 0 ? "topology basic" : nextCommand(getState(), index + 1, random);
    const result = execute(command);
    if (!result.ok) rejectedCommands++;
    actions.push({ step: index + 1, command, accepted: result.ok, output: [...result.output] });

    const thrown = result.output.find(line => line.startsWith("Error:"));
    if (thrown) issues.push(`Action ${index + 1} (${command}) threw: ${thrown.slice(6).trim()}`);
    for (const issue of diagnose(getState())) issues.push(`After action ${index + 1} (${command}): ${issue}`);
    if (issues.length) break;
  }

  return {
    ok: issues.length === 0,
    seed: seed >>> 0,
    requestedSteps: steps,
    completedSteps: actions.length,
    rejectedCommands,
    actions,
    issues: [...new Set(issues)],
  };
}
