/**
 * Who is typing to whom. A live run (mode "live") keeps connections open while
 * learners type into them; each `nc` that has one is a Talk, tied to the shell
 * it was started in. The list belongs to the run and ends with it.
 *
 * Nothing here sends anything: see handlers/nc.ts, and docs/src/netcat.md.
 */
import type { Talk, TerminalLine } from "./types";
import { appendSessionLine, sessionFor, state, sync } from "./state";
import { textOf } from "./transport/wire";

/** The talks still going on. Empty in a run that is not live. */
export const talksNow = (): Talk[] => state.simulation.talks?.filter(t => !t.over) ?? [];

/** The talks that take what is typed in a device's shell: one, or every client of an `nc -l -k`. */
export const talksIn = (deviceId: string | null): Talk[] => talksNow().filter(t => t.deviceId === deviceId && !t.listener?.background);

/** Whether anybody could still send something. A UDP listener that has only heard from clients now gone is no conversation. */
export const stillTalking = (): boolean => talksNow().some(t => t.protocol === "tcp" || !t.listener);

export function startTalk(talk: Pick<Talk, "deviceId" | "protocol" | "port" | "peer" | "listener"> & Partial<Talk>): Talk {
  const started: Talk = { connection: null, open: false, finished: false, over: false, ...talk };
  state.simulation.talks?.push(started);
  return started;
}

/** Say something in the shell the talk is in. */
export function tell(talk: Talk, kind: string, text: string): void {
  const session = sessionFor(talk.deviceId);
  if (!session) return;
  appendSessionLine(session, { kind, text });
  sync().syncTerminal();
}

/** Its `nc` has exited. Said once, however many ways it could have ended. */
export function endTalk(talk: Talk, kind = "", text = ""): void {
  if (talk.over) return;
  talk.over = true;
  if (text) tell(talk, kind, text); else sync().syncTerminal();
}

/** The run is over: nobody is typing to anybody. `text` tells those who still were. */
export function endTalks(text = ""): void {
  for (const talk of talksNow()) endTalk(talk, "muted", stillTalking() || talk.protocol === "tcp" ? text : "");
  state.simulation.talks = null;
}

/** What one program has shown so far of the line it is on. */
export interface Shown { line: TerminalLine; octets: string }

/** Show octets in a device's shell as text. What follows an unfinished line goes on the same line, unless something else has been said since. */
export function showInShell(deviceId: string, data: string, before: Shown | null = null): Shown | null {
  const session = sessionFor(deviceId);
  if (!session) return null;
  const goesOn = before && !before.octets.endsWith("\n") && session.lines[session.lines.length - 1] === before.line;
  const shown: Shown = goesOn ? { line: before.line, octets: before.octets + data } : { line: { kind: "", text: "" }, octets: data };
  shown.line.text = textOf(shown.octets).replace(/\n$/, "");
  if (!goesOn) appendSessionLine(session, shown.line);
  sync().syncTerminal();
  return shown;
}
