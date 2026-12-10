import { describe, it, expect, vi, beforeEach } from "vitest";

const { agenda, logger, configured } = vi.hoisted(() => ({
  agenda: { define: vi.fn(), every: vi.fn() },
  logger: { info: vi.fn(), error: vi.fn() },
  configured: { bundler: true, gate: true },
}));

vi.mock("../../cron/agenda", () => ({ agenda }));
vi.mock("../../services/logger", () => ({ logger }));
vi.mock("../../config", () => ({
  config: {
    shareIntents: {
      receiptInterval: "1 minute",
      receiptMinAgeMs: 60000,
      batchSize: 100,
      postAnchorMaxAttempts: 10,
    },
  },
}));
vi.mock("../../services/share-intent-store", () => ({ shareIntentStore: {} }));
vi.mock("../../services/share-intent-receipts", () => ({
  settleAnchoringIntents: vi.fn(),
  settleAnchoredIntents: vi.fn(),
}));
vi.mock("../../utils/bundler", () => ({
  isBundlerConfigured: () => configured.bundler,
  getUserOperationOutcome: vi.fn(),
}));
vi.mock("../../utils/gate", () => ({
  isGateConfigured: () => configured.gate,
  revokeAtGate: vi.fn(),
}));

import shareIntentReceiptsJob from "../../cron/jobs/shareIntentReceiptsJob";

describe("shareIntentReceiptsJob.setupJob", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configured.bundler = true;
    configured.gate = true;
  });

  it("registers the sweep when both env vars are set", async () => {
    expect(await shareIntentReceiptsJob.setupJob()).toBe(true);
    expect(agenda.define).toHaveBeenCalledWith("SHARE_INTENT_RECEIPTS", expect.any(Function));
    expect(agenda.every).toHaveBeenCalledWith("1 minute", "SHARE_INTENT_RECEIPTS");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("skips itself with an error in the log when BUNDLER_RPC_URL is unset, so the worker's other jobs keep running", async () => {
    configured.bundler = false;
    expect(await shareIntentReceiptsJob.setupJob()).toBe(false);
    expect(agenda.define).not.toHaveBeenCalled();
    expect(agenda.every).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("BUNDLER_RPC_URL"));
  });

  it("names every missing variable when GATE_URL is unset too", async () => {
    configured.bundler = false;
    configured.gate = false;
    expect(await shareIntentReceiptsJob.setupJob()).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("BUNDLER_RPC_URL and GATE_URL")
    );
  });
});
