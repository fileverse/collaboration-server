import { describe, it, expect, vi } from "vitest";
import { registerEventHandlers } from "../../services/socket-handlers";
import { ErrorCode } from "../../types";
import type { AppServer, AppSocket } from "../../types";

type Middleware = (packet: unknown[], next: (err?: Error) => void) => void;

// Connects a fake socket joined to doc-a and runs an event through its middlewares, as Socket.IO does before dispatch.
function joinedSocket(documentId = "doc-a") {
  let onConnection: ((socket: AppSocket) => void) | undefined;
  const io = {
    on: vi.fn((event: string, handler: (socket: AppSocket) => void) => {
      if (event === "connection") onConnection = handler;
    }),
  } as unknown as AppServer;
  registerEventHandlers(io);
  const middlewares: Middleware[] = [];
  const socket = {
    id: "socket-1",
    data: { authenticated: true, documentId, sessionDid: "session-b" },
    emit: vi.fn(),
    on: vi.fn(),
    use: vi.fn((fn: Middleware) => middlewares.push(fn)),
  };
  onConnection!(socket as unknown as AppSocket);
  const send = (packet: unknown[]): boolean => {
    let reached = false;
    const run = (i: number) => {
      if (i === middlewares.length) {
        reached = true;
        return;
      }
      middlewares[i](packet, () => run(i + 1));
    };
    run(0);
    return reached;
  };
  return { socket, send };
}

const refusal = expect.objectContaining({ status: false, statusCode: 401, errorCode: ErrorCode.NOT_AUTHENTICATED });

describe("a socket acts only on the document it joined", () => {
  it.each([
    "/documents/update",
    "/documents/update/history",
    "/documents/commit/history",
    "/documents/snapshot",
    "/documents/mirror-snapshot",
    "/documents/meta",
    "/documents/peers/list",
    "/session/epoch_loaded",
  ])("refuses %s naming another document, before any handler", (event) => {
    const { send } = joinedSocket();
    const ack = vi.fn();
    expect(send([event, { documentId: "doc-b", data: "AAAA" }, ack])).toBe(false);
    expect(ack).toHaveBeenCalledWith(refusal);
  });

  it("drops awareness naming another document", () => {
    const { send } = joinedSocket();
    expect(send(["/documents/awareness", { documentId: "doc-b", data: {} }])).toBe(false);
  });

  it("lets events on the joined document, or naming none, through", () => {
    const { send } = joinedSocket();
    const ack = vi.fn();
    expect(send(["/documents/update", { documentId: "doc-a", data: "AAAA" }, ack])).toBe(true);
    expect(send(["/documents/peers/list", {}, ack])).toBe(true);
    expect(send(["/documents/awareness", { documentId: "doc-a", data: {} }])).toBe(true);
    expect(ack).not.toHaveBeenCalled();
  });

  it("never blocks /auth or terminate, which check their own document", () => {
    const { send } = joinedSocket();
    expect(send(["/auth", { documentId: "doc-b" }, vi.fn()])).toBe(true);
    expect(send(["/documents/terminate", { documentId: "doc-b" }, vi.fn()])).toBe(true);
  });

  it("leaves a socket that has not joined to the handlers' own auth check", () => {
    const { send } = joinedSocket("");
    expect(send(["/documents/update", { documentId: "doc-b" }, vi.fn()])).toBe(true);
  });

  it("does not count a refused event as activity", () => {
    const { socket, send } = joinedSocket();
    send(["/documents/update", { documentId: "doc-b" }, vi.fn()]);
    expect((socket.data as { lastOpAt?: number }).lastOpAt).toBeUndefined();
  });
});

describe("ids reach no handler unless they are strings", () => {
  const invalid = expect.objectContaining({ status: false, statusCode: 400, errorCode: ErrorCode.INVALID_ID });

  it.each([
    ["/auth before joining", "", "/auth", { documentId: { $in: ["doc-a", "doc-b"] }, sessionDid: "s", collaborationToken: "t" }],
    ["/auth after joining", "doc-a", "/auth", { documentId: "doc-a", sessionDid: { $ne: null }, collaborationToken: "t" }],
    ["/documents/terminate", "doc-a", "/documents/terminate", { documentId: { $ne: null }, sessionDid: "s" }],
    ["/documents/update", "doc-a", "/documents/update", { documentId: ["doc-a"], data: "AAAA" }],
  ])("refuses %s with a non-string id", (_label, joined, event, args) => {
    const { send } = joinedSocket(joined);
    const ack = vi.fn();
    expect(send([event, args, ack])).toBe(false);
    expect(ack).toHaveBeenCalledWith(invalid);
  });

  it("lets string ids through", () => {
    const { send } = joinedSocket("");
    expect(send(["/auth", { documentId: "doc-a", sessionDid: "s", collaborationToken: "t" }, vi.fn()])).toBe(true);
  });
});
