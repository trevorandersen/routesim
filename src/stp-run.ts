/**
 * The spanning-tree experiment a learner watches (`stp`, `run stp`, `stp
 * replay`): the live bridges and their clock, each BPDU as a frame on its link,
 * and what every bridge decided, in words.
 *
 * The bridges (stp-network.ts) do not know they are being watched. This module
 * turns their sends into frames the engine admits, draws and captures, and
 * their decisions into log lines filed under the frame that caused them. The
 * engine owns the run and hands in what only it can do (StpRunHost).
 * See docs/src/stp.md.
 */
import type { ActiveTransit, CaptureEntry, Device, EthernetFrame, ExplainLine, Link } from "./types";
import { state } from "./state";
import { getDevice, linkById, linkName } from "./devices";
import { bridgeMacOf } from "./utils";
import { createConfigBpdu, createTcnBpdu } from "./frame";
import { logStep } from "./handlers/shared";
import { StpNetwork } from "./stp-network";
import type { Happening, StpTopology, Unsettled, Verdict } from "./stp-network";
import { compareBid, isRoot, HELLO_MS, MAX_AGE_MS, FORWARD_DELAY_MS, RELAY_AGE_MS } from "./stp-bridge";
import type { Bid, DecidingField, Decision, StpMessage } from "./stp-bridge";
import { bidText, portName, settle } from "./stp";
import type { LiveTopology } from "./stp";

/** What the engine does for the run. */
export interface StpRunHost {
  /** Whether the link takes the frame; logs why when it does not. */
  admit(device: Device, link: Link, frame: EthernetFrame): boolean;
  /** File a frame that has landed; its packet-list row, when one is kept. */
  record(transit: ActiveTransit): CaptureEntry | null;
}

export interface StpOutcome {
  ok: boolean;
  elapsed: number;       // virtual ms from the start of the run to the verdict
  lastChange: number;    // …and to the last time any bridge changed its mind
  roots: string[];
  blocked: { device: string; port: string; peer: string }[];
  sent: { config: number; tcn: number };
  lost: number;
  problems: string[];    // why it did not settle; empty when it did
}

/** Virtual time as a learner reads it: 0.01 s, 30 s to two places, more when a fast cable needs them. */
export function seconds(ms: number): string {
  const text = (ms / 1000).toFixed(3);
  return `${text.endsWith("0") ? text.slice(0, -1) : text} s`;
}

const FIELD: Record<DecidingField, string> = {
  root: "a lower root bridge ID",
  cost: "a lower cost to the root",
  sender: "the same root and cost, from a lower bridge ID",
  txPort: "the same bridge, from a lower port number",
  slot: "the same claim, on a lower port number here",
};

export class StpRun {
  readonly net: StpNetwork<ActiveTransit>;
  outcome: StpOutcome | null = null;
  /** The net's clock when the run began: a replay starts from bridges that have been running a while. */
  readonly epoch: number;
  // The animation's own hold on time (engine tickStp): where the shown clock
  // is, the wall-clock moment it was last moved, and how long to rest on what
  // just happened before skipping on.
  clock: number;
  wall: number | null = null;
  hold = 0;
  segment = { from: 0, to: 0 };

  private lines: ExplainLine[] = [];
  private cause: number | undefined;
  private heardOn = new Map<string, number>();   // bridge+slot → the row of the last BPDU it took up
  private repeats = 0;
  private repeatsSince = 0;
  private starting: string | null = "";
  private sent = { config: 0, tcn: 0 };
  private lost = 0;

  /** From cold, or (with `from`) from that network settled, at the moment it became `topology`. */
  constructor(public topology: LiveTopology, private host: StpRunHost, from: LiveTopology | null) {
    this.net = new StpNetwork<ActiveTransit>(from ?? { bridges: new Map(), wires: new Map() });
    if (from) settle(this.net);
    this.epoch = this.clock = this.net.now;
    this.net.hooks = {
      happened: h => this.happened(h),
      send: (from, to, wire, message, news) => this.send(from, to, wire.id, wire.latency, message, news),
      lost: transit => this.landed(transit),
    };
    if (from) for (const text of describeChange(from, topology)) this.announce(text);
    this.starting = from ? null : "It has heard from no other bridge, so it claims to be the root itself";
    this.net.apply(topology);
    this.starting = null;
  }

  /** An edit made while the run is on: it happens to these bridges, now. */
  edit(topology: LiveTopology): void {
    if (topology.key === this.topology.key) return;
    for (const text of describeChange(this.topology, topology)) this.announce(text);
    this.topology = topology;
    this.net.apply(topology);
    if (!topology.bridges.size) this.outcome = { ok: false, elapsed: this.elapsed(), lastChange: this.elapsed(), roots: [], blocked: [], sent: this.sent, lost: this.lost, problems: ["No switch is running spanning tree any more"] };
  }

  elapsed(at = this.net.now): number { return at - this.epoch; }

  /** Let one thing happen. True when a bridge learnt or decided something by it. */
  advance(): boolean {
    const h = this.net.step();
    const verdict = this.net.verdict();
    if (verdict.done) this.outcome = this.result(verdict);
    return !!h?.news;
  }

  /** How far each drawn BPDU has got by the shown clock. */
  moveTransits(): void {
    for (const t of state.simulation.transits) if (t.due) t.progress = Math.min(1, Math.max(0, (this.clock - t.due.sent) / (t.due.lands - t.due.sent)));
  }

  private announce(text: string): void {
    const device = state.devices.find(d => this.topology.bridges.has(d.id));
    if (device) logStep(device, "sim-stp", `${seconds(this.elapsed())}: ${text}`);
  }

  private happened(h: Happening<ActiveTransit>): void {
    const device = getDevice(h.bridge);
    if (!device) { if (h.arrival?.ref) this.landed(h.arrival.ref); return; }
    if (h.news) state.simulation.stepIndex++;
    this.cause = undefined;
    const said = h.decisions.map(d => ({ text: this.describe(device, d), repeat: d.note === "heard" && (d.verdict === "refresh" || d.verdict === "own" || d.verdict === "inferior") }));
    if (this.starting) said.unshift({ text: this.starting, repeat: false });
    if (h.timer?.what === "hello" && !h.decisions.length) said.push({ text: `As the root it sends a BPDU every ${HELLO_MS / 1000} s, so the others know it is still there`, repeat: true });
    if (h.timer?.what === "tcn" && !h.decisions.length) said.push({ text: "Its topology change notification has not been acknowledged, so it sends it again", repeat: true });
    this.lines = said.map(s => ({ device: device.name, kind: "sim-stp", text: `${seconds(this.elapsed())}: ${s.text}` }));

    if (h.arrival) {
      this.landed(h.arrival.ref!);
      const row = this.host.record(h.arrival.ref!);
      if (row) { row.at = this.elapsed(); row.outcome = this.lines; this.cause = row.no; this.heardOn.set(`${h.bridge} ${h.arrival.slot}`, row.no); }
      if (!h.news && this.repeats++ === 0) this.repeatsSince = this.elapsed();
    } else if (h.timer?.what === "expiry") {
      this.cause = this.heardOn.get(`${h.bridge} ${h.timer.slot}`);   // the last it did hear
    }
    if (h.news && this.repeats) {
      if (this.elapsed() - this.repeatsSince >= HELLO_MS) logStep(device, "sim-stp", `${seconds(this.elapsed())}: Since ${seconds(this.repeatsSince)}, ${this.repeats} ${this.repeats === 1 ? "BPDU has" : "BPDUs have"} only repeated what was already known`);
      this.repeats = 0;
    }
    said.forEach((s, i) => { if (!s.repeat) logStep(device, "sim-stp", this.lines[i].text); });
    if (h.flush && Array.isArray(device.config?.macTable)) device.config.macTable = device.config.macTable.filter(e => e.type === "STATIC");
  }

  private send(from: { bridge: string; slot: number }, to: { bridge: string }, linkId: string, latency: number, message: StpMessage, news: boolean): ActiveTransit | false {
    const device = getDevice(from.bridge), link = linkById(linkId);
    this.sent[message.kind]++;
    if (!device || !link) { this.lost++; return false; }
    const frame = bpduFrame(bridgeMacOf(device), message);
    if (!this.host.admit(device, link, frame)) { this.lost++; return false; }
    const silent = state.options.silentStp;
    const transit: ActiveTransit = {
      frame, linkId, fromDeviceId: from.bridge, toDeviceId: to.bridge, progress: 0, startTime: 0, silent,
      why: this.lines, ...(this.cause != null ? { cause: this.cause } : {}), due: { sent: this.net.now, lands: this.net.now + latency },
    };
    // A hello that only repeats what its receiver knows is captured, not drawn:
    // there are fifteen rounds of them while the ports wait to open.
    if (news && !silent) state.simulation.transits.push(transit);
    return transit;
  }

  private landed(transit: ActiveTransit): void {
    const sim = state.simulation;
    if (sim.transits.includes(transit)) sim.transits = sim.transits.filter(t => t !== transit);
  }

  private name(id: Bid): string {
    for (const [device, bridge] of this.net.bridges) if (compareBid(bridge.id, id) === 0) return getDevice(device)?.name ?? bidText(id);
    return bidText(id);
  }

  private describe(device: Device, d: Decision): string {
    const port = "slot" in d && d.slot != null ? portName(d.slot) : "";
    switch (d.note) {
      case "heard": {
        const { root, cost, sender } = d.vector;
        const claim = `${port} hears ${this.name(sender)} ${compareBid(root, sender) === 0 ? "claim to be the root" : `say the root is ${this.name(root)}, at cost ${cost}`}`;
        switch (d.verdict) {
          case "better": return `${claim} — better than what it had (${FIELD[d.field ?? "root"]})`;
          case "changed": return `${claim} — worse than before, but ${this.name(sender)} speaks for that cable, so it is believed`;
          case "answered": return `${claim} — it knows better, and answers with what it knows`;
          case "refresh": return `${claim} — as before, so that stays good for another ${MAX_AGE_MS / 1000} s, less its age`;
          case "inferior": return `${claim} — worse than what it has from another bridge there, so it is ignored`;
          case "own": return `${port} hears its own BPDU — ignored`;
          case "too-old": return `${claim} — ${MAX_AGE_MS / 1000} s old, too old to use`;
        }
      }
      case "root": {
        const same = compareBid(d.from.root, d.to.root) === 0;
        if (d.to.rootPort == null) return `It knows of no better bridge now, so it claims to be the root itself`;
        const way = `at cost ${d.to.cost}, through ${portName(d.to.rootPort)}`;
        return same ? `Its way to the root ${this.name(d.to.root)} is now ${way}` : `It takes ${this.name(d.to.root)} as the root, ${way}`;
      }
      case "role":
        if (d.to === "root") return `${port} is its root port: the best way to the root`;
        if (d.to === "designated") return `${port} is designated: it speaks for that cable${d.field && d.peer ? ` ahead of ${this.name(d.peer)} (${FIELD[d.field]})` : ""}`;
        return `${port} is an alternate port: ${d.peer ? this.name(d.peer) : "the other end"} speaks for that cable${d.field ? ` (${FIELD[d.field]})` : ""}, and it has a better way to the root`;
      case "phase":
        if (d.phase === "blocking") return `${port} blocks: it carries no data, but goes on hearing BPDUs`;
        if (d.phase === "forwarding") return `${port} is forwarding: it carries data`;
        return `${port} is ${d.phase}${d.phase === "learning" ? " addresses" : ""}, and may carry data at ${seconds(this.elapsed(d.opensAt!))}`;
      case "expired": return `${port} has heard nothing fresh for the maximum age (${MAX_AGE_MS / 1000} s, less the age it arrived with): what ${this.name(d.vector.sender)} said has expired`;
      case "topology-change": {
        const bridge = this.net.bridges.get(device.id);
        const tell = bridge && isRoot(bridge) ? "as the root, it tells every switch to do the same" : "it notifies the root";
        const now = !port ? "Data may go another way now" : `${port} ${bridge?.ports.get(d.slot!)?.phase === "forwarding" ? "now carries data" : "no longer carries data"}`;
        return `${now}: it forgets the addresses it has learnt, and ${tell}`;
      }
      case "tcn-heard": return `${port} hears that the topology changed, and acknowledges it`;
      case "tcn-acknowledged": return "Its topology change notification has been acknowledged";
    }
  }

  private result(verdict: Verdict & { done: true }): StpOutcome {
    const blocked = [...this.net.bridges].flatMap(([id, bridge]) => [...bridge.ports.values()].filter(p => p.role === "alternate").map(p => ({
      device: getDevice(id)?.name ?? "?", port: portName(p.slot), peer: getDevice(this.net.farEnd({ bridge: id, slot: p.slot })?.bridge ?? null)?.name ?? "?",
    })));
    return {
      ok: verdict.settled, elapsed: this.elapsed(), lastChange: this.elapsed(this.net.lastChange),
      roots: [...this.net.bridges].filter(([, b]) => isRoot(b)).map(([id]) => getDevice(id)?.name ?? "?"),
      blocked, sent: this.sent, lost: this.lost, problems: verdict.settled ? [] : [this.problem(verdict.why, verdict.gaveUp)],
    };
  }

  private problem(why: Unsettled, gaveUp: boolean): string {
    const name = (id: string) => getDevice(id)?.name ?? "?";
    const lost = this.lost ? ` ${this.lost} ${this.lost === 1 ? "BPDU was" : "BPDUs were"} lost on the way.` : "";
    switch (why.what) {
      case "aged": return `${name(why.bridge)} is too far from the root. News of the root is ${RELAY_AGE_MS / 1000} s older for each switch that passes it on, and is dropped at ${MAX_AGE_MS / 1000} s, so the switches beyond ${name(why.bridge)} cannot keep it. Shorten the longest path to the root to 19 cables or fewer.`;
      case "roots": return `${name(why.bridge)} and ${name(why.other)} are cabled together but name different roots.${lost}`;
      case "wire": return `${name(why.wire.a.bridge)} and ${name(why.wire.b.bridge)} do not agree about the cable between them.${lost}`;
      case "unacknowledged": return `${name(why.bridge)} never had its topology change notification acknowledged.${lost}`;
      case "moving": return `The bridges were still changing their minds after ${seconds(this.elapsed())}${gaveUp ? ", when the run was stopped" : ""}.${lost}`;
    }
  }
}

/** What an edit did to the tree's inputs, for the log. */
export function describeChange(from: StpTopology, to: StpTopology): string[] {
  const name = (id: string) => getDevice(id)?.name ?? "a removed switch";
  const between = (w: { a: { bridge: string }; b: { bridge: string } }) => `${name(w.a.bridge)}–${name(w.b.bridge)}`;
  const out: string[] = [];
  for (const id of from.bridges.keys()) if (!to.bridges.has(id)) out.push(`${name(id)} stops running spanning tree`);
  for (const [id, bid] of to.bridges) {
    const was = from.bridges.get(id);
    if (!was) out.push(`${name(id)} starts running spanning tree`);
    else if (compareBid(was, bid) !== 0) out.push(`${name(id)}'s bridge ID changes from ${bidText(was)} to ${bidText(bid)}, so it starts again`);
  }
  for (const [id, w] of from.wires) if (!to.wires.has(id)) out.push(`The cable ${between(w)} goes down`);
  for (const [id, w] of to.wires) if (!from.wires.has(id)) { const link = linkById(id); out.push(`The cable ${link ? linkName(link) : between(w)} comes up`); }
  return out;
}

function bpduFrame(srcMac: string, message: StpMessage): EthernetFrame {
  if (message.kind === "tcn") return createTcnBpdu(srcMac);
  const { root, cost, sender, txPort } = message.vector;
  return createConfigBpdu(srcMac, {
    rootId: bidText(root), rootCost: cost, bridgeId: bidText(sender), portId: portName(txPort),
    messageAge: message.messageAge, maxAge: MAX_AGE_MS, helloTime: HELLO_MS, forwardDelay: FORWARD_DELAY_MS,
    topologyChange: message.tc, topologyChangeAck: message.tca,
  });
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The run's result, for the terminal and `run stp`. */
export function stpOutcomeLines(o: StpOutcome): string[] {
  const bpdus = `${plural(o.sent.config + o.sent.tcn, "BPDU")} sent${o.sent.tcn ? ` (${o.sent.tcn} of them topology change notifications)` : ""}${o.lost ? `, ${o.lost} lost` : ""}`;
  const blocked = o.blocked.length ? o.blocked.map(b => `${b.device} ${b.port} (toward ${b.peer})`).join(", ") : "none (no loop to break)";
  return [
    o.ok ? `Spanning tree converged: the last change was at ${seconds(o.lastChange)}, and nothing has changed since (${seconds(o.elapsed)}).`
      : `Spanning tree did not converge in ${seconds(o.elapsed)}.`,
    ...o.problems.map(p => `  ${p}`),
    `  Root bridge: ${o.roots.join(", ") || "(none)"}`,
    `  Blocking ports: ${blocked}`,
    `  ${bpdus}`,
    ...(o.ok ? [] : ["  The canvas now shows the tree these switches would settle on if no BPDU were lost."]),
  ];
}
