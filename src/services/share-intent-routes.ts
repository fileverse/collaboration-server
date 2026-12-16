import type { Request, Response } from "express";
import type { Hex } from "viem";
import type { ShareIntentRecord } from "../types/index";
import type { AuthService } from "./auth";
import type { SessionManager } from "./session-manager";
import { ShareIntentConflictError, type ShareIntentStore } from "./share-intent-store";
import type { MongoDBStore } from "./mongodb-store";
import {
  SHARE_INTENT_KINDS,
  SHARE_INTENT_STATES,
  type ShareIntentGrant,
  type ShareIntentPostAnchor,
} from "../database/models";
import { logger } from "./logger";

// Share intents (TEC-3404 P1): the owner's device POSTs one per sharing click,
// the executor tab PATCHes state as it anchors, and every tab reads the list
// when its share panel opens (no push: the server stores, the device pulls).
// Authorised like every owner op: the caller's session must exist and its
// identity token must prove the bound owner identity.

export interface ShareIntentRouteDeps {
  authService: Pick<AuthService, "verifyOwnerOp">;
  sessionManager: Pick<SessionManager, "getSession">;
  shareIntentStore: Pick<ShareIntentStore, "createIntent" | "patchIntent" | "listIntents">;
}

/**
 * GET /documents/:documentId/grants — the document's live pending grants, for a
 * recipient without a session. An open read, as the mirror is: a grant is a
 * link-key-encrypted blob, useless without the link, served inline and never
 * by address (a CID would map an opaque link id to its on-chain file). Anyone
 * with the doc id learns that a share is pending and the next blob a few
 * seconds before the anchor serves it; nobody learns who.
 */
export function createShareIntentGrantsHandler(deps: {
  shareIntentStore: Pick<ShareIntentStore, "listGrants">;
  mongodbStore: Pick<MongoDBStore, "isTombstoned">;
}) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const documentId = req.params.documentId;
      if (await deps.mongodbStore.isTombstoned(documentId)) {
        res.status(404).json({ error: "Not found" });
        return;
      }
      const grants = await deps.shareIntentStore.listGrants(documentId);
      res.status(200).json({ ok: true, grants });
    } catch (error) {
      logger.error({ err: error }, "[share-intent:grants] failed");
      res.status(500).json({ error: "share intent grants failed" });
    }
  };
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
    boundOwnerIdentityDid:
      (session as { ownerIdentityDid?: string | null }).ownerIdentityDid ?? null,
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

const MAX_POST_ANCHOR_CALLS = 4;
// A grant names at most this many members, and the drop a row owes carries
// one unenroll per member it let in, so both share this bound. The post-anchor
// cap (4) is for a cut's staged revokes and must not bound an add row.
const MAX_GRANTED_ROLES = 64;

// Shape check only: the server never reads a token or calls the gate on a
// PATCH. The worker runs these calls on the receipt (P2).
const isPostAnchor = (v: unknown, maxCalls = MAX_POST_ANCHOR_CALLS): v is ShareIntentPostAnchor => {
  if (!v || typeof v !== "object") return false;
  const calls = (v as { calls?: unknown }).calls;
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > maxCalls) return false;
  return calls.every((c) => {
    if (!c || typeof c !== "object") return false;
    const call = c as Record<string, unknown>;
    const tokens =
      typeof call.docId === "string" &&
      call.docId.length > 0 &&
      typeof call.idHash === "string" &&
      call.idHash.length > 0 &&
      typeof call.ownerUcan === "string" &&
      call.ownerUcan.length > 0 &&
      // the identity proof is optional at the gate (legacy docs have no binding)
      (call.identityUcan === undefined ||
        (typeof call.identityUcan === "string" && call.identityUcan.length > 0));
    if (!tokens) return false;
    if (call.kind === "unenroll")
      return Number.isInteger(call.reinstateSeq) && (call.reinstateSeq as number) >= 0;
    return (
      call.kind === "revoke" &&
      Number.isInteger(call.epoch) &&
      (call.epoch as number) >= 1 &&
      typeof call.addToDenylist === "boolean"
    );
  });
};

// A sealed blob is one base64 string: a voucher is under 1 KB, and the grant
// names at most 64 members. One megabyte is far above any batch.
const MAX_ACCESS_BLOB_LENGTH = 1_048_576;
// base64 SHA-256
const MAX_BASE_TAG_LENGTH = 64;

// The envelope is the link-key ciphertext alone. The owner's sealed envelope
// also carries the owner recovery fields, and the gate file on IPFS is the
// JSON of that whole object: posting it unchanged would let anyone recompute
// the gate file's CID. Any other key is refused.
const isEnvelope = (v: unknown): v is ShareIntentGrant["envelope"] => {
  if (!v || typeof v !== "object") return false;
  const keys = Object.keys(v as object);
  if (keys.length !== 1 || keys[0] !== "accessBlob") return false;
  const blob = (v as { accessBlob: unknown }).accessBlob;
  return typeof blob === "string" && blob.length > 0 && blob.length <= MAX_ACCESS_BLOB_LENGTH;
};

// Shape check only: the server stores the blob and never opens it.
const isGrant = (v: unknown): v is Omit<ShareIntentGrant, "postedAt"> => {
  if (!v || typeof v !== "object") return false;
  const g = v as Record<string, unknown>;
  if (!isEnvelope(g.envelope)) return false;
  if (typeof g.baseTag !== "string" || !g.baseTag || g.baseTag.length > MAX_BASE_TAG_LENGTH)
    return false;
  if (!g.grantedRoles || typeof g.grantedRoles !== "object") return false;
  const roles = Object.entries(g.grantedRoles as Record<string, unknown>);
  if (roles.length === 0 || roles.length > MAX_GRANTED_ROLES) return false;
  return roles.every(
    ([idHash, role]) =>
      idHash.length > 0 &&
      idHash.length <= 128 &&
      (role === "view" || role === "comment" || role === "edit")
  );
};

/** POST /documents/:documentId/intents — body { sessionDid, identityToken, intent } */
export function createShareIntentCreateHandler(deps: ShareIntentRouteDeps) {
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
      const baseGateHash = typeof intent.baseGateHash === "string" ? intent.baseGateHash : null;

      if (!(await authorizeOwner(deps, "create", documentId, body, res))) return;

      const { created, intent: stored } = await deps.shareIntentStore.createIntent({
        id: intent.id,
        documentId,
        kind: intent.kind,
        delta: intent.delta,
        baseGateHash,
        state,
      });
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

/** PATCH /documents/:documentId/intents/:intentId — body { sessionDid, identityToken, state, holder?, userOpHash?, error?, postAnchor?, delta? } */
export function createShareIntentPatchHandler(deps: ShareIntentRouteDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const { documentId, intentId } = req.params;
      const body = (req.body || {}) as Record<string, unknown>;
      if (!isState(body.state)) {
        res.status(400).json({ error: "state is invalid" });
        return;
      }
      if (
        body.userOpHash !== undefined &&
        body.userOpHash !== null &&
        typeof body.userOpHash !== "string"
      ) {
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
      if (
        body.postAnchor !== undefined &&
        body.postAnchor !== null &&
        !isPostAnchor(body.postAnchor)
      ) {
        res.status(400).json({ error: "postAnchor is invalid" });
        return;
      }
      // A device running a row names itself, so the row is leased to it.
      if (
        body.holder !== undefined &&
        (typeof body.holder !== "string" || !body.holder || body.holder.length > 128)
      ) {
        res.status(400).json({ error: "holder is invalid" });
        return;
      }
      if ((body.state === "admitted" || body.state === "anchoring") && body.holder === undefined) {
        res.status(400).json({ error: "admitted and anchoring require holder" });
        return;
      }
      // A rewritten delta (P3 supersede) only ever lands on an open row.
      if (
        body.delta !== undefined &&
        (typeof body.delta !== "string" || !body.delta || body.state !== "admitted")
      ) {
        res.status(400).json({ error: "delta must be a string and is taken with admitted only" });
        return;
      }
      // A pending grant is posted by the device running the row, with the
      // unenroll it owes if the row does not land.
      if (body.grant !== undefined && (!isGrant(body.grant) || body.state !== "admitted")) {
        res.status(400).json({ error: "grant is invalid or not taken with admitted" });
        return;
      }
      if (body.onFail !== undefined) {
        // The device running the row records the drop its members owe right
        // after the gate re-admitted them (with or without the grant), and
        // reports `null` with failed when it ran the calls itself.
        const recorded = isPostAnchor(body.onFail, MAX_GRANTED_ROLES) && body.state === "admitted";
        const tabRanIt = body.onFail === null && body.state === "failed";
        if (!recorded && !tabRanIt) {
          res.status(400).json({
            error: "onFail is taken with admitted from the holder, or as null with failed",
          });
          return;
        }
      }

      if (!(await authorizeOwner(deps, "patch", documentId, body, res))) return;

      const updated = await deps.shareIntentStore.patchIntent(documentId, intentId, {
        state: body.state,
        ...(body.holder !== undefined ? { holder: body.holder as string } : {}),
        ...(body.delta !== undefined ? { delta: body.delta as string } : {}),
        ...(body.userOpHash !== undefined ? { userOpHash: body.userOpHash as string | null } : {}),
        ...(body.error !== undefined ? { error: body.error as string | null } : {}),
        ...(body.postAnchor !== undefined
          ? { postAnchor: body.postAnchor as ShareIntentPostAnchor | null }
          : {}),
        ...(body.grant !== undefined
          ? {
              grant: {
                ...(body.grant as Omit<ShareIntentGrant, "postedAt">),
                postedAt: Date.now(),
              },
            }
          : {}),
        ...(body.onFail !== undefined
          ? { onFail: body.onFail as ShareIntentPostAnchor | null }
          : {}),
      });
      if (!updated) {
        res.status(404).json({ error: "Intent not found" });
        return;
      }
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
 * POST /documents/:documentId/intents/list — body { sessionDid, identityToken, includeSettled? }
 * An owner-authorised read (the repo's authorised reads carry their proof in a
 * POST body, as the rotation record does). Returns the document's open and
 * failed intents in seq order; `includeSettled: true` adds the settled ones
 * still within their retention, for a tab that wants to see its own open
 * intents reach `settled`. There is no `since` cursor: the per-document
 * counter is not a clock.
 */
export function createShareIntentListHandler(deps: ShareIntentRouteDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const documentId = req.params.documentId;
      const body = (req.body || {}) as Record<string, unknown>;
      if (body.includeSettled !== undefined && typeof body.includeSettled !== "boolean") {
        res.status(400).json({ error: "includeSettled must be a boolean" });
        return;
      }
      if (!(await authorizeOwner(deps, "list", documentId, body, res))) return;
      const intents = await deps.shareIntentStore.listIntents(documentId, {
        includeSettled: body.includeSettled === true,
      });
      res.status(200).json({ ok: true, intents });
    } catch (error) {
      logger.error({ err: error }, "[share-intent:list] failed");
      res.status(500).json({ error: "share intent list failed" });
    }
  };
}
