/** The programs at the ends of a connection: a stream of octets in, a stream out. */
import { describe, it, expect } from "bun:test";
import { encodeRequest, encodeResponse, httpIn, readMessage } from "../src/services/http";
import { Echo, Sink, WebClient, WebServer, serviceOn } from "../src/services/tcp-apps";
import type { Stream, TcpApp } from "../src/services/tcp-apps";

// A stream the test feeds by hand; `room` limits what each write takes.
function talk(app: TcpApp, room = Infinity) {
  let inbox = "", ended = false;
  const t = { sent: "", closed: false, said: [] as string[], room };
  const stream: Stream = {
    write: data => { const taken = data.slice(0, t.room); t.sent += taken; return taken.length; },
    read: () => { const all = inbox; inbox = ""; return all; },
    atEnd: () => ended && !inbox, finish: () => { t.closed = true; }, abort: () => { t.closed = true; }, ending: () => null, say: (_kind, text) => { t.said.push(text); },
  };
  app.react("accepted", stream);
  return Object.assign(t, {
    hear: (data: string) => { inbox += data; app.react("readable", stream); },
    end: () => { ended = true; app.react("eof", stream); },
    writable: () => app.react("writable", stream),
  });
}

describe("HTTP over a stream", () => {
  it("a message is complete when every octet has come, wherever it was cut", () => {
    const whole = encodeResponse(200, "OK", "Grüße");
    expect(whole).toContain("Content-Length: 7\r\n");         // octets, not characters
    for (let cut = 0; cut < whole.length; cut++) expect(readMessage(whole.slice(0, cut)).state).toBe("partial");
    expect(readMessage(whole + "next")).toEqual({ state: "message", length: whole.length, http: { kind: "response", status: 200, statusText: "OK", title: "Grüße" } });
    expect(readMessage("HELLO\r\n\r\n").state).toBe("bad");
  });

  it("a request in many pieces gets one response, and two in one piece get two", () => {
    const request = encodeRequest("/a", "web");
    const t = talk(new WebServer("Home"));
    for (const octet of request) t.hear(octet);
    expect(t.sent).toBe(encodeResponse(200, "OK", "Home"));
    t.hear(request + request);
    expect(t.sent).toBe(encodeResponse(200, "OK", "Home").repeat(3));
    expect(t.closed).toBe(false);
  });

  it("what is not a request is a 400, and the server closes", () => {
    const t = talk(new WebServer("Home"));
    t.hear("HELLO\r\n\r\n");
    expect([t.sent.split("\r\n")[0], t.closed]).toEqual(["HTTP/1.1 400 Bad Request", true]);
  });

  it("the client has its response only when it has all of it", () => {
    const app = new WebClient("/", "web"), t = talk(app);
    expect(t.sent).toBe(encodeRequest("/", "web"));
    const whole = encodeResponse(200, "OK", "Home");
    t.hear(whole.slice(0, -1));
    expect(app.response).toBeNull();
    t.hear(whole.slice(-1));
    expect(app.response).toMatchObject({ status: 200, title: "Home" });
  });

  it("the packet views read one segment, and call it HTTP only when a message starts in it", () => {
    expect(httpIn(encodeRequest("/x", "web"))).toEqual({ kind: "request", method: "GET", path: "/x", host: "web" });
    expect(httpIn("GET /long-path-cut-sh")).toBeNull();
    expect(httpIn("")).toBeNull();
    expect(httpIn("ello")).toBeNull();
  });
});

describe("the other services", () => {
  it("echo keeps what the stream would not take, and sends it when there is room", () => {
    const t = talk(new Echo(), 3);
    t.hear("abcdefgh");
    expect(t.sent).toBe("abc");
    t.end();
    expect([t.sent, t.closed]).toEqual(["abcdef", false]);    // the peer has finished; there is more to say
    t.writable();
    expect([t.sent, t.closed]).toEqual(["abcdefgh", true]);
  });

  it("a port with no service reads, answers nothing, and says so when it was asked for a page", () => {
    const t = talk(new Sink(8080));
    t.hear(encodeRequest("/", "web"));
    expect([t.sent, t.said]).toEqual(["", ["HTTP GET / on port 8080 — no web service (no response)"]]);
  });

  it("which one answers follows from the port and the web switch", () => {
    const name = (port: number, httpEnabled: boolean) => serviceOn(port, { httpEnabled }, "B").name;
    expect([name(80, true), name(80, false), name(8080, true), name(7, false)]).toEqual(["web server", "no service", "no service", "echo"]);
  });
});
