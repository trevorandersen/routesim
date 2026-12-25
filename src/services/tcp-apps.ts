/**
 * The programs at the two ends of a TCP connection. Each sees a stream of
 * octets and nothing else: no segments, addresses or retransmissions. What it
 * writes may be taken only in part, and a message may arrive in any number of
 * pieces, so each keeps what it has not finished with.
 * See docs/src/tcp.md.
 */
import type { HttpInfo } from "../types";
import type { Ending, TcpEvent } from "../transport/tcp";
import { textOf } from "../transport/wire";
import { encodeRequest, encodeResponse, readMessage } from "./http";

/** The connection, as the program that holds it sees it. */
export interface Stream {
  write(data: string): number;      // how many octets were taken
  read(): string;
  atEnd(): boolean;                 // the peer has finished, and everything has been read
  finish(): void;                   // nothing more to write
  abort(): void;                    // give the connection up at once
  ending(): Ending | null;          // why it is over, once it is
  say(kind: "sim-tcp" | "sim-drop", text: string): void;
}

export interface TcpApp {
  readonly name: string;
  /** The octets this program has read, in all. */
  received: string;
  react(event: TcpEvent, stream: Stream): void;
  /** Write what it has ready to send. */
  push(stream: Stream): void;
}

export const ECHO_PORT = 7;         // RFC 862: a server that sends back what it is sent
export const HTTP_PORT = 80;

abstract class Program implements TcpApp {
  abstract readonly name: string;
  received = "";
  private outbox = "";
  private closing = false;

  react(event: TcpEvent, stream: Stream): void {
    if (event === "connected" || event === "accepted") this.opened(stream);
    if (event === "readable") { const data = stream.read(); this.received += data; this.arrived(data, stream); }
    if (event === "eof" && stream.atEnd()) this.peerFinished(stream);
    this.push(stream);
  }

  protected opened(_stream: Stream): void {}
  protected arrived(_data: string, _stream: Stream): void {}
  /** A program with nothing more to say closes when the other side does. */
  protected peerFinished(_stream: Stream): void { this.close(); }

  protected send(data: string): void { this.outbox += data; }
  protected close(): void { this.closing = true; }

  // …and close once there is nothing left.
  push(stream: Stream): void {
    if (this.outbox) this.outbox = this.outbox.slice(stream.write(this.outbox));
    if (this.closing && !this.outbox) stream.finish();
  }
}

/** Takes whatever comes and says nothing: a port that is open with no service behind it. */
export class Sink extends Program {
  readonly name = NO_SERVICE;
  constructor(private port: number) { super(); }
  protected arrived(_data: string, stream: Stream): void {
    const got = readMessage(this.received);
    if (got.state === "message" && got.http.kind === "request") stream.say("sim-drop", `HTTP ${got.http.method} ${got.http.path} on port ${this.port} — no web service (no response)`);
  }
}

export class Echo extends Program {
  readonly name = "echo";
  protected arrived(data: string): void { this.send(data); }
}

export class WebServer extends Program {
  readonly name = "web server";
  private inbox = "";
  constructor(private title: string) { super(); }
  protected arrived(data: string, stream: Stream): void {
    this.inbox += data;
    for (;;) {
      const got = readMessage(this.inbox);
      if (got.state === "partial") { if (this.inbox) stream.say("sim-tcp", "Has part of an HTTP request, and waits for the rest"); return; }
      const ok = got.state === "message" && got.http.kind === "request" && got.http.method === "GET";
      if (got.state === "message") {
        this.inbox = this.inbox.slice(got.length);
        stream.say("sim-tcp", `HTTP ${got.http.method} ${got.http.path} → ${ok ? "200 OK" : "400 Bad Request"}`);
      } else stream.say("sim-drop", "What arrived is not an HTTP request → 400 Bad Request");
      this.send(ok ? encodeResponse(200, "OK", this.title) : encodeResponse(400, "Bad Request", ""));
      if (!ok) { this.inbox = ""; this.close(); }
      if (!this.inbox) return;
    }
  }
}

/** `nc -z`: opens the connection, and that is all it wanted to know. */
export class Probe extends Program { readonly name = "nc"; }

export class WebClient extends Program {
  readonly name = "curl";
  response: HttpInfo | null = null;
  constructor(private path: string, private host: string) { super(); }
  protected opened(stream: Stream): void {
    stream.say("sim-tcp", `HTTP GET ${this.path} (Host: ${this.host})`);
    this.send(encodeRequest(this.path, this.host));
  }
  protected arrived(_data: string, stream: Stream): void {
    if (this.response) return;
    const got = readMessage(this.received);
    if (got.state === "partial") stream.say("sim-tcp", "Has part of the HTTP response, and waits for the rest");
    if (got.state === "message" && got.http.kind === "response") this.response = got.http;
  }
}

/** `echo text | nc`: sends the text, says it has finished, and reads what comes back. */
export class Sender extends Program {
  readonly name = "nc";
  constructor(readonly data: string) { super(); }
  protected opened(): void { this.send(this.data); this.close(); }
}

/** The shell an `nc` runs in, as the program sees it. */
export interface NcShell {
  opened?(): void;
  show(data: string): void;
  peerFinished?(): void;                     // and this end may go on
  exited?(ending: Ending | null): void;      // null: it had finished; otherwise what became of the connection
}

/**
 * `nc`: shows what arrives in its shell, and sends what is typed there. As in
 * OpenBSD's, an `nc -l` exits when its client has finished, and one that
 * connected goes on until its own input has ended too.
 */
export class Netcat extends Program {
  readonly name = "nc";
  private ended = false;                     // its own input has (Ctrl+D)
  private heard = false;                     // the peer has finished
  private gone = false;                      // killed, or exited
  constructor(private shell: NcShell, private listening: boolean) { super(); }

  type(data: string): void { this.send(data); }
  finish(): void { this.ended = true; this.close(); if (this.heard) this.exit(null); }
  kill(): void { this.gone = true; this.close(); }

  react(event: TcpEvent, stream: Stream): void {
    super.react(event, stream);
    if (event === "ended") this.exit(stream.ending());
  }
  protected opened(): void { this.shell.opened?.(); }
  protected arrived(data: string, stream: Stream): void {
    if (this.gone) { stream.say("sim-drop", "The nc that had this connection is gone — sending RST"); stream.abort(); return; }
    stream.say("sim-tcp", `nc shows ${quoted(data)}`);
    this.shell.show(data);
  }
  protected peerFinished(): void {
    this.heard = true;
    if (this.listening || this.ended) { this.close(); this.exit(null); }
    else this.shell.peerFinished?.();
  }
  exit(ending: Ending | null): void {
    if (this.gone) return;
    this.gone = true;
    this.shell.exited?.(ending);
  }
}

/** The name of a program that takes a connection and does nothing with it. */
export const NO_SERVICE = "no service";

/** The program behind a listening port. */
export function serviceOn(port: number, config: { httpEnabled?: boolean; httpTitle?: string }, device: string): TcpApp {
  if (port === HTTP_PORT && config.httpEnabled) return new WebServer(config.httpTitle || `${device} — RouteSim web server`);
  if (port === ECHO_PORT) return new Echo();
  return new Sink(port);
}

/** Octets as a short, printable quotation. */
export function quoted(data: string, limit = 40): string {
  const text = textOf(data.slice(0, limit * 4)).replace(/[\u0000-\u001f\u007f]/g, "·");
  return `"${text.length > limit || data.length > limit * 4 ? `${text.slice(0, limit)}…` : text}"`;
}
