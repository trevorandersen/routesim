/**
 * Netcat, and the shell's jobs. `nc` opens a TCP connection, `echo … | nc`
 * sends text over TCP or (-u) as one UDP datagram, and `nc -l` listens and
 * shows what arrives, until Ctrl+C. While an `nc` has somebody to talk to, what
 * is typed in its shell goes to it. See docs/src/netcat.md.
 */
import type { Device } from "../types";
import { state } from "../state";
import { addListener, foregroundListener, listenersOf, portHolder, removeListener } from "../listeners";
import { MAX_DATAGRAM, buildConnectEvents, buildDatagramEvents, buildStreamEvents, buildTalkEvents, joinTarget } from "../simulation";
import type { PingSetup } from "../simulation";
import { readPlan } from "../tcp-run";
import { actInRun, joinRun, liveRun, waitingForTyping } from "../engine";
import { finishInput, hangUp, sendLine } from "../handlers/nc";
import { talksIn } from "../talks";
import { ephemeralPort } from "../prng";
import { octets } from "../transport/wire";
import { terminalLine } from "./core";

export interface NcCommand {
  listen: boolean; udp: boolean; keep: boolean; zero: boolean;
  background: boolean;
  source: number | null;   // -p
  words: string[];         // what is left: the host and the port
}

const USAGE = "usage: nc [-u] [-z] [-p <source port>] <host> <port>, or nc -l [-u] [-k] <port>";
const portOf = (text: string): number | null => /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= 65535 ? Number(text) : null;

/** Read `nc`'s arguments. A string says what is wrong with them. */
export function parseNc(text: string): NcCommand | string {
  const background = text.endsWith("&");
  const words = text.replace(/&$/, "").trim().split(/\s+/).filter(Boolean);
  const nc: NcCommand = { listen: false, udp: false, keep: false, zero: false, background, source: null, words: [] };
  while (words.length) {
    const word = words.shift()!;
    if (!/^-./.test(word)) { nc.words.push(word); continue; }
    for (let i = 1; i < word.length; i++) {
      const letter = word[i];
      if (letter === "l") nc.listen = true;
      else if (letter === "u") nc.udp = true;
      else if (letter === "k") nc.keep = true;
      else if (letter === "z") nc.zero = true;
      else if ("pwq".includes(letter)) {
        const value = word.slice(i + 1) || words.shift();
        if (value == null) return `nc: option requires an argument -- '${letter}'`;
        if (letter === "p" && (nc.source = portOf(value)) == null) return `nc: invalid port ${value}`;
        break;
      } else if ("ec".includes(letter)) return `nc: -${letter} runs a program for whoever connects — not simulated`;
      else if (!"nvN4".includes(letter)) return `nc: invalid option -- '${letter}'\n${USAGE}`;
    }
  }
  if (nc.keep && !nc.listen) return "nc: -k goes with -l";
  if (nc.background && !nc.listen) return "nc: only a listener (nc -l) can run in the background here";
  return nc;
}

const inUse = (device: Device, protocol: "tcp" | "udp", port: number): string | null => {
  const holder = portHolder(device, protocol, port);
  return holder && `nc: Address already in use (${holder} has ${protocol.toUpperCase()} port ${port})`;
};

function listen(device: Device, nc: NcCommand, command: string): string | null {
  if (nc.zero) return "nc: -z goes with a connection, not with -l";
  // `nc -l 5000`, `nc -l -p 5000`, `nc -l 0.0.0.0 5000`
  const words = [...nc.words];
  const portText = nc.source != null ? String(nc.source) : words.pop();
  if (portText == null || words.length > 1) return USAGE;
  if (words.length && words[0] !== "0.0.0.0" && words[0] !== device.config?.ipv4Address) return `nc: Cannot assign requested address (${words[0]} is not ${device.name}'s)`;
  const port = portOf(portText), protocol = nc.udp ? "udp" : "tcp";
  if (port == null) return `nc: invalid port ${portText}`;
  const taken = inUse(device, protocol, port);
  if (taken) return taken;
  const listener = addListener(state.terminal, { protocol, port, keep: nc.keep, background: nc.background, command: command.replace(/\s*&$/, "") });
  const what = `Listening on ${protocol.toUpperCase()} port ${port}`;
  terminalLine("muted", nc.background ? `[${listener.job}] ${what}. kill %${listener.job} closes it.` : `${what}. Ctrl+C closes it.`);
  return null;
}

export interface NcFlow { setup: PingSetup | string; target: string; port: number; mode: "tcp" | "stream" | "udp" | "live"; udp: boolean }

/** What the arguments after `nc` ask for: an error, a run to start, or null when it is done (a listener, or an `nc` that has joined a live run). */
export function readNc(device: Device, args: string, command: string, piped: string | null): string | (() => NcFlow) | null {
  const nc = parseNc(args);
  if (typeof nc === "string") return nc;
  if (nc.listen) return piped != null ? "nc: answering a client from a pipe is not simulated — run nc -l on its own" : listen(device, nc, command);
  if (nc.words.length !== 2) return USAGE;
  const [target, portText] = nc.words, port = portOf(portText);
  if (port == null) return `nc: invalid port ${portText}`;
  if (nc.zero && (piped != null || nc.udp)) return nc.udp ? "nc: -z with -u is not simulated: a UDP port that is open does not answer" : "nc: -z sends nothing, so there is nothing to pipe into it";
  const taken = nc.source != null ? inUse(device, nc.udp ? "udp" : "tcp", nc.source) : null;
  if (taken) return taken;
  const srcPort = nc.source ?? undefined, udp = nc.udp, protocol = udp ? "udp" : "tcp";
  if (piped == null && !nc.zero) {
    if (!liveRun()) return () => ({ setup: buildTalkEvents(device, target, port, protocol, srcPort), target, port, mode: "live", udp });
    const to = joinTarget(device, target);
    if (typeof to === "string") return to;
    joinRun(device, to.ip, port, protocol, srcPort ?? ephemeralPort());
    return null;
  }
  if (nc.udp) return () => ({ setup: buildDatagramEvents(device, target, port, piped!, srcPort), target, port, mode: "udp", udp });
  if (piped == null) return () => ({ setup: buildConnectEvents(device, target, port, { srcPort }), target, port, mode: "tcp", udp });
  const plan = readPlan({ text: piped });
  if (typeof plan === "string") return plan;
  return () => ({ setup: buildStreamEvents(device, target, port, { ...plan, srcPort }), target, port, mode: "stream", udp });
}

/** `jobs` and `kill %1`, for the listeners started with `&`. False when it is neither. */
export function runJobCommand(device: Device, command: string): boolean {
  const kill = command.match(/^kill(?:\s+(.*))?$/);
  if (command !== "jobs" && !kill) return false;
  const jobs = listenersOf(device.id);
  if (!kill) {
    if (jobs.length) terminalLine("", jobs.map(l => `[${l.job}]  Running    ${l.command} &`).join("\n"));
    return true;
  }
  const wanted = kill[1]?.match(/^%(\d+)$/)?.[1];
  const job = jobs.find(l => String(l.job) === wanted);
  if (!wanted) terminalLine("error", "usage: kill %<job number> (jobs lists them)");
  else if (!job) terminalLine("error", `kill: %${wanted}: no such job`);
  else { removeListener(state.terminal, job); terminalLine("muted", `[${job.job}]  Terminated    ${job.command}`); }
  return true;
}

/** Ctrl+C in a shell that `nc -l` has to itself. False when there is nothing to interrupt. */
export function interruptListener(): boolean {
  const listener = foregroundListener(state.terminal);
  if (!listener) return false;
  removeListener(state.terminal, listener);
  return true;
}

// ─── Typing at an nc ─────────────────────────────────────────────────────────

/** Whether what is typed in this shell goes to an `nc`. */
export const ncHasShell = (deviceId: string | null): boolean => talksIn(deviceId).length > 0;

/** A line typed at the `nc` in this shell. The console's `cli` types Ctrl+C and Ctrl+D as ^C and ^D. */
export function typeAtNc(device: Device, text: string): void {
  if (text === "^C") { terminalLine("", "^C"); killNc(device); return; }
  if (text === "^D") { endNcInput(device); return; }
  const talks = talksIn(device.id), size = octets(text).length + 1;
  if (talks.every(t => t.finished)) { terminalLine("error", "nc: its input has ended (Ctrl+D), so this is not sent. Ctrl+C ends nc."); return; }
  if (size > MAX_DATAGRAM && talks.some(t => t.protocol === "udp")) { terminalLine("error", `nc: ${size} bytes do not fit in one datagram (at most ${MAX_DATAGRAM})`); return; }
  terminalLine("typed", text);
  actInRun(device, () => sendLine(device, text));
}

export const endNcInput = (device: Device): void => actInRun(device, () => finishInput(device));
export const killNc = (device: Device): void => actInRun(device, () => hangUp(device));

/** What the input of a shell that an `nc` has says while it is empty; null when none has it. */
export function ncPlaceholder(deviceId: string | null): string | null {
  const talks = talksIn(deviceId);
  if (!talks.length) return null;
  if (talks.every(t => t.finished)) return "Nothing more to send (Ctrl+D). What arrives is still shown — Ctrl+C ends nc";
  if (state.simulation.status === "paused") return "Paused: what you type leaves now, and moves on with Step or Play";
  if (!talks.some(t => t.open)) return "Connecting — Ctrl+C gives up";
  const to = talks.length > 1 ? `all ${talks.length} clients` : `${talks[0].peer.ip} port ${talks[0].peer.port}`;
  return `${waitingForTyping() ? "Type a line" : "Sending — type on"}: it goes to ${to}. Ctrl+D: nothing more to send. Ctrl+C: end nc`;
}
