import * as ucans from "@ucans/ucans";
import { getIdentitySigningDid, getOwnerDid, refreshOwnerDid } from "../utils/contract";
import {
  collaboratorModeOn,
  getCollaboratorProxy,
  getCollaboratorRoom,
  isRoomOwner,
  markNoProxyAuthenticated,
  readCollaboratorAccount,
  readPortalOwner,
} from "../utils/collaborator";
import type { CollaboratorRoom } from "../types/index";
import { Hex, isAddress } from "viem";
import NodeCache from "node-cache";
import { config } from "../config";
import { logger } from "./logger";

export interface WorkspaceCaller {
  did: string;
  kind: "member" | "agent" | "portalOwner";
}

/** A chain or store read needed to authenticate failed: the answer is "try again", never "no". */
export class AuthUnavailableError extends Error {}

const orUnavailable = <T>(read: Promise<T>): Promise<T> =>
  read.catch((err: unknown) => {
    throw err instanceof AuthUnavailableError ? err : new AuthUnavailableError("authentication read failed", { cause: err });
  });

export class AuthService {
  private serverDid: string;
  private gateDid?: string;
  private collaborationTokenCache = new NodeCache({ stdTTL: 60 });
  // Rate-limits the mismatch-triggered fresh chain read so garbage tokens
  // can't hammer the RPC.
  private ownerDidRecheckMemo = new NodeCache({ stdTTL: 10 });

  constructor(serverDid: string, gateDid?: string) {
    this.serverDid = serverDid;
    this.gateDid = gateDid;
  }

  getServerDid(): string {
    return this.serverDid;
  }

  /** Throws AuthUnavailableError when a Collaborator read failed. */
  async verifyOwnerToken(token: string, contractAddress: Hex, collaboratorAddress: Hex) {
    try {
      // A Collaborator Portal never takes the shared-DID path below, and reads fresh.
      const proxy = await orUnavailable(getCollaboratorProxy(contractAddress));
      if (proxy) {
        const caller = await this.verifyWorkspaceToken(token, contractAddress, proxy, collaboratorAddress, {
          fresh: true,
        });
        return caller?.did ?? null;
      }
      const cachedDid = await getOwnerDid(contractAddress, collaboratorAddress);
      if (this.isDid(cachedDid) && (await this.ucanVerifiesAgainstOwner(token, contractAddress, cachedDid))) {
        markNoProxyAuthenticated(contractAddress);
        return cachedDid;
      }
      // The cached DID may predate a workspace rotation (member removal
      // re-registers the collab DID) — one rate-limited fresh chain read,
      // then a single re-verify.
      const memoKey = `recheck-${contractAddress}-${collaboratorAddress}`;
      if (this.ownerDidRecheckMemo.get(memoKey)) return null;
      this.ownerDidRecheckMemo.set(memoKey, true);
      const freshDid = await refreshOwnerDid(contractAddress, collaboratorAddress);
      if (!this.isDid(freshDid) || freshDid === cachedDid) return null;
      if (!(await this.ucanVerifiesAgainstOwner(token, contractAddress, freshDid))) return null;
      markNoProxyAuthenticated(contractAddress);
      return freshDid;
    } catch (error) {
      if (error instanceof AuthUnavailableError) throw error;
      logger.error({ err: error }, "UCAN verification error");
      return null;
    }
  }

  private isDid(value: unknown): value is string {
    // Reject anything that isn't a DID string before it reaches ucans.verify
    // (which throws a TypeError on a malformed rootIssuer instead of failing
    // the verification) — an unregistered or mis-decoded collaborator must
    // 401 cleanly.
    return typeof value === "string" && value.startsWith("did:");
  }

  /** A live member or active agent whose address records the signing DID, or the Portal owner. Never the shared DID. A failed read throws AuthUnavailableError. */
  async verifyWorkspaceToken(
    token: string,
    portal: Hex,
    proxy: Hex,
    address: string,
    opts: { fresh?: boolean } = {}
  ): Promise<WorkspaceCaller | null> {
    if (address.toLowerCase() === proxy.toLowerCase()) return null;
    const did = this.claimedIssuer(token);
    if (!this.isDid(did)) return null;
    if (!(await this.ucanVerifiesAgainstOwner(token, portal, did))) return null;
    const account = await orUnavailable(readCollaboratorAccount(proxy, address, opts));
    if (account.did === did) {
      if (account.member) return { did, kind: "member" };
      if (account.agent?.active) return { did, kind: "agent" };
    }
    // Only the Portal's own owner address counts, read fresh; its key is read only on a match.
    const owner = await orUnavailable(readPortalOwner(portal, { fresh: true, address }));
    if (!owner || owner.address.toLowerCase() !== address.toLowerCase() || owner.did !== did) return null;
    return { did, kind: "portalOwner" };
  }

  /** A Collaborator room's owner, read fresh: never an agent, never the shared DID. A failed read throws AuthUnavailableError. */
  async verifyRoomOwnerToken(room: CollaboratorRoom, ownerToken?: string, ownerAddress?: string): Promise<boolean> {
    if (!ownerToken || !ownerAddress || !isAddress(ownerAddress)) return false;
    try {
      const caller = await this.verifyWorkspaceToken(ownerToken, room.portal, room.proxy, ownerAddress, { fresh: true });
      if (caller === null || caller.kind === "agent") return false;
      return await orUnavailable(
        isRoomOwner(
          room,
          { did: caller.did, address: ownerAddress },
          { fresh: true, portalOwner: caller.kind === "portalOwner" }
        )
      );
    } catch (error) {
      logger.warn({ err: error, portal: room.portal, onChainName: room.onChainName }, "Collaborator owner check failed");
      if (error instanceof AuthUnavailableError) throw error;
      return false;
    }
  }

  /** Signature, time bounds and audience only, with no chain read. */
  async isLocallyValid(token: unknown): Promise<boolean> {
    if (typeof token !== "string" || !token) return false;
    try {
      return (await ucans.validate(token)).payload.aud === this.serverDid;
    } catch {
      return false;
    }
  }

  // The token's own issuer. A delegated token names someone else as root, so it fails the verify.
  private claimedIssuer(token: string): string | null {
    try {
      return ucans.parse(token).payload.iss;
    } catch {
      return null;
    }
  }

  private async ucanVerifiesAgainstOwner(token: string, contractAddress: Hex, rootIssuer: string): Promise<boolean> {
    const result = await ucans.verify(token, {
      audience: this.serverDid,
      requiredCapabilities: [
        {
          capability: {
            with: { scheme: "storage", hierPart: contractAddress.toLowerCase() },
            can: { namespace: "collaboration", segments: ["CREATE"] },
          },
          rootIssuer,
        },
      ],
    });
    return result.ok;
  }

  async verifyCollaborationToken(token: string, sessionDid: string, documentId: string) {
    const cacheKey = `${token}:${sessionDid}:${documentId}`;
    const cachedResult = this.collaborationTokenCache.get<boolean>(cacheKey);
    if (cachedResult !== undefined) {
      return cachedResult;
    }

    try {
      const result = await ucans.verify(token, {
        audience: this.serverDid,

        requiredCapabilities: [
          {
            capability: {
              with: { scheme: "storage", hierPart: documentId },
              can: { namespace: "collaboration", segments: ["COLLABORATE"] },
            },
            rootIssuer: sessionDid,
          },
        ],
      });

      if (result.ok) {
        this.collaborationTokenCache.set(cacheKey, true);
      }
      return result.ok;
    } catch (error) {
      logger.error({ err: error }, "UCAN verification error");
      return false;
    }
  }

  /**
   * Verify a gate-minted edit-admission UCAN, rooted at the pinned gate DID. Returns the
   * signed `editHandle` fact, or null. It comes from the token, never a client arg.
   */
  async verifyEditUcan(
    token: string,
    documentId: string
  ): Promise<{ kind: "actor"; editHandle: string; epoch: number } | null> {
    if (!this.gateDid) return null; // GP editing disabled until GATE_DID is pinned
    try {
      const result = await ucans.verify(token, {
        audience: this.serverDid,
        requiredCapabilities: [
          {
            capability: {
              with: { scheme: "collab", hierPart: documentId },
              can: { namespace: "collab", segments: ["EDIT"] },
            },
            rootIssuer: this.gateDid,
          },
        ],
      });
      if (!result.ok) return null;

      const parsed = await ucans.validate(token);
      const fact = ((parsed.payload.fct ?? [])[0] ?? {}) as {
        docId?: string;
        editHandle?: string;
        epoch?: number;
      };
      if (fact.docId !== documentId) return null;
      if (typeof fact.editHandle === "string") {
        return { kind: "actor", editHandle: fact.editHandle, epoch: typeof fact.epoch === "number" ? fact.epoch : 0 };
      }
      return null;
    } catch (error) {
      logger.error({ err: error }, "Edit UCAN verification error");
      return null;
    }
  }

  // `hierPart` is the UCAN capability scope the token must be signed for: a documentId for
  // per-document owner-ops, or a portalAddress for the list-my-documents discovery route.
  async verifyIdentityToken(token: string, hierPart: string): Promise<string | null> {
    try {
      // Peek the signed fact (validate checks the token's own signature, not rootIssuer).
      const parsed = await ucans.validate(token);
      const fact = ((parsed.payload.fct ?? [])[0] ?? {}) as { identityContractAddress?: string };
      const addr = fact.identityContractAddress;
      if (!addr || !addr.startsWith("0x")) return null; // fail closed: no signed address

      // The on-chain read is the anchor — do NOT trust the token's iss directly.
      const signingDid = await getIdentitySigningDid(addr as Hex);
      if (!signingDid) return null;

      const result = await ucans.verify(token, {
        audience: this.serverDid,
        requiredCapabilities: [
          {
            capability: {
              with: { scheme: "storage", hierPart },
              can: { namespace: "collaboration", segments: ["OWN"] },
            },
            rootIssuer: signingDid,
          },
        ],
      });
      return result.ok ? signingDid : null;
    } catch (error) {
      logger.error({ err: error }, "Identity token verification error");
      return null;
    }
  }

  /** Throws AuthUnavailableError when a Collaborator read failed. */
  async verifyOwnerOp(params: {
    ddocId: string;
    boundOwnerIdentityDid: string | null;
    boundOwnerDid: string | null;
    identityToken?: string;
    ownerToken?: string;
    ownerAddress?: Hex;
    portalAddress?: Hex;
    roomPortal?: string | null;
  }): Promise<boolean> {
    if (params.roomPortal) {
      // A request with no locally valid token causes no chain read.
      if (
        collaboratorModeOn() &&
        !(await this.isLocallyValid(params.ownerToken)) &&
        !(await this.isLocallyValid(params.identityToken))
      ) {
        return false;
      }
      let room: CollaboratorRoom | null;
      try {
        room = await getCollaboratorRoom(params.ddocId, params.roomPortal, null, { fresh: true });
      } catch (error) {
        logger.warn({ err: error, documentId: params.ddocId }, "Collaborator room lookup failed");
        throw new AuthUnavailableError("Collaborator room lookup failed", { cause: error });
      }
      // In a Collaborator room the identity binding is not an owner credential.
      if (room) return this.verifyRoomOwnerToken(room, params.ownerToken, params.ownerAddress);
    }

    // Path 1 — bound identity (creator). The `=== boundOwnerIdentityDid` compare is MANDATORY.
    if (params.identityToken && params.boundOwnerIdentityDid) {
      const signingDid = await this.verifyIdentityToken(params.identityToken, params.ddocId);
      if (signingDid && signingDid === params.boundOwnerIdentityDid) return true;
    }

    // Path 2 — portal owner-of-record (team creator-left fallback): ⚠ DEFERRED in v1, NOT authorized here.
    // The only portal proof available today is verifyOwnerToken → getOwnerDid → `collaboratorKeys`, which
    // for a TEAM/workspace portal returns the SHARED `workspaceCollabDid` — and EVERY member holds its
    // secret (`workspaceCollabSecret`, distributed in the invite payload). So any member could satisfy
    // `== boundOwnerDid`, reopening H2/B5 for teams (code-verified 2026-07-08:
    // mint-team-portal.ts:219-246, buildJoinerSlice.ts:149-156, keystore/helpers.ts:137-138). A correct
    // portal-owner proof must pin `portal.owner()` (the ASA Safe, ERC-1271-capable) via an owner-signed
    // message — net-new client + server work. Until then owner-ops authorize on the (per-creator-distinct,
    // unforgeable) IDENTITY proof ONLY; a team doc whose creator has left cannot be owner-op'd in v1.

    return false;
  }
}

export const authService = new AuthService(
  process.env.SERVER_DID || "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
  config.gate.did
);
