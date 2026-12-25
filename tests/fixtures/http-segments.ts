/** An HTTP message in one TCP segment, for tests of the views and the sensor. */
import { createTcpSegment } from "../../src/frame";
import { encodeRequest, encodeResponse } from "../../src/services/http";

export const createHttpRequest = (srcMac: string, dstMac: string, srcIp: string, dstIp: string, srcPort: number, dstPort: number, path: string, host: string) =>
  createTcpSegment(srcMac, dstMac, srcIp, dstIp, srcPort, dstPort, "ack", 64, null, { data: encodeRequest(path, host) });

export const createHttpResponse = (srcMac: string, dstMac: string, srcIp: string, dstIp: string, srcPort: number, dstPort: number, status: number, statusText: string, title: string) =>
  createTcpSegment(srcMac, dstMac, srcIp, dstIp, srcPort, dstPort, "ack", 64, null, { data: encodeResponse(status, statusText, title) });
