import type { Request, Response } from "express";
import type { Hex } from "viem";
import type { AppServer, ShareIntentRecord } from "../types/index";
import type { AuthService } from "./auth";
import type { SessionManager } from "./session-manager";
import { ShareIntentConflictError, type ShareIntentStore } from "./share-intent-store";
import { SHARE_INTENT_KINDS, SHARE_INTENT_STATES } from "../database/models";
import { getRoomName } from "./socket-handlers";
import { logger } from "./logger";

// Share intents (TEC-3404 P1): the owner's device POSTs one per sharing click,
// the executor tab PATCHes state as it anchors, every session of the document
// is pushed each change. Authorised like every owner op: the caller's session
// must exist and its identity token must prove the bound owner identity.

export interface ShareIntentRouteDeps {
  authService: Pick<AuthService, "verifyOwnerOp">;
  sessionManager: Pick<SessionManager, "getSession" | "getNonTerminatedSessionsForDocument">;
  shareIntentStore: Pick<ShareIntentStore, "createIntent" | "patchIntent" | "listIntents">;
}

type PushDeps = Pick<SessionManager, "getNonTerminatedSessionsForDocument">;

/** Emit the changed intent to every non-terminated session room of the document. */
export async function pushIntentUpdate(
  io: AppServer,
  sessionManager: PushDeps,
  documentId: string,
  intent: ShareIntentRecord
): Promise<void> {
  const sessions = await sessionManager.getNonTerminatedSessionsForDocument(documentId);
  if (sessions.length === 0) return;
  io.to(sessions.map((s) => getRoomName(documentId, s.sessionDid))).emit("/document/intent_update", {
    roomId: documentId,
    intent,
  });
}

// Session lookup + owner proof, shared by the three routes. Writes the 404/403
// itself and returns false so the handler can return at once.
async function authorizeOwner(
  deps: Pick<ShareIntentRouteDeps, "authService" | "sessionManager">,
  op: string,
  documentId: string,
  body: Record<string, unknown>,
  res: Response
): Promise<boolean> {
  const { sessionDid, identityToken, ownerToken, ownerAddress, portalAddress } = body;
  if (typeof sessionDid !== "string" || !sessionDid) {
    res.status(400).json({ error: "sessionDid is required" });
    return false;
  }
  const session = await deps.sessionManager.getSession(documentId, sessionDid);
  if (!session) {
    logger.warn(`[share-intent:${op}] session not found doc=${documentId} did=${sessionDid}`);
    res.status(404).json({ error: "Session not found" });
    return false;
  }
  const authorized = await deps.authService.verifyOwnerOp({
    ddocId: documentId,
    boundOwnerIdentityDid: (session as { ownerIdentityDid?: string | null }).ownerIdentityDid ?? null,
    boundOwnerDid: session.ownerDid ?? null,
    identityToken: typeof identityToken === "string" ? identityToken : undefined,
    ownerToken: typeof ownerToken === "string" ? ownerToken : undefined,
    ownerAddress: ownerAddress as Hex | undefined,
    portalAddress: portalAddress as Hex | undefined,
  });
  if (!authorized) {
    res.status(403).json({ error: "Not the document owner" });
    return false;
  }
  return true;
}

const isKind = (v: unknown): v is ShareIntentRecord["kind"] =>
  typeof v === "string" && (SHARE_INTENT_KINDS as readonly string[]).includes(v);
const isState = (v: unknown): v is ShareIntentRecord["state"] =>
  typeof v === "string" && (SHARE_INTENT_STATES as readonly string[]).includes(v);

/** POST /documents/:documentId/intents — body { sessionDid, identityToken, intent } */
export function createShareIntentCreateHandler(deps: ShareIntentRouteDeps, io: AppServer) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const documentId = req.params.documentId;
      const body = (req.body || {}) as Record<string, unknown>;
      const intent = (body.intent || {}) as Record<string, unknown>;
      if (typeof intent.id !== "string" || !intent.id) {
        res.status(400).json({ error: "intent.id is required" });
        return;
      }
      if (!isKind(intent.kind)) {
        res.status(400).json({ error: "intent.kind is invalid" });
        return;
      }
      if (typeof intent.delta !== "string" || !intent.delta) {
        res.status(400).json({ error: "intent.delta is required" });
        return;
      }
      const state = intent.state ?? "queued";
      if (state !== "queued" && state !== "admitted") {
        res.status(400).json({ error: "intent.state must be queued or admitted" });
        return;
      }
      const baseGateHash =
        typeof intent.baseGateHash === "string" ? intent.baseGateHash : null;

      if (!(await authorizeOwner(deps, "create", documentId, body, res))) return;

      const { created, intent: stored } = await deps.shareIntentStore.createIntent({
        id: intent.id,
        documentId,
        kind: intent.kind,
        delta: intent.delta,
        baseGateHash,
        state,
      });
      if (created) await pushIntentUpdate(io, deps.sessionManager, documentId, stored);
      res.status(200).json({ ok: true, created, intent: stored });
    } catch (error) {
      if (error instanceof ShareIntentConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      logger.error({ err: error }, "[share-intent:create] failed");
      res.status(500).json({ error: "share intent create failed" });
    }
  };
}

/** PATCH /documents/:documentId/intents/:intentId — body { sessionDid, identityToken, state, userOpHash?, error? } */
export function createShareIntentPatchHandler(deps: ShareIntentRouteDeps, io: AppServer) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const { documentId, intentId } = req.params;
      const body = (req.body || {}) as Record<string, unknown>;
      if (!isState(body.state)) {
        res.status(400).json({ error: "state is invalid" });
        return;
      }
      if (body.userOpHash !== undefined && body.userOpHash !== null && typeof body.userOpHash !== "string") {
        res.status(400).json({ error: "userOpHash must be a string" });
        return;
      }
      // The receipt sweep can only follow an anchor it has the hash for.
      if (body.state === "anchoring" && typeof body.userOpHash !== "string") {
        res.status(400).json({ error: "anchoring requires userOpHash" });
        return;
      }
      if (body.error !== undefined && body.error !== null && typeof body.error !== "string") {
        res.status(400).json({ error: "error must be a string" });
        return;
      }

      if (!(await authorizeOwner(deps, "patch", documentId, body, res))) return;

      const updated = await deps.shareIntentStore.patchIntent(documentId, intentId, {
        state: body.state,
        ...(body.userOpHash !== undefined ? { userOpHash: body.userOpHash as string | null } : {}),
        ...(body.error !== undefined ? { error: body.error as string | null } : {}),
      });
      if (!updated) {
        res.status(404).json({ error: "Intent not found" });
        return;
      }
      await pushIntentUpdate(io, deps.sessionManager, documentId, updated);
      res.status(200).json({ ok: true, intent: updated });
    } catch (error) {
      if (error instanceof ShareIntentConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      logger.error({ err: error }, "[share-intent:patch] failed");
      res.status(500).json({ error: "share intent patch failed" });
    }
  };
}

/**
 * POST /documents/:documentId/intents/list — body { sessionDid, identityToken, since? }
 * An owner-authorised read (the repo's authorised reads carry their proof in a
 * POST body, as the rotation record does). `since` = the last seq the caller
 * holds; omit for the whole stream.
 */
export function createShareIntentListHandler(deps: ShareIntentRouteDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const documentId = req.params.documentId;
      const body = (req.body || {}) as Record<string, unknown>;
      const since = body.since === undefined ? 0 : Number(body.since);
      if (!Number.isFinite(since) || since < 0) {
        res.status(400).json({ error: "since must be a non-negative number" });
        return;
      }
      if (!(await authorizeOwner(deps, "list", documentId, body, res))) return;
      const intents = await deps.shareIntentStore.listIntents(documentId, since);
      res.status(200).json({ ok: true, intents });
    } catch (error) {
      logger.error({ err: error }, "[share-intent:list] failed");
      res.status(500).json({ error: "share intent list failed" });
    }
  };
}
