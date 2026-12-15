import { config } from "../config";
import { logger } from "../services/logger";
import type {
  ShareIntentPostAnchorCall,
  ShareIntentRevokeCall,
  ShareIntentUnenrollCall,
} from "../database/models";

// The reconcile worker's one write to the gate (TEC-3404 P2): the revoke a
// cut owes once its anchor is on chain, made with the op-scoped token pair
// the owner's device staged on the intent. The gate accepts that pair for
// exactly this call. The outcome tells the sweep whether to settle the row,
// try again next pass, or give up.

export type GateCallOutcome =
  | { outcome: "ok" }
  /** the gate's epoch is already past the call's target */
  | { outcome: "stale-epoch" }
  /** the member was re-invited since this pair was minted: nothing to cut, the call is done */
  | { outcome: "reinstated-since" }
  /** the gate refused the call for good: bad or expired tokens, unknown doc, bad body */
  | { outcome: "rejected"; reason: string }
  /** the gate could not be reached or answered with a server error; try again */
  | { outcome: "unavailable"; reason: string };

export const isGateConfigured = (): boolean => Boolean(config.gate.url);

const gateMessage = async (response: Response): Promise<string | undefined> => {
  const text = await response.text().catch(() => "");
  try {
    const parsed = text ? JSON.parse(text) : undefined;
    return parsed && typeof parsed.message === "string" ? parsed.message : undefined;
  } catch {
    return undefined;
  }
};

/** One staged call, whichever route it names. */
export const callGateForIntent = (call: ShareIntentPostAnchorCall): Promise<GateCallOutcome> =>
  call.kind === "unenroll" ? unenrollAtGate(call) : revokeAtGate(call);

/**
 * The unenroll a pending grant owes when its anchor fails: drops the member the
 * grant let in, with no epoch move. An unregistered doc has nobody to drop, so
 * its 404 is done, not a rejection.
 */
export const unenrollAtGate = async (call: ShareIntentUnenrollCall): Promise<GateCallOutcome> => {
  const base = config.gate.url;
  if (!base) throw new Error("GATE_URL is not set");
  let response: Response;
  try {
    response = await fetch(`${base.replace(/\/$/, "")}/gate/unenroll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        docId: call.docId,
        idHash: call.idHash,
        reinstateSeq: call.reinstateSeq,
        ownerUcan: call.ownerUcan,
        ...(call.identityUcan ? { identityUcan: call.identityUcan } : {}),
      }),
      signal: AbortSignal.timeout(config.shareIntents.gateTimeoutMs),
    });
  } catch (error) {
    logger.error({ err: error }, "Error calling the gate");
    return {
      outcome: "unavailable",
      reason: `gate unreachable: ${(error as Error)?.message ?? error}`,
    };
  }
  if (response.ok) return { outcome: "ok" };
  const message = await gateMessage(response);
  if (response.status === 404 && message === "DOC_NOT_REGISTERED") return { outcome: "ok" };
  // The owner re-admitted the member after this pair was staged: the gate
  // refuses the pair, and the member is where the owner wants them.
  if (response.status === 409 && message === "REINSTATED_SINCE")
    return { outcome: "reinstated-since" };
  const reason = `gate /unenroll HTTP ${response.status}${message ? ` ${message}` : ""}`;
  if (response.status >= 500 || response.status === 429) return { outcome: "unavailable", reason };
  return { outcome: "rejected", reason };
};

export const revokeAtGate = async (call: ShareIntentRevokeCall): Promise<GateCallOutcome> => {
  const base = config.gate.url;
  if (!base) throw new Error("GATE_URL is not set");
  let response: Response;
  try {
    response = await fetch(`${base.replace(/\/$/, "")}/gate/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        docId: call.docId,
        idHash: call.idHash,
        epoch: call.epoch,
        addToDenylist: call.addToDenylist,
        ownerUcan: call.ownerUcan,
        ...(call.identityUcan ? { identityUcan: call.identityUcan } : {}),
      }),
      signal: AbortSignal.timeout(config.shareIntents.gateTimeoutMs),
    });
  } catch (error) {
    logger.error({ err: error }, "Error calling the gate");
    return {
      outcome: "unavailable",
      reason: `gate unreachable: ${(error as Error)?.message ?? error}`,
    };
  }
  if (response.ok) return { outcome: "ok" };
  const message = await gateMessage(response);
  if (response.status === 409 && message === "STALE_EPOCH") return { outcome: "stale-epoch" };
  if (response.status === 409 && message === "REINSTATED_SINCE")
    return { outcome: "reinstated-since" };
  const reason = `gate /revoke HTTP ${response.status}${message ? ` ${message}` : ""}`;
  if (response.status >= 500 || response.status === 429) return { outcome: "unavailable", reason };
  return { outcome: "rejected", reason };
};
