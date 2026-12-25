/**
 * RouteSim's own subset of HTTP/1.1 (RFC 9112), as octets: a GET, a response
 * with a Content-Length, and a reader that waits until a message is all there,
 * however TCP happened to cut it up. Pure: text in, octets out.
 */
import type { HttpInfo } from "../types";
import { octets, textOf } from "../transport/wire";

export function encodeRequest(path: string, host: string): string {
  return octets(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
}

export function encodeResponse(status: number, statusText: string, body: string): string {
  const content = octets(body);
  return octets(`HTTP/1.1 ${status} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${content.length}\r\n\r\n`) + content;
}

const header = (head: string, name: string): string | undefined => head.match(new RegExp(`^${name}:[ \\t]*(.*?)[ \\t]*$`, "im"))?.[1];

function startLine(head: string): HttpInfo | null {
  const line = head.split(/\r?\n/, 1)[0];
  const request = line.match(/^([A-Z]+) (\S+) HTTP\/1\.1$/);
  if (request) return { kind: "request", method: request[1], path: request[2], host: header(head, "Host") };
  const response = line.match(/^HTTP\/1\.1 (\d{3}) ?(.*)$/);
  return response ? { kind: "response", status: Number(response[1]), statusText: response[2] } : null;
}

export type HttpRead = { state: "partial" } | { state: "bad" } | { state: "message"; http: HttpInfo; length: number };

/** The message at the front of a stream, once every octet of it has arrived. */
export function readMessage(stream: string): HttpRead {
  // A bare LF ends a line too (RFC 9112 §2.2), so that a request typed into nc is one.
  const blank = /\r?\n\r?\n/.exec(stream), end = blank?.index ?? -1;
  if (!blank) return stream.length > 8192 ? { state: "bad" } : { state: "partial" };
  const head = textOf(stream.slice(0, end));
  const http = startLine(head);
  const size = Number(header(head, "Content-Length") ?? 0);
  if (!http || !Number.isInteger(size) || size < 0) return { state: "bad" };
  const start = end + blank[0].length, length = start + size;
  if (stream.length < length) return { state: "partial" };
  if (http.kind === "response") http.title = textOf(stream.slice(start, length));
  return { state: "message", http, length };
}

/** What one segment shows of HTTP, for the packet views: null unless a message starts in it. */
export function httpIn(data: string): HttpInfo | null {
  if (!data || !/^(?:[A-Z]+ \/|HTTP\/1\.1 )/.test(data)) return null;
  const end = data.indexOf("\r\n\r\n");
  const http = startLine(textOf(end < 0 ? data : data.slice(0, end)));
  if (http?.kind === "response" && end >= 0) http.title = textOf(data.slice(end + 4));
  return http;
}
