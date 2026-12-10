import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../config", () => ({
  config: { gate: { url: "https://gate.test/" }, shareIntents: { gateTimeoutMs: 1000 } },
}));

import { revokeAtGate } from "../../utils/gate";

const call = {
  kind: "revoke" as const,
  docId: "doc-1",
  idHash: "h1",
  epoch: 3,
  addToDenylist: true,
  ownerUcan: "owner-ucan",
  identityUcan: "identity-ucan",
};

const reply = (status: number, body?: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
});

describe("revokeAtGate", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs the call with its staged tokens to the gate's revoke route", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { evictedHandles: [] }));
    expect(await revokeAtGate(call)).toEqual({ outcome: "ok" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://gate.test/gate/revoke");
    expect(JSON.parse(init.body)).toEqual({
      docId: "doc-1", idHash: "h1", epoch: 3, addToDenylist: true, ownerUcan: "owner-ucan", identityUcan: "identity-ucan",
    });
  });

  it("tells a stale epoch from a rejection and from an outage", async () => {
    fetchMock.mockResolvedValueOnce(reply(409, { message: "STALE_EPOCH" }));
    expect(await revokeAtGate(call)).toEqual({ outcome: "stale-epoch" });
    fetchMock.mockResolvedValueOnce(reply(403, { message: "NOT_DOC_OWNER" }));
    expect(await revokeAtGate(call)).toEqual({ outcome: "rejected", reason: "gate /revoke HTTP 403 NOT_DOC_OWNER" });
    fetchMock.mockResolvedValueOnce(reply(503));
    expect(await revokeAtGate(call)).toEqual({ outcome: "unavailable", reason: "gate /revoke HTTP 503" });
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    expect(await revokeAtGate(call)).toEqual({ outcome: "unavailable", reason: "gate unreachable: ECONNREFUSED" });
  });
});
