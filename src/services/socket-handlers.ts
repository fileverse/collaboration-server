import { v4 as uuidv4 } from "uuid";
import {
  AckResponse,
  AuthArgs,
  AuthResponseData,
  DocumentUpdateArgs,
  DocumentUpdateResponseData,
  DocumentCommitArgs,
  DocumentCommitResponseData,
  CommitHistoryArgs,
  UpdateHistoryArgs,
  UpdateHistoryResponseData,
  SnapshotArgs,
  MirrorSnapshotArgs,
  DocumentMetaArgs,
  PeersListArgs,
  AwarenessArgs,
  TerminateSessionArgs,
  EpochLoadedArgs,
  DocumentCommit,
  AppServer,
  AppSocket,
  AppType,
  CollaboratorRoom,
  SocketData,
  ErrorCode,
} from "../types/index";
import { requireAuth } from "./auth-middleware";
import { authService } from "./auth";
import { mongodbStore, SessionTerminatedError, acceptedDdocId } from "./mongodb-store";
import { sessionManager } from "./session-manager";
import { rotationCoordinator } from "./rotation-coordinator";
import { Hex, isAddress, zeroAddress } from "viem";
import type { SocketHandlerDeps } from "./socket-handlers.deps";
import { config } from "../config";
import { timeAck } from "./perf-metrics";
import { logger } from "./logger";
import { normalizeWireFormats, resolveWireFormat, supportsXChaCha } from "./wire-format";
import type { WireFormat, WireResolution } from "./wire-format";
import { isDraining } from "./lifecycle";
import type { WorkspaceCaller } from "./auth";
import {
  activeWithDid,
  collaboratorModeOn,
  findOnChainFileId,
  getCollaboratorRoom,
  isRoomOwner,
  knownCollaboratorProxy,
  publishedBeforeMove,
  readCollaboratorAccount,
  readCreatorOf,
  readDidOf,
  readIsMember,
} from "../utils/collaborator";
import { hasNonStringId, NON_STRING_ID_ERROR } from "../utils/request-ids";
import { closeMigratedSocket, legacyPortalMigrated } from "./legacy-migration";

const defaultDeps: SocketHandlerDeps = {
  authService,
  sessionManager,
  mongodbStore,
};

function validateHexAddress(address: string | undefined, fieldName: string): address is Hex {
  if (!address || !isAddress(address)) {
    return false;
  }
  return true;
}

export function getRoomName(documentId: string, sessionDid: string): string {
  return `session::${documentId}__${sessionDid}`;
}

// 404 so clients that predate SESSION_ROTATED take their existing not-found path.
function sessionRotatedResponse(): AckResponse<AuthResponseData> {
  return {
    status: false,
    statusCode: 404,
    error: "Session was replaced by a rotation",
    errorCode: ErrorCode.SESSION_ROTATED,
  };
}

// Throttle for the awareness-path re-check and each socket's background chain check; a
// revoked actor is caught within one cache window without adding gate or chain traffic.
const ADMIT_RECHECK_INTERVAL_MS = 10_000;

/**
 * Coerce an untrusted appType into a known AppType. Anything that is not exactly
 * "dsheet" becomes "ddoc" (the legacy default), so missing or invalid values
 * never fail enum validation and never widen access during the isolation check.
 */
function normalizeAppType(value: unknown): AppType {
  return value === "dsheet" ? "dsheet" : "ddoc";
}

// /auth picks the document and terminate checks its own owner token; every other event acts on the joined document.
const ANY_DOCUMENT_EVENTS = new Set(["/auth", "/documents/terminate"]);

/** False when an event names a document other than the one this socket joined. */
export function namesJoinedDocument(socket: AppSocket, event: string, args: unknown): boolean {
  if (ANY_DOCUMENT_EVENTS.has(event)) return true;
  const joined = socket.data.documentId;
  if (!joined) return true;
  const named = args !== null && typeof args === "object" ? (args as { documentId?: unknown }).documentId : undefined;
  return !named || named === joined;
}

/** The ack an event is refused with before any handler runs, or null to let it through. */
export function eventRefusal(socket: AppSocket, event: string, args: unknown): AckResponse<never> | null {
  if (hasNonStringId(args)) {
    return { status: false, statusCode: 400, error: NON_STRING_ID_ERROR, errorCode: ErrorCode.INVALID_ID };
  }
  if (!namesJoinedDocument(socket, event, args)) {
    return {
      status: false,
      statusCode: 401,
      error: "Not authenticated for this document",
      errorCode: ErrorCode.NOT_AUTHENTICATED,
    };
  }
  return null;
}

export function registerEventHandlers(io: AppServer): void {
  io.on("connection", (socket: AppSocket) => {
    logger.info(`New Socket.IO connection: ${socket.id}`);

    // Send handshake immediately
    socket.emit("/server/handshake", {
      server_did: authService.getServerDid(),
      message: "Connected to collaboration server",
      server_time: Date.now(),
    });

    // Admission ran for the joined document only, so an event naming another one is refused before any handler.
    socket.use((packet, next) => {
      const [event, args] = packet;
      const refusal = eventRefusal(socket, String(event), args);
      if (!refusal) return next();
      logger.warn({ socketId: socket.id, event: String(event).slice(0, 64), errorCode: refusal.errorCode }, "event refused");
      const ack = packet[packet.length - 1];
      if (typeof ack === "function") ack(refusal);
    });

    // Awareness renews every 15 s on an open tab, so it never counts as activity.
    socket.use(([event], next) => {
      if (event !== "/documents/awareness") socket.data.lastOpAt = Date.now();
      next();
    });

    // Register event handlers
    socket.on("/auth", (args, callback) =>
      handleAuth(defaultDeps, io, socket, args, timeAck("/auth", args?.documentId, callback))
    );
    socket.on("/documents/update", (args, callback) =>
      handleDocumentUpdate(
        defaultDeps, io, socket, args,
        timeAck("/documents/update", args?.documentId, callback)
      )
    );
    socket.on("/documents/commit", (args, callback) =>
      handleDocumentCommit(
        defaultDeps, socket, args,
        timeAck("/documents/commit", args?.documentId, callback)
      )
    );
    socket.on("/documents/commit/history", (args, callback) =>
      handleCommitHistory(
        defaultDeps, socket, args,
        timeAck("/documents/commit/history", args?.documentId, callback)
      )
    );
    socket.on("/documents/update/history", (args, callback) =>
      handleUpdateHistory(
        defaultDeps, socket, args,
        timeAck("/documents/update/history", args?.documentId, callback)
      )
    );
    socket.on("/documents/snapshot", (args, callback) =>
      handleSnapshot(
        defaultDeps, socket, args,
        timeAck("/documents/snapshot", args?.documentId, callback)
      )
    );
    socket.on("/documents/mirror-snapshot", (args, callback) =>
      handleMirrorSnapshot(
        defaultDeps, socket, args,
        timeAck("/documents/mirror-snapshot", args?.documentId, callback)
      )
    );
    socket.on("/documents/meta", (args, callback) =>
      handleSetDocumentMeta(
        defaultDeps, socket, args,
        timeAck("/documents/meta", args?.documentId, callback)
      )
    );
    socket.on("/documents/peers/list", (args, callback) =>
      handlePeersList(io, socket, args, timeAck("/documents/peers/list", args?.documentId, callback))
    );
    socket.on("/documents/awareness", (args) => handleAwareness(defaultDeps, io, socket, args));
    socket.on("/documents/terminate", (args, callback) =>
      handleTerminateSession(
        defaultDeps, io, socket, args,
        timeAck("/documents/terminate", args?.documentId, callback)
      )
    );
    socket.on("/session/epoch_loaded", (args, callback) =>
      handleEpochLoaded(socket, args, timeAck("/session/epoch_loaded", args?.documentId, callback))
    );

    // Disconnection handling
    socket.on("disconnecting", () => handleDisconnecting(defaultDeps, io, socket));
    socket.on("disconnect", (reason) => {
      logger.info(`Socket disconnected: ${socket.id}, reason: ${reason}`);
    });
    socket.on("error", (error) => {
      logger.error({ err: error }, `Socket error for ${socket.id}`);
    });
  });
}

// After a lock, no socket without xchacha may remain in the room that was just locked. The
// disconnect makes an old bundle reconnect, re-auth and receive WIRE_FORMAT_UNSUPPORTED.
export async function kickNonCapableSockets(
  io: AppServer,
  roomName: string,
  keepSocketId: string
): Promise<number> {
  let kicked = 0;
  for (const s of await io.in(roomName).fetchSockets()) {
    if (s.id === keepSocketId) continue;
    if (supportsXChaCha(s.data.wireFormats ?? ["ecies"])) continue;
    s.disconnect(true);
    kicked += 1;
  }
  return kicked;
}

// Old bundles predate the terminal refusal handling and can retry in a loop; one warn per
// document per minute keeps the rollout signal without flooding the log.
const REFUSAL_LOG_INTERVAL_MS = 60_000;
const lastRefusalLogAt = new Map<string, number>();
function logRefusal(documentId: string, declared: AuthArgs["wireFormats"], normalized: WireFormat[], trigger: "auth" | "post-join"): void {
  const now = Date.now();
  const last = lastRefusalLogAt.get(documentId) ?? 0;
  if (now - last < REFUSAL_LOG_INTERVAL_MS) return;
  if (lastRefusalLogAt.size > 10_000) lastRefusalLogAt.clear();
  lastRefusalLogAt.set(documentId, now);
  // The declared list is client-supplied and bounded only by the socket buffer: log a
  // capped, truncated view of it, never the raw value.
  const declaredSummary = Array.isArray(declared)
    ? declared.slice(0, 8).map((v) => (typeof v === "string" ? v.slice(0, 32) : typeof v))
    : declared === undefined ? null : typeof declared;
  logger.warn(
    {
      documentId,
      declared: declaredSummary,
      declaredCount: Array.isArray(declared) ? declared.length : 0,
      normalized,
      trigger,
    },
    "wire-format-refused"
  );
}

// A refused socket may already be authenticated in its pre-rotation room (cutover
// re-auth); drop that so the refusal is not advisory.
async function refuseWireFormat(
  socket: AppSocket,
  callback: (response: AckResponse<AuthResponseData>) => void,
  sessionManager: SocketHandlerDeps["sessionManager"],
  documentId: string,
  declared: AuthArgs["wireFormats"],
  normalized: WireFormat[],
  trigger: "auth" | "post-join",
  priorRoom?: { documentId: string; sessionDid: string }
): Promise<void> {
  logRefusal(documentId, declared, normalized, trigger);
  socket.data.authenticated = false;
  callback({
    status: false,
    statusCode: 426,
    error: "This document requires a newer client",
    errorCode: ErrorCode.WIRE_FORMAT_UNSUPPORTED,
  });
  if (!priorRoom) return;
  // Same cleanup the successful cutover re-auth performs: the socket never disconnects,
  // so the disconnecting sweep would not run for the prior sessionDid.
  try {
    socket.leave(getRoomName(priorRoom.documentId, priorRoom.sessionDid));
    await sessionManager.removeClientFromSession(priorRoom.documentId, priorRoom.sessionDid, socket.id);
  } catch (err) {
    logger.error({ err, documentId: priorRoom.documentId }, "wire-format-refusal-cleanup-failed");
  }
}

export async function handleAuth(
  deps: SocketHandlerDeps,
  io: AppServer,
  socket: AppSocket,
  args: AuthArgs,
  callback: (response: AckResponse<AuthResponseData>) => void
): Promise<void> {
  try {
    const { authService, sessionManager } = deps;
    const { documentId, collaborationToken, sessionDid } = args;
    const claimedAppType = normalizeAppType(args.appType);

    if (hasNonStringId(args) || (collaborationToken != null && typeof collaborationToken !== "string")) {
      return callback({ status: false, statusCode: 400, error: NON_STRING_ID_ERROR, errorCode: ErrorCode.INVALID_ID });
    }

    if (!collaborationToken) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Collaboration token is required",
        errorCode: ErrorCode.AUTH_TOKEN_MISSING,
      });
    }

    if (!documentId) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Document ID is required",
        errorCode: ErrorCode.DOCUMENT_ID_MISSING,
      });
    }

    if (!sessionDid) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Session DID is required",
        errorCode: ErrorCode.SESSION_DID_MISSING,
      });
    }

    // Refuse before any session bookkeeping, so an old bundle opening a locked document
    // never terminates live sessions or writes a session row it cannot join.
    const wireFormats = normalizeWireFormats(args.wireFormats);
    // Rollout signal: the share of opens still coming from bundles that cannot do xchacha.
    logger.info({ documentId, xchacha: supportsXChaCha(wireFormats) }, "wire-format-declared");
    const locked = (await deps.mongodbStore.getWireFormat(documentId)) === "xchacha";
    if (locked && !supportsXChaCha(wireFormats)) {
      // Capture before anything below overwrites socket.data: on a cutover re-auth this
      // is still the prior room the socket is sitting in.
      const priorRoom =
        socket.data.authenticated && socket.data.documentId && socket.data.sessionDid
          ? { documentId: socket.data.documentId, sessionDid: socket.data.sessionDid }
          : undefined;
      return await refuseWireFormat(
        socket, callback, sessionManager, documentId, args.wireFormats, wireFormats, "auth", priorRoom
      );
    }

    let existingSession = await sessionManager.getSession(documentId, sessionDid);

    let role: "owner" | "editor";
    let sessionType: "new" | "existing";
    let roomInfo: string | undefined;
    let resolvedAppType: AppType;
    let rail: "gp" | "workspace" | "creator-agent" | "public" | undefined = undefined;
    let railKind: "gp-actor" | "workspace" | "creator-agent" | "public" | undefined = undefined;
    let actorHandle: string | undefined = undefined;
    let admittedEditEpoch: number | undefined = undefined;
    let provenIdentityDid: string | null = null;
    let editPlaneEnforced: boolean;
    let workspace: SocketData["workspace"];
    let legacyOwnerToken = false;
    let agentAddress: string | undefined = undefined;
    let agentCreate = false;
    let agentMember: string | undefined = undefined;

    // joinOnly is strictly privilege-reducing: never create or bind a room on behalf of
    // a joiner. A workspace member's valid SHARED ownerToken would otherwise create the
    // session and bind THEIR identity as the room's root of trust (member-first-bind).
    // Distinct code so clients can render read-only-until-creator-opens.
    if (!existingSession && args.joinOnly === true) {
      // Termination blocks WRITES only (state-based, enforced independently in
      // createUpdate) — a rotated-away session's durable rows are still readable, so
      // retry terminated-inclusive before giving up. See docs/architecture/gp-semaphore.md.
      existingSession = await sessionManager.getSessionIncludingTerminated(documentId, sessionDid);
      if (!existingSession) {
        return callback({
          status: false,
          statusCode: 404,
          error: "Room not established",
          errorCode: ErrorCode.ROOM_NOT_ESTABLISHED,
        });
      }
    }

    if (!existingSession && args.ownerToken) {
      // - Set up a new session (owner flow)
      if (!args.ownerToken || !args.sessionDid) {
        return callback({
          status: false,
          statusCode: 400,
          error: "Document ID, owner token, and session DID are required",
          errorCode: ErrorCode.AUTH_TOKEN_MISSING,
        });
      }

      if (!validateHexAddress(args.contractAddress, "contractAddress") ||
        !validateHexAddress(args.ownerAddress, "ownerAddress")) {
        return callback({
          status: false,
          statusCode: 400,
          error: "Invalid contract address or owner address format",
          errorCode: ErrorCode.INVALID_ADDRESS,
        });
      }

      // A Collaborator room is created only by its owner, and a pinned creator stays the creator.
      const room = await getCollaboratorRoom(documentId, args.contractAddress, acceptedDdocId(documentId, args.ddocId));
      let ownerDid: string | null = null;
      if (room) {
        const caller = await authService.verifyWorkspaceToken(
          args.ownerToken,
          room.portal,
          room.proxy,
          args.ownerAddress,
          { fresh: true }
        );
        if (caller?.kind === "agent" && claimedAppType === "ddoc") {
          const creating = await resolveCreatingAgent(room, args.ownerAddress);
          if (creating) {
            agentCreate = true;
            agentMember = creating.member;
            ownerDid = creating.memberDid;
            agentAddress = args.ownerAddress.toLowerCase();
            workspace = {
              ...room,
              creatorDid: creating.memberDid,
              ownerAddress: creating.member,
              did: caller.did,
              address: agentAddress,
            };
          }
        } else if (caller && caller.kind !== "agent") {
          const bound = { ...room, creatorDid: room.creatorDid ?? caller.did };
          const address = args.ownerAddress.toLowerCase();
          if (
            await isRoomOwner(
              bound,
              { did: caller.did, address },
              { fresh: true, portalOwner: caller.kind === "portalOwner" }
            )
          ) {
            ownerDid = caller.did;
            workspace = { ...bound, did: caller.did, address };
          }
        }
      } else {
        ownerDid = await authService.verifyOwnerToken(args.ownerToken, args.contractAddress, args.ownerAddress);
        if (ownerDid && !knownCollaboratorProxy(args.contractAddress)) legacyOwnerToken = true;
      }

      if (!ownerDid) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Authentication failed",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }

      // R3 owner binding: the identity that becomes the room's root of trust must be
      // cryptographically proven, not client-asserted. ddoc hard-requires the proof.
      // dsheet binds-if-presented: a legacy dsheets.new client never sends an
      // identityToken and keeps creating unbound rooms (legacy semantics — no owner-op
      // surface, no edit-plane enforcement); a presented-but-invalid proof is rejected,
      // never downgraded to an unbound create.
      let boundOwnerIdentityDid: string | null = null;
      if (agentCreate) {
        // The member owns the room by contract; the agent carries no identity binding.
      } else if (args.identityToken) {
        const provenSigningDid = await authService.verifyIdentityToken(args.identityToken, documentId);
        if (!provenSigningDid) {
          return callback({
            status: false,
            statusCode: 401,
            error: "Valid identity proof required to create a durable session",
            errorCode: ErrorCode.AUTH_TOKEN_INVALID,
          });
        }
        boundOwnerIdentityDid = provenSigningDid;
        provenIdentityDid = provenSigningDid;
      } else if (claimedAppType === "ddoc" || room) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Valid identity proof required to create a durable session",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }

      // A draft with no Portal on its pre-move anchor opens only for the identity that created it; a failed read refuses.
      if (
        workspace?.preMoveNoPortal &&
        boundOwnerIdentityDid !== workspace.creatorIdentityDid &&
        !(await publishedBeforeMove(workspace, { fresh: true }))
      ) {
        return callback({
          status: false,
          statusCode: 403,
          error: "Document is owned by a different creator",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }

      // A rotated-away session is never revived: the upsert below would reactivate it and
      // the sweep would terminate its live successor. The owner recovers the successor's
      // roomKey from the rotation record instead.
      if (await sessionManager.getRotation(documentId, sessionDid)) {
        return callback(sessionRotatedResponse());
      }

      // C1: pin documentId → portalAddress on the first owner bind, immutably (trust-on-first-use).
      // This is bounded by the pre-first-durable-session race window, NOT by documentId secrecy —
      // the portable share URL is /document/{id}#k=, so documentId is URL-path-visible (server/
      // link-visible); only the key is in the fragment. The ownerToken proves membership of the
      // claimed portal; thereafter no other portal can bind. Residual: a share-link holder can
      // pin-hijack a documentId that has never had a durable owner session, permanently locking
      // out durable collaboration for it — but content (fileKey-encrypted mirror) and the
      // on-chain/IPFS artifact are unaffected, and nothing can be purged. A clean fix
      // (pin-at-document-creation / an owner-authenticated reclaim path) is out of scope. The
      // doc→portal *deletion* proof lives in the DeletedFile webhook (onlyCollaborator-gated).
      // See docs/architecture/edit-permission.md.
      // An agent may only create a room that has no other live session.
      if (
        agentCreate &&
        (await sessionManager.getOtherNonTerminatedSessions(documentId, ownerDid, args.contractAddress ?? null, sessionDid))
          .length > 0
      ) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Authentication failed",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }

      const pinned = await deps.mongodbStore.pinDocumentPortalIfAbsent({
        documentId,
        portalAddress: args.contractAddress as string,
        ownerDid,
        ownerIdentityDid: boundOwnerIdentityDid,
        sessionDid,
        ddocId: acceptedDdocId(documentId, args.ddocId),
        appType: claimedAppType,
        // A room created before the move keeps its old pin, which its rightful owner never matches.
        ...(workspace
          ? {
              expectedOwnerDid:
                workspace.preMove || workspace.preMoveNoPortal ? (workspace.creatorDid ?? ownerDid) : ownerDid,
              contractPinned: true,
              ownerAddress: agentCreate ? agentMember : workspace.address,
            }
          : {}),
      });
      const pinnedPortal = pinned.portalAddress;

      if (
        !pinnedPortal ||
        pinnedPortal.toLowerCase() !== (args.contractAddress as string).toLowerCase()
      ) {
        return callback({
          status: false,
          statusCode: 403,
          error: "Document is owned by a different portal",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }

      // The owner check above held for this creator only; a first pin won by another DID or address refuses this create.
      const pinnedOwnerDid = pinned.ownerDid ?? null;
      const pinnedOwnerAddress = pinned.ownerAddress ?? null;
      if (
        workspace &&
        ((pinnedOwnerDid !== null && pinnedOwnerDid !== workspace.creatorDid) ||
          (pinnedOwnerAddress !== null && pinnedOwnerAddress !== (workspace.ownerAddress ?? workspace.address)))
      ) {
        return callback({
          status: false,
          statusCode: 403,
          error: "Document is owned by a different creator",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }
      if (workspace) workspace = { ...workspace, ownerAddress: pinnedOwnerAddress };

      // Terminate other sessions with socket notification
      const otherSessions = await sessionManager.getOtherNonTerminatedSessions(
        documentId,
        ownerDid,
        args.contractAddress ?? null,
        sessionDid
      );
      // An agent never ends another session; one that appeared since its first check refuses it.
      if (agentCreate && otherSessions.length > 0) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Authentication failed",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }
      for (const oldSession of otherSessions) {
        const oldRoomName = getRoomName(oldSession.documentId, oldSession.sessionDid);

        // Notify connected sockets before terminating
        io.to(oldRoomName).emit("/server/error", {
          errorCode: ErrorCode.SESSION_TERMINATED,
          message: "Session terminated by owner creating a new session",
          roomId: oldSession.documentId,
        });
        io.to(oldRoomName).emit("/session/terminated", {
          roomId: oldSession.documentId,
        });

        // Force-leave all sockets and reset auth
        const socketsInOldRoom = await io.in(oldRoomName).fetchSockets();
        for (const s of socketsInOldRoom) {
          s.data.authenticated = false;
          s.leave(oldRoomName);
        }

        await sessionManager.terminateSession(oldSession.documentId, oldSession.sessionDid);
        logger.info(
          `[Auth] Terminated old session: ${oldSession.sessionDid} for document: ${documentId}`
        );
      }

      await sessionManager.createSession({
        documentId,
        sessionDid,
        ownerDid,
        ownerIdentityDid: boundOwnerIdentityDid ?? undefined,
        portalAddress: args.contractAddress,
        collabJoinEnabled: false,
        roomInfo: args.roomInfo,
        appType: claimedAppType,
      });

      role = "owner";
      sessionType = "new";
      roomInfo = args.roomInfo;
      resolvedAppType = claimedAppType;
      editPlaneEnforced = claimedAppType === "ddoc" || boundOwnerIdentityDid != null;
      if (agentCreate) {
        role = "editor";
        rail = "creator-agent";
        railKind = "creator-agent";
        actorHandle = agentAddress;
        editPlaneEnforced = true;
      }
    } else if (existingSession) {
      // Join an existing session
      const userDid = await authService.verifyCollaborationToken(
        collaborationToken,
        existingSession.sessionDid,
        documentId
      );

      if (!userDid) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Authentication failed",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }

      // Isolation guard: a document belongs to exactly one app. Reject a client
      // whose declared app (missing ⇒ "ddoc") differs from the document's stored
      // app (missing ⇒ "ddoc"), so ddoc and dsheet can never join the same room.
      const storedAppType = normalizeAppType(existingSession.appType);
      if (claimedAppType !== storedAppType) {
        return callback({
          status: false,
          statusCode: 403,
          error: "App type mismatch for this document",
          errorCode: ErrorCode.APP_MISMATCH,
        });
      }

      let ownerDid = null;
      let room: CollaboratorRoom | null = null;
      let caller: WorkspaceCaller | null = null;
      if (args.ownerToken && args.ownerAddress && args.contractAddress) {
        if (!validateHexAddress(args.contractAddress, "contractAddress") ||
          !validateHexAddress(args.ownerAddress, "ownerAddress")) {
          return callback({
            status: false,
            statusCode: 400,
            error: "Invalid contract address or owner address format",
            errorCode: ErrorCode.INVALID_ADDRESS,
          });
        }
        let modeKnown = true;
        try {
          room = existingSession.portalAddress
            ? await getCollaboratorRoom(documentId, existingSession.portalAddress)
            : null;
        } catch (err) {
          // Mode unknown: the owner token counts for nothing, so this join is at most an editor's.
          logger.error({ err, documentId }, "collaborator-room-lookup-failed");
          modeKnown = false;
        }
        if (room) {
          if (room.portal.toLowerCase() === args.contractAddress.toLowerCase()) {
            caller = await authService
              .verifyWorkspaceToken(args.ownerToken, room.portal, room.proxy, args.ownerAddress, { fresh: true })
              .catch((err) => {
                logger.warn({ err, documentId }, "collaborator-join-verify-failed");
                return null;
              });
          }
        } else if (modeKnown) {
          // A failed read counts the owner token for nothing, as a failed room lookup does.
          ownerDid = await authService
            .verifyOwnerToken(args.ownerToken, args.contractAddress, args.ownerAddress)
            .catch((err) => {
              logger.warn({ err, documentId }, "owner-token-verify-failed");
              return null;
            });
          if (ownerDid && !knownCollaboratorProxy(args.contractAddress)) legacyOwnerToken = true;
        }
      }

      // Rotation heal: the chain is the root of trust for the portal collab
      // DID; the stored session value is a cache of it. A verified ownerToken
      // for the session's OWN portal that resolves to a different DID means
      // the workspace rotated (member removal) — adopt it, or the whole team
      // stays locked out of the established session. A foreign portal's owner
      // fails the address guard; a removed member's stale token never
      // verifies against the rotated chain slot.
      if (
        ownerDid &&
        existingSession.portalAddress &&
        args.contractAddress &&
        existingSession.portalAddress.toLowerCase() ===
          args.contractAddress.toLowerCase() &&
        ownerDid !== existingSession.ownerDid
      ) {
        await sessionManager.updateSessionOwnerDid(
          documentId,
          existingSession.sessionDid,
          ownerDid
        );
        existingSession.ownerDid = ownerDid;
      }

      // Identity-based role: the shared team-portal
      // DID cannot tell a member from the creator, but the per-person identity signingDid
      // can. On a bound session a presented identityToken DECIDES the role — owner needs
      // BOTH the proven identity match and the portal ownerToken match. An invalid token
      // is a 401; a token-less join on a bound session is never owner (capped to editor) —
      // a bound session already proved identity once, so a modern client always presents it.
      const boundIdentityDid = existingSession.ownerIdentityDid ?? null;
      if (boundIdentityDid && args.identityToken) {
        const provenDid = await authService.verifyIdentityToken(args.identityToken, documentId);
        if (!provenDid) {
          return callback({
            status: false,
            statusCode: 401,
            error: "Invalid identity proof",
            errorCode: ErrorCode.AUTH_TOKEN_INVALID,
          });
        }
        role =
          provenDid === boundIdentityDid && ownerDid === existingSession.ownerDid
            ? "owner"
            : "editor";
        provenIdentityDid = provenDid;
      } else if (
        boundIdentityDid &&
        !args.identityToken
      ) {
        role = "editor";
      } else {
        role = ownerDid === existingSession.ownerDid ? "owner" : "editor";
      }

      // In a Collaborator room the contract alone names the owner, never an agent.
      if (room) {
        const isOwner =
          caller !== null &&
          caller.kind !== "agent" &&
          (await isRoomOwner(
            room,
            { did: caller.did, address: String(args.ownerAddress).toLowerCase() },
            { fresh: true, portalOwner: caller.kind === "portalOwner" }
          ).catch((err) => {
            logger.warn({ err, documentId }, "collaborator-owner-check-failed");
            return false;
          }));
        role = isOwner ? "owner" : "editor";
        if (caller) workspace = { ...room, did: caller.did, address: String(args.ownerAddress).toLowerCase() };
        if (caller?.kind === "agent") agentAddress = String(args.ownerAddress).toLowerCase();
      }

      // Captured pre-cap: whatever role resolution (above) already decided is "owner" —
      // the same credentials would get full owner rights via the plain (non-joinOnly)
      // path, so a joinOnly read for them is strictly privilege-reducing, never a new grant.
      const ownerVerifiedPreCap = role === "owner";

      // joinOnly caps the role: on an unbound/legacy session the shared-DID compare
      // resolves a team member to owner — a join-only bearer never gets owner powers.
      if (args.joinOnly === true && role === "owner") role = "editor";

      // Draining after a rotation: an owner arriving with the old roomKey goes straight to
      // the successor. Editors already in the room keep draining; joinOnly reads are unaffected.
      if (role === "owner" && (await sessionManager.getRotation(documentId, existingSession.sessionDid))) {
        return callback(sessionRotatedResponse());
      }

      // R3 heal: a session bound before identity proof was required (or
      // bound empty) is filled — once, atomically — by a proven owner, so the pre-fix
      // corpus becomes recoverable on the owner's next open. Never overwrites a real bind.
      if (
        !room &&
        role === "owner" &&
        args.joinOnly !== true &&
        !existingSession.ownerIdentityDid &&
        args.identityToken
      ) {
        const provenSigningDid = await authService.verifyIdentityToken(args.identityToken, documentId);
        if (provenSigningDid) {
          provenIdentityDid = provenSigningDid;
          await sessionManager.fillOwnerIdentityDidIfAbsent(
            documentId,
            existingSession.sessionDid,
            provenSigningDid
          );
          existingSession.ownerIdentityDid = provenSigningDid;

          // Sockets admitted while the room was unbound carry no rail and no
          // per-op recheck; drop them so they re-enter through the admission gate.
          const healedRoom = getRoomName(documentId, existingSession.sessionDid);
          for (const st of await io.in(healedRoom).fetchSockets()) {
            if (st.id !== socket.id && st.data.editPlaneEnforced !== true) st.disconnect(true);
          }
        }
      }

      // Edit-plane activation: ddoc always; dsheet iff the room has a bound owner
      // identity (only a modern client can bind — legacy dsheet rooms keep today's
      // valid-roomKey-writes semantics). Computed after the heal so a healing owner's
      // socket is stamped enforced.
      editPlaneEnforced = storedAppType === "ddoc" || existingSession.ownerIdentityDid != null;

      // Rail-exclusive edit admission (enforced rooms, non-owner): resolved by the credential the
      // client presents, never a sequential try-each. An editUcan join is GP-or-reject and must
      // NEVER fall through to workspace/public — a demoted GP editor still holds the un-rotated
      // roomKey, and falling through would let them re-enter as a lower-trust bearer.
      //
      // Owner-verified joinOnly bypasses this gate entirely (admission only — role stays
      // capped to "editor" above): the gate exists to admit non-owner editors onto a grant
      // rail, but an owner-shaped bearer already cleared a stricter bar. rail/railKind are
      // left unset, so isStillAdmitted's default (checks collabJoinEnabled) fails closed for
      // any later write attempt on a private doc — the headless read path never calls it.
      if (editPlaneEnforced && role === "editor" && !(args.joinOnly === true && ownerVerifiedPreCap)) {
        if (args.editUcan) {
          // Offline gp-actor admission: valid editUcan + epoch at/above the minEditEpoch floor.
          // No gate poll — rotation bumps the floor and terminates the old session, confining a
          // removed actor.
          const admission = await resolveEditAdmission(deps, args.editUcan, documentId);
          if (admission.ok) {
            rail = "gp";
            railKind = "gp-actor";
            actorHandle = admission.editHandle;
            admittedEditEpoch = admission.epoch;
          } else {
            return callback({
              status: false,
              statusCode: 403,
              error: "Edit access is not authorized for this document",
              errorCode: ErrorCode.JOIN_DISABLED,
            });
          }
        } else if (
          // Whole-team edit: an active member or agent DID in a Collaborator room, else the shared portal DID.
          (room ? caller !== null && caller.kind !== "portalOwner" : ownerDid && ownerDid === existingSession.ownerDid) &&
          (await sessionManager.getWorkspaceEditEnabled(documentId, existingSession.sessionDid)) === true
        ) {
          rail = "workspace";
          railKind = "workspace";
          actorHandle = args.ownerAddress?.toLowerCase();
        } else if (
          // A member's own agent on the doc that member created; a failed read falls through to link editing.
          room &&
          caller?.kind === "agent" &&
          (await isCreatorAgent(room, caller.did, String(args.ownerAddress), { fresh: true }).catch((err) => {
            logger.warn({ err, documentId }, "collaborator-creator-agent-check-failed");
            return false;
          }))
        ) {
          rail = "creator-agent";
          railKind = "creator-agent";
          actorHandle = args.ownerAddress?.toLowerCase();
        } else {
          // Read fresh from Mongo (an HTTP process can flip this; the in-memory copy may be
          // stale). Only an explicit `true` opens a ddoc room to a non-GP, non-workspace bearer.
          const joinEnabled = await sessionManager.getCollabJoinEnabled(documentId, existingSession.sessionDid);
          if (joinEnabled !== true) {
            return callback({
              status: false,
              statusCode: 403,
              error: "Link sharing is disabled for this document",
              errorCode: ErrorCode.JOIN_DISABLED,
            });
          }
          rail = "public";
          railKind = "public";
          actorHandle = args.actorHandle;
        }
      }

      if (role === "owner" && args.roomInfo) {
        await sessionManager.updateRoomInfo(
          documentId,
          existingSession.sessionDid,
          existingSession.ownerDid,
          args.roomInfo
        );
      }

      sessionType = "existing";
      roomInfo = existingSession.roomInfo;
      resolvedAppType = storedAppType;
    } else {
      return callback({
        status: false,
        statusCode: 404,
        error: "Session not found",
        errorCode: ErrorCode.SESSION_NOT_FOUND,
      });
    }

    // In-place re-auth on rotation cutover: capture the pre-rotation room membership
    // BEFORE it's overwritten below, so the socket can be silently migrated off it.
    const priorSessionDid = socket.data.sessionDid;

    const roomName = getRoomName(documentId, sessionDid);
    // Rule 3 needs the room's declared formats. When the cross-instance enumeration fails
    // (the Redis adapter times out while a dyno restarts), announce ECIES and take no lock
    // rather than failing the auth: ECIES is always readable, and the next auth or leave
    // resolves the format.
    let roomFormats: WireFormat[][] = [];
    let enumerationFailed = false;
    if (!locked && config.wireFormat.target === "xchacha") {
      try {
        roomFormats = (await io.in(roomName).fetchSockets())
          .filter((s) => s.id !== socket.id)
          .map((s) => s.data.wireFormats ?? ["ecies"]);
      } catch (err) {
        enumerationFailed = true;
        logger.error({ err, documentId }, "wire-format-enumeration-failed");
      }
    }
    // The locked-and-incapable case was already refused above; wire.refuse cannot be true here.
    const wire: WireResolution = enumerationFailed
      ? { announce: "ecies", lock: false, refuse: false }
      : resolveWireFormat({
          locked,
          target: config.wireFormat.target,
          roomFormats,
          joiningFormats: wireFormats,
        });

    // Set socket data
    socket.data.authenticated = true;
    socket.data.documentId = documentId;
    socket.data.sessionDid = sessionDid;
    socket.data.role = role;
    socket.data.appType = resolvedAppType;
    socket.data.rail = rail;
    socket.data.railKind = railKind;
    socket.data.actorHandle = actorHandle;
    socket.data.actorIdentityDid = provenIdentityDid ?? undefined;
    socket.data.editEpoch = admittedEditEpoch;
    socket.data.editPlaneEnforced = editPlaneEnforced;
    socket.data.workspace = workspace;
    socket.data.legacyPortal = !workspace && legacyOwnerToken ? (args.contractAddress ?? undefined) : undefined;
    socket.data.agentAddress = agentAddress;
    socket.data.wireFormats = wireFormats;
    socket.data.lastOpAt = Date.now();

    // Join the Socket.IO room
    if (args.rotationCutover && priorSessionDid && priorSessionDid !== sessionDid) {
      // Silent migration — no user_left. The socket never disconnects, so the
      // `disconnecting` sweep never fires for the pre-rotation sessionDid; do that
      // cleanup here instead to keep the old session's client list honest.
      socket.leave(getRoomName(documentId, priorSessionDid));
      await sessionManager.removeClientFromSession(documentId, priorSessionDid, socket.id);
    }

    socket.join(roomName);

    // A lock committed between the read above and this join ran its kick before this
    // socket was in the room. Re-read once and step out if it landed; only an ecies-only
    // joiner can be caught by that window. An existing lock must keep refusing old bundles
    // even if a rolling target change has this instance running with the target unset.
    if (
      !locked &&
      !supportsXChaCha(wireFormats) &&
      (await deps.mongodbStore.getWireFormat(documentId)) === "xchacha"
    ) {
      socket.leave(roomName);
      return await refuseWireFormat(
        socket, callback, sessionManager, documentId, args.wireFormats, wireFormats, "post-join"
      );
    }

    let announce: WireFormat = wire.announce;
    if (wire.lock) {
      let took: boolean | null = null;
      try {
        took = await deps.mongodbStore.lockWireFormat(documentId);
      } catch (err) {
        // The socket is already joined and authenticated; a 500 here would leave it in the
        // room untracked. Announce ECIES instead (always readable) and let the next auth or
        // leave take the lock.
        logger.error({ err, documentId, trigger: "auth" }, "wire-format-lock-failed");
        announce = "ecies";
      }
      if (took !== null) {
        let kicked = 0;
        try {
          kicked = await kickNonCapableSockets(io, roomName, socket.id);
        } catch (err) {
          logger.error({ err, documentId, trigger: "auth" }, "wire-format-sweep-failed");
        }
        logger.info({ documentId, trigger: "auth", took, kicked }, "wire-format-lock");
        // Every incumbent is capable by the lock's own precondition; tell them so their next
        // batch is XChaCha instead of waiting for a re-auth. The joiner learns it from the ack.
        socket.to(roomName).emit("/document/wire_format", { roomId: documentId, wireFormat: "xchacha" });
      }
    }

    // Track in session manager (for session lifecycle / deactivation logic)
    await sessionManager.addClientToSession(documentId, sessionDid, socket.id);

    logger.info({ documentId, role }, sessionType === "new" ? "SETUP DONE" : "JOINED SESSION");

    // Broadcast membership change to others in the room — suppressed on a rotation
    // cutover re-auth so the surviving socket doesn't blip presence for itself.
    if (!args.rotationCutover) {
      const membershipPayload = {
        action: "user_joined" as const,
        user: { role },
        roomId: documentId,
      };
      socket.to(roomName).emit("/room/membership_change", membershipPayload);
    }

    // Latest stored title beats the session-frozen roomInfo blob for joiners
    // arriving after a mid-session rename.
    const documentMeta = await deps.mongodbStore
      .getDocumentMeta(documentId)
      .catch(() => null);

    callback({
      status: true,
      statusCode: 200,
      data: {
        message: "Authentication successful",
        role,
        sessionType,
        roomInfo,
        title: documentMeta?.title ?? null,
        wireFormat: announce,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in auth handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

// The slice of deps offline edit-admission needs. Narrower than SocketHandlerDeps so the /flush
// route can reuse resolveEditAdmission without carrying the full socket-handler dependency set.
export type EditAdmissionDeps = {
  authService: Pick<SocketHandlerDeps["authService"], "verifyEditUcan">;
  mongodbStore: Pick<SocketHandlerDeps["mongodbStore"], "getMinEditEpoch">;
};

// Offline per-actor edit admission: a valid gate-signed editUcan whose epoch is at/above the
// doc's minEditEpoch floor. No gate network call — rotation bumps the floor and terminates the
// old session, so a removed actor's stale editUcan is rejected offline.
export async function resolveEditAdmission(
  deps: EditAdmissionDeps,
  editUcan: string,
  documentId: string
): Promise<{ ok: true; editHandle: string; epoch: number } | { ok: false }> {
  const gp = await deps.authService.verifyEditUcan(editUcan, documentId);
  if (gp?.kind !== "actor") return { ok: false };
  const minEpoch = await deps.mongodbStore.getMinEditEpoch(documentId);
  if (gp.epoch < minEpoch) return { ok: false };
  return { ok: true, editHandle: gp.editHandle, epoch: gp.epoch };
}

// An active writing agent of the member who made the file through an agent, for a member still in the workspace.
async function resolveCreatingAgent(
  room: CollaboratorRoom,
  agentAddress: Hex
): Promise<{ member: string; memberDid: string } | null> {
  const fileId = await findOnChainFileId(room.portal, room.onChainName, { fresh: true });
  if (fileId === null) return null;
  const creator = await readCreatorOf(room.proxy, fileId, { fresh: true });
  if (creator.agent === zeroAddress) return null;
  if (creator.member === zeroAddress) return null;
  const account = await readCollaboratorAccount(room.proxy, agentAddress, { fresh: true });
  if (!account.agent?.active || !account.agent.canWrite) return null;
  if (account.agent.member.toLowerCase() !== creator.member.toLowerCase()) return null;
  if (!(await readIsMember(room.proxy, creator.member, { fresh: true }))) return null;
  const memberDid = await readDidOf(room.proxy, creator.member, { fresh: true });
  const member = creator.member.toLowerCase();
  if (memberDid === "") return null;
  if (room.creatorDid !== null && room.creatorDid !== memberDid) return null;
  if (room.ownerAddress && room.ownerAddress.toLowerCase() !== member) return null;
  return { member, memberDid };
}

// The caller is an active agent at its own address whose member created the room (the anchor's address); before the move, whose member owns the room.
async function isCreatorAgent(
  room: CollaboratorRoom,
  agentDid: string,
  agentAddress: string,
  opts: { fresh?: boolean } = {}
): Promise<boolean> {
  const preMove = room.preMove || room.preMoveNoPortal;
  if (!preMove && !room.ownerAddress) return false;
  const account = await readCollaboratorAccount(room.proxy, agentAddress, opts);
  if (account.did !== agentDid || !account.agent?.active) return false;
  const member = account.agent.member;
  if (preMove) {
    const memberDid = await readDidOf(room.proxy, member, opts);
    return memberDid !== "" && isRoomOwner(room, { did: memberDid, address: member }, opts);
  }
  if (room.ownerAddress?.toLowerCase() !== member.toLowerCase()) return false;
  return readIsMember(room.proxy, member, opts);
}

// Every enforced non-owner is rechecked per op, and so is a Collaborator room's owner.
function needsAdmitRecheck(socket: AppSocket): boolean {
  return (
    socket.data.editPlaneEnforced === true &&
    (socket.data.role !== "owner" || socket.data.workspace !== undefined)
  );
}

// What the chain says now about a Collaborator caller: null when no chain check applies. A failed read throws.
async function chainAdmitted(socket: AppSocket): Promise<boolean | null> {
  const { workspace, role, rail } = socket.data;
  if (!workspace) return null;
  if (role === "owner") return isRoomOwner(workspace, { did: workspace.did, address: workspace.address });
  if (rail === "workspace") {
    return activeWithDid(await readCollaboratorAccount(workspace.proxy, workspace.address), workspace.did);
  }
  if (rail === "creator-agent") return isCreatorAgent(workspace, workspace.did, workspace.address);
  return null;
}

// Chain answers never hold up an op: a confirmed "no" revokes and drops the socket, a failed read changes nothing.
function recheckChainInBackground(socket: AppSocket): void {
  const now = Date.now();
  if (socket.data.chainRecheckInFlight || now - (socket.data.lastChainRecheckAt ?? 0) < ADMIT_RECHECK_INTERVAL_MS) return;
  socket.data.chainRecheckInFlight = true;
  socket.data.lastChainRecheckAt = now;
  void chainAdmitted(socket)
    .then((admitted) => {
      if (admitted !== false) return;
      socket.data.chainRevoked = true;
      socket.disconnect(true);
    })
    .catch((err) => logger.warn({ err, documentId: socket.data.documentId }, "collaborator-chain-recheck-failed"))
    .finally(() => {
      socket.data.chainRecheckInFlight = false;
    });
}

// Live per-actor edit-admission re-check against the ADMITTED context stamped at JOIN. For the
// gp-actor rail this is per-handle: a socket is kicked iff ITS OWN handle was evicted at an epoch
// above the one it joined under. The doc-wide minEditEpoch floor is consulted ONLY at JOIN
// (resolveEditAdmission) — never here, so bumping it (evict/rotation) can never kick a surviving
// co-editor. This is the offline dual of the old per-handle edit-bound poll. No gate poll.
// Collaborator callers are rechecked on chain in the background, never while the op waits.
export async function isStillAdmitted(socket: AppSocket, deps: SocketHandlerDeps): Promise<boolean> {
  const { rail, railKind, documentId, sessionDid, editEpoch, actorHandle, workspace } = socket.data;
  if (!documentId || !sessionDid) return false;
  if (socket.data.chainRevoked) return false;
  if (workspace && socket.data.role === "owner") {
    recheckChainInBackground(socket);
    return true;
  }
  if (railKind === "gp-actor") {
    if (editEpoch === undefined || !actorHandle) return false;
    const evictedAt = await deps.mongodbStore.getEvictedHandleEpoch(documentId, actorHandle);
    // Kicked only if MY handle was evicted at an epoch above my admitted one. A survivor's handle
    // is never evicted → always admitted; a re-added actor joins at epoch >= its evict epoch →
    // admitted. Session-termination + JOIN-floor confine the removed actor's stale editUcan.
    return !(evictedAt !== undefined && editEpoch < evictedAt);
  }
  if (rail === "workspace") {
    if ((await deps.sessionManager.getWorkspaceEditEnabled(documentId, sessionDid)) !== true) return false;
    if (workspace) recheckChainInBackground(socket);
    return true;
  }
  if (rail === "creator-agent") {
    if (!workspace) return false;
    recheckChainInBackground(socket);
    return true;
  }
  return (await deps.sessionManager.getCollabJoinEnabled(documentId, sessionDid)) === true;
}

export async function handleDocumentUpdate(
  deps: SocketHandlerDeps,
  io: AppServer,
  socket: AppSocket,
  args: DocumentUpdateArgs,
  callback: (response: AckResponse<DocumentUpdateResponseData>) => void
): Promise<void> {
  try {
    const { authService, sessionManager, mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated or session not found",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    const { data, collaborationToken } = args;
    const documentId = args.documentId || socket.data.documentId;

    if (!data) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Update data is required",
        errorCode: ErrorCode.UPDATE_DATA_MISSING,
      });
    }

    const session = await sessionManager.getRuntimeSession(documentId, socket.data.sessionDid);
    const sessionDid = session?.sessionDid;

    if (!sessionDid) {
      return callback({
        status: false,
        statusCode: 404,
        error: "Session not found",
        errorCode: ErrorCode.SESSION_NOT_FOUND,
      });
    }

    const isVerified = await authService.verifyCollaborationToken(
      collaborationToken,
      sessionDid,
      documentId
    );

    if (!isVerified) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Authentication failed",
        errorCode: ErrorCode.AUTH_TOKEN_INVALID,
      });
    }

    if (legacyPortalMigrated(socket)) {
      callback({
        status: false,
        statusCode: 409,
        error: "Workspace moved",
        errorCode: ErrorCode.WORKSPACE_MIGRATED,
      });
      closeMigratedSocket(socket);
      return;
    }

    if (needsAdmitRecheck(socket)) {
      const revoked = !(await isStillAdmitted(socket, deps));
      if (revoked) {
        // Ack the reason first, then drop the socket — the revoked actor must not
        // keep presence/read on a session they can no longer write to.
        callback({
          status: false,
          statusCode: 403,
          error: "Edit access has been revoked",
          errorCode: ErrorCode.EDIT_REVOKED,
        });
        socket.disconnect(true);
        return;
      }
    }

    const updateId = uuidv4();
    const createdAt = Date.now();

    // Persist before broadcasting: a peer must never hold an update that is absent from
    // the durable seq stream. On write failure this fails safe — nothing is fanned out.
    let update;
    try {
      update = await mongodbStore.createUpdate({
        id: updateId,
        documentId,
        data,
        updateType: "yjs_update",
        committed: false,
        commitCid: null,
        createdAt,
        sessionDid,
        ...(socket.data.agentAddress ? { agentAddress: socket.data.agentAddress } : {}),
      });
    } catch (err) {
      if (err instanceof SessionTerminatedError) {
        callback({
          status: false,
          statusCode: 409,
          error: "Session terminated",
          errorCode: ErrorCode.SESSION_TERMINATED,
        });
        return;
      }
      throw err;
    }

    const roomName = getRoomName(documentId, socket.data.sessionDid);
    socket.to(roomName).emit("/document/content_update", {
      id: updateId,
      data,
      createdAt,
      roomId: documentId,
    });

    callback({
      status: true,
      statusCode: 200,
      data: {
        id: update.id,
        documentId: update.documentId,
        data: update.data,
        updateType: update.updateType,
        commitCid: update.commitCid,
        createdAt: update.createdAt,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in document update handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export async function handleDocumentCommit(
  deps: SocketHandlerDeps,
  socket: AppSocket,
  args: DocumentCommitArgs,
  callback: (response: AckResponse<DocumentCommitResponseData>) => void
): Promise<void> {
  try {
    const { authService, sessionManager, mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated or session not found",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    if (socket.data.role !== "owner") {
      return callback({
        status: false,
        statusCode: 403,
        error: "Only owners can create commits",
        errorCode: ErrorCode.COMMIT_UNAUTHORIZED,
      });
    }
    if (socket.data.workspace && !(await isStillAdmitted(socket, deps))) {
      callback({ status: false, statusCode: 403, error: "Owner access has been revoked", errorCode: ErrorCode.EDIT_REVOKED });
      socket.disconnect(true);
      return;
    }

    const { updates, cid, ownerToken, ownerAddress, contractAddress } = args;
    const documentId = args.documentId || socket.data.documentId;

    const session = await sessionManager.getRuntimeSession(documentId, socket.data.sessionDid);
    const sessionDid = session?.sessionDid;

    if (!sessionDid) {
      return callback({
        status: false,
        statusCode: 404,
        error: "Session not found",
        errorCode: ErrorCode.SESSION_NOT_FOUND,
      });
    }

    if (!updates || !Array.isArray(updates) || !cid) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Updates array and CID are required",
        errorCode: ErrorCode.COMMIT_MISSING_DATA,
      });
    }

    if (!validateHexAddress(contractAddress, "contractAddress") ||
      !validateHexAddress(ownerAddress, "ownerAddress")) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Invalid contract address or owner address format",
        errorCode: ErrorCode.INVALID_ADDRESS,
      });
    }

    const isVerified = await authService.verifyOwnerToken(
      ownerToken,
      contractAddress,
      ownerAddress
    );

    if (!isVerified) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Authentication failed",
        errorCode: ErrorCode.AUTH_TOKEN_INVALID,
      });
    }

    // Create commit record
    const commit = await mongodbStore.createCommit({
      id: uuidv4(),
      documentId,
      cid,
      updates,
      createdAt: Date.now(),
      sessionDid,
      appType: socket.data.appType,
    });

    callback({
      status: true,
      statusCode: 200,
      data: {
        cid: commit.cid,
        createdAt: commit.createdAt,
        documentId: commit.documentId,
        updates: commit.updates,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in document commit handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export async function handleCommitHistory(
  deps: SocketHandlerDeps,
  socket: AppSocket,
  args: CommitHistoryArgs,
  callback: (response: AckResponse<{ history: DocumentCommit[]; total: number }>) => void
): Promise<void> {
  try {
    const { mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    const documentId = args.documentId || socket.data.documentId;
    const { offset = 0, limit = 10, sort = "desc" } = args;

    const filterParams = { documentId, sessionDid: socket.data.sessionDid };
    const [commits, total] = await Promise.all([
      mongodbStore.getCommitsByDocument(filterParams, { offset, limit, sort }),
      mongodbStore.countCommitsByDocument(filterParams),
    ]);

    callback({
      status: true,
      statusCode: 200,
      data: {
        history: commits,
        total,
      },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in commit history handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export async function handleUpdateHistory(
  deps: SocketHandlerDeps,
  socket: AppSocket,
  args: UpdateHistoryArgs,
  callback: (response: AckResponse<UpdateHistoryResponseData>) => void
): Promise<void> {
  try {
    const { mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    const documentId = args.documentId || socket.data.documentId;
    const { snapshot, updates, nextSeq, hasMore } = await mongodbStore.getHydrationRange(
      documentId,
      socket.data.sessionDid,
      { sinceSeq: args.sinceSeq }
    );
    const history = snapshot ? [snapshot, ...updates] : updates;

    callback({
      status: true,
      statusCode: 200,
      data: { history, total: history.length, snapshot, nextSeq, hasMore },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in update history handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export async function handleSnapshot(
  deps: SocketHandlerDeps,
  socket: AppSocket,
  args: SnapshotArgs,
  callback: (response: AckResponse<{ id: string; seq: number }>) => void
): Promise<void> {
  try {
    const { authService, sessionManager, mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    // Any admitted editor may author a compacting snapshot, not just the owner: an editor
    // can already rewrite the full content through ordinary updates, so authorship grants
    // no new power — and it is what keeps an owner-absent document's log bounded. Same
    // per-op revocation check as the update path.
    if (needsAdmitRecheck(socket)) {
      const revoked = !(await isStillAdmitted(socket, deps));
      if (revoked) {
        return callback({
          status: false,
          statusCode: 403,
          error: "Edit access has been revoked",
          errorCode: ErrorCode.EDIT_REVOKED,
        });
      }
    }

    const { data, collaborationToken, publishedMarker, floorSeq } = args;
    const documentId = args.documentId || socket.data.documentId;

    if (!data) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Snapshot data is required",
        errorCode: ErrorCode.UPDATE_DATA_MISSING,
      });
    }

    // floorSeq is load-bearing for gapless hydration (§3.7): the tail is served as
    // seq > floorSeq. A snapshot without a proven floor would let the server serve
    // seq > snapshot.seq and silently orphan a concurrent writer's update, so reject it.
    if (typeof floorSeq !== "number" || !Number.isInteger(floorSeq) || floorSeq < 0) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Snapshot floorSeq (non-negative integer) is required",
        errorCode: ErrorCode.UPDATE_DATA_MISSING,
      });
    }

    const session = await sessionManager.getRuntimeSession(documentId, socket.data.sessionDid);
    const sessionDid = session?.sessionDid;

    if (!sessionDid) {
      return callback({
        status: false,
        statusCode: 404,
        error: "Session not found",
        errorCode: ErrorCode.SESSION_NOT_FOUND,
      });
    }

    const isVerified = await authService.verifyCollaborationToken(
      collaborationToken,
      sessionDid,
      documentId
    );

    if (!isVerified) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Authentication failed",
        errorCode: ErrorCode.AUTH_TOKEN_INVALID,
      });
    }

    // floorSeq is client-supplied and derived from served rows, so it can never legitimately
    // exceed the document's seq counter. A floor ahead of the counter would hide every update
    // row up to it from hydration — reject rather than store a hiding floor.
    const currentSeq = await mongodbStore.getCurrentSeq(documentId);
    if (floorSeq > currentSeq) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Snapshot floorSeq is ahead of the document's update log",
        errorCode: ErrorCode.UPDATE_DATA_MISSING,
      });
    }

    const snapshot = await mongodbStore.createSnapshot({
      id: uuidv4(),
      documentId,
      data,
      updateType: "snapshot",
      committed: false,
      commitCid: null,
      createdAt: Date.now(),
      sessionDid,
      appType: socket.data.appType,
      publishedMarker: publishedMarker ?? null,
      floorSeq,
    });

    callback({
      status: true,
      statusCode: 200,
      data: { id: snapshot.id, seq: snapshot.seq! },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in snapshot handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

// fileKeyEpoch is a client-asserted rotation counter (0 until a private narrow rotates the
// fileKey). The mirror read returns the highest epoch, so an out-of-range value would shadow
// every legitimate write; bound it generously here, at the trust boundary.
const MAX_FILE_KEY_EPOCH = 1_000_000;

export async function handleMirrorSnapshot(
  deps: SocketHandlerDeps,
  socket: AppSocket,
  args: MirrorSnapshotArgs,
  callback: (response: AckResponse<{ ok: true }>) => void
): Promise<void> {
  try {
    const { sessionManager, mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({ status: false, statusCode: 401, error: "Not authenticated", errorCode: ErrorCode.NOT_AUTHENTICATED });
    }
    // Any admitted editor may author the mirror: the owner, or a rail-admitted non-owner
    // editor (socket.data.rail set at JOIN). Viewers never socket-connect (load-on-open).
    if (socket.data.role !== "owner" && !socket.data.rail) {
      return callback({ status: false, statusCode: 403, error: "Not an editor", errorCode: ErrorCode.COMMIT_UNAUTHORIZED });
    }
    // Live per-actor re-check: a demoted editor holding a stale socket must not author a mirror.
    if ((socket.data.role !== "owner" || socket.data.workspace) && !(await isStillAdmitted(socket, deps))) {
      callback({ status: false, statusCode: 403, error: "Edit access has been revoked", errorCode: ErrorCode.EDIT_REVOKED });
      socket.disconnect(true);
      return;
    }

    const { data, fileKeyEpoch } = args;
    const documentId = args.documentId || socket.data.documentId;
    if (!data || !Number.isSafeInteger(fileKeyEpoch) || fileKeyEpoch < 0 || fileKeyEpoch > MAX_FILE_KEY_EPOCH) {
      return callback({ status: false, statusCode: 400, error: "Mirror data and an in-range non-negative integer fileKeyEpoch are required", errorCode: ErrorCode.UPDATE_DATA_MISSING });
    }

    const session = await sessionManager.getRuntimeSession(documentId, socket.data.sessionDid);
    if (!session) {
      return callback({ status: false, statusCode: 404, error: "Session not found", errorCode: ErrorCode.SESSION_NOT_FOUND });
    }

    await mongodbStore.upsertMirrorSnapshot({
      documentId,
      data,
      fileKeyEpoch,
      sessionDid: session.sessionDid,
      createdAt: Date.now(),
    });

    callback({ status: true, statusCode: 200, data: { ok: true } });
  } catch (error) {
    logger.error({ err: error }, "Error in mirror snapshot handler");
    callback({ status: false, statusCode: 500, error: "Internal server error", errorCode: ErrorCode.INTERNAL_ERROR });
  }
}

export async function handleSetDocumentMeta(
  deps: SocketHandlerDeps,
  socket: AppSocket,
  args: DocumentMetaArgs,
  callback: (response: AckResponse<{ ok: true }>) => void
): Promise<void> {
  try {
    const { sessionManager, mongodbStore } = deps;
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    if (socket.data.role !== "owner") {
      return callback({
        status: false,
        statusCode: 403,
        error: "Only owners can write document metadata",
        errorCode: ErrorCode.COMMIT_UNAUTHORIZED,
      });
    }
    if (socket.data.workspace && !(await isStillAdmitted(socket, deps))) {
      callback({ status: false, statusCode: 403, error: "Owner access has been revoked", errorCode: ErrorCode.EDIT_REVOKED });
      socket.disconnect(true);
      return;
    }

    const documentId = args.documentId || socket.data.documentId;
    const session = await sessionManager.getRuntimeSession(documentId, socket.data.sessionDid);

    if (!session) {
      return callback({
        status: false,
        statusCode: 404,
        error: "Session not found",
        errorCode: ErrorCode.SESSION_NOT_FOUND,
      });
    }

    await mongodbStore.upsertDocumentMeta({
      documentId,
      sessionDid: session.sessionDid,
      ownerDid: session.ownerDid ?? null,
      ownerIdentityDid: session.ownerIdentityDid ?? null,
      portalAddress: session.portalAddress ?? null,
      ddocId: acceptedDdocId(documentId, args.ddocId),
      appType: socket.data.appType,
      editLock: args.editLock,
      title: args.title,
      // A row first written here is flagged only when it pins this owner's own contract DID, with this owner's address.
      contractPinned: socket.data.workspace !== undefined && session.ownerDid === socket.data.workspace.did,
      ownerAddress: socket.data.workspace?.address,
    });

    const roomName = getRoomName(documentId, socket.data.sessionDid);
    socket.to(roomName).emit("/document/meta_update", {
      roomId: documentId,
      title: args.title,
    });

    callback({
      status: true,
      statusCode: 200,
      data: { ok: true },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in set-document-meta handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export async function handlePeersList(
  io: AppServer,
  socket: AppSocket,
  args: PeersListArgs,
  callback: (response: AckResponse<{ peers: string[] }>) => void
): Promise<void> {
  try {
    if (!requireAuth(socket)) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Not authenticated or session not found",
        errorCode: ErrorCode.NOT_AUTHENTICATED,
      });
    }

    const documentId = args.documentId || socket.data.documentId;

    const roomName = getRoomName(documentId, socket.data.sessionDid);
    const sockets = await io.in(roomName).fetchSockets();
    const peers = sockets.map((s) => s.id);

    callback({
      status: true,
      statusCode: 200,
      data: { peers },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in peers list handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export async function handleAwareness(
  deps: SocketHandlerDeps,
  io: AppServer,
  socket: AppSocket,
  args: AwarenessArgs,
): Promise<void> {
  try {
    if (!requireAuth(socket)) {
      return;
    }

    const documentId = args.documentId || socket.data.documentId;
    const { data } = args;

    // Broadcast awareness update to room, excluding sender
    const roomName = getRoomName(documentId, socket.data.sessionDid);
    const awarenessPayload = { data, roomId: documentId };
    socket.to(roomName).emit("/document/awareness_update", awarenessPayload);

    // Post-broadcast, fire-and-forget: catches revoked-but-idle (reading, cursor-moving)
    // actors that never hit the write chokepoints. Kicks are per-actor/rail-off only.
    if (needsAdmitRecheck(socket)) {
      const now = Date.now();
      if (now - (socket.data.lastAdmitRecheckAt ?? 0) >= ADMIT_RECHECK_INTERVAL_MS) {
        socket.data.lastAdmitRecheckAt = now;
        void isStillAdmitted(socket, deps)
          .then((ok) => {
            if (!ok) socket.disconnect(true);
          })
          .catch(() => undefined);
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Error in awareness handler");
  }
}

export async function handleTerminateSession(
  deps: SocketHandlerDeps,
  io: AppServer,
  socket: AppSocket,
  args: TerminateSessionArgs,
  callback: (response: AckResponse<{ message: string }>) => void
): Promise<void> {
  try {
    const { authService, sessionManager } = deps;
    const { documentId, sessionDid, ownerToken, ownerAddress, contractAddress } = args;

    logger.info({ documentId }, "TERMINATING SESSION");

    if (!sessionDid) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Session DID is required",
        errorCode: ErrorCode.SESSION_DID_MISSING,
      });
    }

    const session = await sessionManager.getSession(documentId, sessionDid);
    if (!session) {
      return callback({
        status: false,
        statusCode: 404,
        error: "Session not found",
        errorCode: ErrorCode.SESSION_NOT_FOUND,
      });
    }

    if (!validateHexAddress(contractAddress, "contractAddress") ||
      !validateHexAddress(ownerAddress, "ownerAddress")) {
      return callback({
        status: false,
        statusCode: 400,
        error: "Invalid contract address or owner address format",
        errorCode: ErrorCode.INVALID_ADDRESS,
      });
    }

    // A token that fails locally causes no chain read.
    if (collaboratorModeOn() && !(await authService.isLocallyValid(ownerToken))) {
      return callback({
        status: false,
        statusCode: 401,
        error: "Unauthorized",
        errorCode: ErrorCode.AUTH_TOKEN_INVALID,
      });
    }

    // A Collaborator room: only its owner per the contract, read fresh; no heal, no shared DID.
    const room = session.portalAddress
      ? await getCollaboratorRoom(documentId, session.portalAddress, null, { fresh: true })
      : null;
    if (room) {
      if (!(await authService.verifyRoomOwnerToken(room, ownerToken, ownerAddress))) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Unauthorized",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }
    } else {
      const ownerDid = await authService.verifyOwnerToken(
        ownerToken,
        contractAddress,
        ownerAddress
      );

      if (
        ownerDid &&
        session.portalAddress &&
        contractAddress &&
        session.portalAddress.toLowerCase() === String(contractAddress).toLowerCase() &&
        ownerDid !== session.ownerDid
      ) {
        await sessionManager.updateSessionOwnerDid(documentId, session.sessionDid, ownerDid);
        session.ownerDid = ownerDid;
      }

      if (ownerDid !== session.ownerDid) {
        return callback({
          status: false,
          statusCode: 401,
          error: "Unauthorized",
          errorCode: ErrorCode.AUTH_TOKEN_INVALID,
        });
      }
    }

    const roomName = getRoomName(documentId, session.sessionDid);

    // 1. Capture all sockets in room before any mutations
    const socketsInRoom = await io.in(roomName).fetchSockets();

    // 2. Broadcast termination to all in room (excluding sender)
    const terminatePayload = { roomId: documentId };
    socket.to(roomName).emit("/session/terminated", terminatePayload);

    // 3. Deauth and force-leave all sockets (blocks new handlers)
    for (const s of socketsInRoom) {
      s.data.authenticated = false;
      s.leave(roomName);
    }

    // 4. Deactivate session in memory (prevents new handlers from finding it)
    await sessionManager.deactivateSession(documentId, session.sessionDid);

    // 5. Clean up DB
    await sessionManager.terminateSession(documentId, session.sessionDid);

    callback({
      status: true,
      statusCode: 200,
      data: { message: "Session terminated" },
    });
  } catch (error) {
    logger.error({ err: error }, "Error in terminate session handler");
    callback({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  }
}

export function handleEpochLoaded(
  socket: AppSocket,
  args: EpochLoadedArgs,
  callback: (r: AckResponse<{ ok: true }>) => void
): void {
  if (!requireAuth(socket)) {
    return callback({
      status: false,
      statusCode: 401,
      error: "Not authenticated or session not found",
      errorCode: ErrorCode.NOT_AUTHENTICATED,
    });
  }
  rotationCoordinator.recordAck(args.documentId || socket.data.documentId, socket.id);
  callback({ status: true, statusCode: 200, data: { ok: true } });
}

export async function handleDisconnecting(
  deps: SocketHandlerDeps,
  io: AppServer,
  socket: AppSocket
): Promise<void> {
  try {
    const { sessionManager } = deps;
    if (!socket.data.authenticated || !socket.data.documentId || !socket.data.sessionDid) {
      return;
    }

    const roomName = getRoomName(socket.data.documentId, socket.data.sessionDid);

    // Broadcast departure BEFORE leaving rooms
    // (socket is still in its rooms during "disconnecting" event)
    const departurePayload = {
      action: "user_left" as const,
      user: { role: socket.data.role },
      roomId: socket.data.documentId,
    };
    socket.to(roomName).emit("/room/membership_change", departurePayload);

    // Remove from session tracking (handles deactivation if last client)
    await sessionManager.removeClientFromSession(
      socket.data.documentId,
      socket.data.sessionDid,
      socket.id
    );

    await ratchetWireFormatAfterLeave(deps, io, socket, roomName);
  } catch (error) {
    logger.error({ err: error }, `Error during disconnection cleanup for ${socket.id}`);
  }
}

// The leaving socket may have been the last one holding the room at ECIES. If everyone
// still connected can read XChaCha, lock now and tell them, so a long-lived session
// ratchets without waiting for a reconnect.
async function ratchetWireFormatAfterLeave(
  deps: SocketHandlerDeps,
  io: AppServer,
  socket: AppSocket,
  roomName: string
): Promise<void> {
  if (isDraining()) return;
  if (config.wireFormat.target !== "xchacha") return;
  const documentId = socket.data.documentId;
  if ((await deps.mongodbStore.getWireFormat(documentId)) === "xchacha") return;
  // "disconnecting" fires while the socket is still in its rooms; exclude it.
  const remaining = (await io.in(roomName).fetchSockets()).filter((s) => s.id !== socket.id);
  if (remaining.length === 0) return;
  if (!remaining.every((s) => supportsXChaCha(s.data.wireFormats ?? ["ecies"]))) return;
  const took = await deps.mongodbStore.lockWireFormat(documentId);
  let kicked = 0;
  try {
    kicked = await kickNonCapableSockets(io, roomName, socket.id);
  } catch (err) {
    logger.error({ err, documentId, trigger: "disconnect" }, "wire-format-sweep-failed");
  }
  logger.info({ documentId, trigger: "disconnect", took, kicked }, "wire-format-lock");
  io.to(roomName).emit("/document/wire_format", { roomId: documentId, wireFormat: "xchacha" });
}
