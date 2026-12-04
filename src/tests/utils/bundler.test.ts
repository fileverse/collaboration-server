import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../config", () => ({
  config: { bundlerRpcUrl: "https://bundler.test/rpc?apikey=k", shareIntents: { bundlerTimeoutMs: 1000 } },
}));

import { getUserOperationOutcome } from "../../utils/bundler";

const jsonResponse = (result: unknown) => ({
  ok: true,
  status: 200,
  json: async () => ({ jsonrpc: "2.0", id: 1, result }),
});

describe("getUserOperationOutcome", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const methodOf = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body).method;

  it("reports success with the transaction hash from an included receipt", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, receipt: { transactionHash: "0xtx" } }));
    expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "success", transactionHash: "0xtx" });
    expect(methodOf(fetchMock.mock.calls[0])).toBe("eth_getUserOperationReceipt");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports failure with the reason from a reverted receipt", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: false, reason: "AA23 reverted" }));
    expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "failed", reason: "AA23 reverted" });
  });

  it("falls back to the status call when there is no receipt: reverted fails, rejected is dropped, submitted and not_submitted stay pending", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(null))
      .mockResolvedValueOnce(jsonResponse({ status: "reverted" }));
    expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "failed", reason: "bundler status reverted" });
    expect(methodOf(fetchMock.mock.calls[1])).toBe("pimlico_getUserOperationStatus");

    fetchMock
      .mockResolvedValueOnce(jsonResponse(null))
      .mockResolvedValueOnce(jsonResponse({ status: "rejected" }));
    expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "dropped", reason: "bundler status rejected" });

    for (const status of ["submitted", "not_submitted", "queued"]) {
      fetchMock
        .mockResolvedValueOnce(jsonResponse(null))
        .mockResolvedValueOnce(jsonResponse({ status }));
      expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "pending" });
    }
  });

  it("treats a receipt without an explicit success flag as pending, not as a revert", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ receipt: { transactionHash: "0xtx" } }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "submitted" }));
    expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "pending" });
  });

  it("bounds every bundler read with a timeout signal", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, receipt: { transactionHash: "0xtx" } }));
    await getUserOperationOutcome("0xop");
    const init = fetchMock.mock.calls[0][1] as { signal?: AbortSignal };
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats a transport or RPC error as pending so the next pass retries", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) });
    expect(await getUserOperationOutcome("0xop")).toEqual({ outcome: "pending" });
  });
});
