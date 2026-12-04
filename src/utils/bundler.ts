import { config } from "../config";
import { logger } from "../services/logger";

// The receipt watcher's one external read (TEC-3404 P1). The device anchors
// through an ERC-4337 bundler and holds a USER-OPERATION hash, not a
// transaction hash, so settlement is asked of the bundler: the standard
// `eth_getUserOperationReceipt`, and when that is still empty, Pimlico's
// `pimlico_getUserOperationStatus` to tell a pending op from one the bundler
// dropped. Mirrors the app's own confirm path (utils/account-utils.ts).

export type UserOperationOutcome =
  | { outcome: "success"; transactionHash: string | null }
  | { outcome: "failed"; reason: string }
  /** the bundler will never include this send; the change itself can be sent again */
  | { outcome: "dropped"; reason: string }
  | { outcome: "pending" };

// The op was included and reverted, or the bundler reports it failed: the change failed.
const FAILED_STATUSES = new Set(["reverted", "failed"]);
// The bundler gave up on this send before inclusion: nothing landed, send again.
// `not_submitted` is NOT here: on Sepolia an op routinely sits unsubmitted for
// longer than the sweep's minimum age, and it may still go through.
const DROPPED_STATUSES = new Set(["rejected", "not_found"]);

interface JsonRpcResponse<T> {
  result?: T;
  error?: { code?: number; message?: string };
}

const rpc = async <T>(method: string, params: unknown[]): Promise<T | undefined> => {
  const url = config.bundlerRpcUrl;
  if (!url) throw new Error("BUNDLER_RPC_URL is not set");
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    // A hung bundler must not stall the whole sweep behind one read.
    signal: AbortSignal.timeout(config.shareIntents.bundlerTimeoutMs),
  });
  if (!response.ok) throw new Error(`bundler ${method} HTTP ${response.status}`);
  const body = (await response.json()) as JsonRpcResponse<T>;
  if (body.error) throw new Error(`bundler ${method}: ${body.error.message ?? body.error.code}`);
  return body.result;
};

export const isBundlerConfigured = (): boolean => Boolean(config.bundlerRpcUrl);

export const getUserOperationOutcome = async (userOpHash: string): Promise<UserOperationOutcome> => {
  try {
    const receipt = await rpc<{
      success?: boolean;
      reason?: string;
      receipt?: { transactionHash?: string };
    } | null>("eth_getUserOperationReceipt", [userOpHash]);
    // Only an explicit boolean decides; a receipt without `success` (another
    // bundler, a degraded response) is not evidence of a revert.
    if (receipt?.success === true) {
      return { outcome: "success", transactionHash: receipt.receipt?.transactionHash ?? null };
    }
    if (receipt?.success === false) {
      return { outcome: "failed", reason: receipt.reason || "user operation reverted" };
    }
    // No receipt yet: pending, unless the bundler says it will never include it.
    const status = await rpc<{ status?: string }>("pimlico_getUserOperationStatus", [userOpHash]);
    const s = status?.status;
    if (s && FAILED_STATUSES.has(s)) {
      return { outcome: "failed", reason: `bundler status ${s}` };
    }
    if (s && DROPPED_STATUSES.has(s)) {
      return { outcome: "dropped", reason: `bundler status ${s}` };
    }
    return { outcome: "pending" };
  } catch (error) {
    // A read failure is indistinguishable from a slow bundler; the sweep retries next pass.
    logger.error({ err: error }, "Error reading user operation outcome");
    return { outcome: "pending" };
  }
};
