import { describe, it, expect, vi, beforeEach } from "vitest";
import * as ucans from "@ucans/ucans";

vi.mock("@ucans/ucans", () => ({ parse: vi.fn(), verify: vi.fn(), validate: vi.fn() }));
vi.mock("../../utils/contract", () => ({
  getIdentitySigningDid: vi.fn(),
  getOwnerDid: vi.fn(),
  refreshOwnerDid: vi.fn(),
}));
vi.mock("../../utils/collaborator", () => ({
  collaboratorModeOn: vi.fn(),
  getCollaboratorProxy: vi.fn(),
  getCollaboratorRoom: vi.fn(),
  isRoomOwner: vi.fn(),
  markNoProxyAuthenticated: vi.fn(),
  readCollaboratorAccount: vi.fn(),
  readPortalOwner: vi.fn(),
}));

import { AuthService, AuthUnavailableError } from "../../services/auth";
import { getIdentitySigningDid, getOwnerDid, refreshOwnerDid } from "../../utils/contract";
import {
  collaboratorModeOn,
  getCollaboratorProxy,
  getCollaboratorRoom,
  isRoomOwner,
  markNoProxyAuthenticated,
  readCollaboratorAccount,
  readPortalOwner,
} from "../../utils/collaborator";

const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
const PORTAL = "0x1A592FAf20Dd976fcbb5Fc829d504F2bfbE87E3B" as const;
const PROXY = "0x0000000000000000000000000000000000000Bb1" as const;
const MEMBER = "0x0000000000000000000000000000000000000a11" as const;
const AGENT = "0x0000000000000000000000000000000000000a22" as const;
const ADMIN_SA = "0x0000000000000000000000000000000000000A33" as const;
const ZERO = "0x0000000000000000000000000000000000000000";
const DID = "did:key:zCaller";
const NO_AGENT = { member: ZERO, canWrite: false, active: false };
const MEMBER_ACCOUNT = { did: DID, member: true, agent: null };
const SUSPENDED_ACCOUNT = { did: DID, member: false, agent: NO_AGENT };
const NO_ACCOUNT = { did: "", member: false, agent: NO_AGENT };

beforeEach(() => {
  vi.resetAllMocks();
  asMock(ucans.parse).mockReturnValue({ payload: { iss: DID } });
  asMock(ucans.verify).mockResolvedValue({ ok: true });
  asMock(ucans.validate).mockResolvedValue({ payload: { aud: "did:server" } });
  asMock(collaboratorModeOn).mockReturnValue(true);
  asMock(getOwnerDid).mockResolvedValue("");
  asMock(refreshOwnerDid).mockResolvedValue("");
  asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: "did:key:zPortalOwner" });
});

describe("verifyWorkspaceToken", () => {
  const auth = new AuthService("did:server");

  it("accepts a member's own active DID with the member's address", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(MEMBER_ACCOUNT);
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toEqual({ did: DID, kind: "member" });
    expect(ucans.verify).toHaveBeenCalledWith(
      "tok",
      expect.objectContaining({
        requiredCapabilities: [
          expect.objectContaining({
            capability: expect.objectContaining({ with: { scheme: "storage", hierPart: PORTAL.toLowerCase() } }),
            rootIssuer: DID,
          }),
        ],
      })
    );
  });

  it("accepts an agent's DID only with the agent's address", async () => {
    asMock(readCollaboratorAccount).mockImplementation(async (_proxy: string, address: string) =>
      address === AGENT
        ? { did: DID, member: false, agent: { member: MEMBER, canWrite: true, active: true } }
        : { did: "did:key:zMemberOwn", member: true, agent: null }
    );
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, AGENT)).resolves.toEqual({ did: DID, kind: "agent" });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
    expect(readCollaboratorAccount).toHaveBeenCalledWith(PROXY, MEMBER, {});
  });

  it("refuses the proxy's own address (the shared DID) before any read", async () => {
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, PROXY)).resolves.toBeNull();
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
    expect(getOwnerDid).not.toHaveBeenCalled();
  });

  it("refuses a suspended member", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(SUSPENDED_ACCOUNT);
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
  });

  it("makes no chain read for a token that fails verification", async () => {
    asMock(ucans.verify).mockResolvedValue({ ok: false });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
  });

  it("accepts the Portal owner's DID from the AdminSA, read fresh on the Collaborator path", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(NO_ACCOUNT);
    asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: DID });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, ADMIN_SA.toLowerCase())).resolves.toEqual({
      did: DID,
      kind: "portalOwner",
    });
    expect(readPortalOwner).toHaveBeenCalledWith(PORTAL, { fresh: true, address: ADMIN_SA.toLowerCase() });
    expect(refreshOwnerDid).not.toHaveBeenCalled();
  });

  it("refuses a non-owner address even when the owner's DID is the token's", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(NO_ACCOUNT);
    asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: DID });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
    expect(readPortalOwner).toHaveBeenCalledWith(PORTAL, { fresh: true, address: MEMBER });
  });

  it("refuses when the owner read finds another owner address", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(NO_ACCOUNT);
    asMock(readPortalOwner).mockResolvedValue(null);
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
  });

  it("refuses the owner's address with a DID that isn't the owner's", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(NO_ACCOUNT);
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, ADMIN_SA)).resolves.toBeNull();
  });

  it("answers unavailable, never allowed, when the Portal owner can't be read", async () => {
    asMock(readCollaboratorAccount).mockResolvedValue(NO_ACCOUNT);
    asMock(readPortalOwner).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, ADMIN_SA)).rejects.toBeInstanceOf(AuthUnavailableError);
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    await expect(auth.verifyOwnerToken("tok", PORTAL, ADMIN_SA)).rejects.toBeInstanceOf(AuthUnavailableError);
    const room = { proxy: PROXY, portal: PORTAL, onChainName: "doc-1", creatorDid: DID };
    await expect(auth.verifyRoomOwnerToken(room, "tok", ADMIN_SA.toLowerCase())).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(isRoomOwner).not.toHaveBeenCalled();
  });

  it("answers unavailable, never allowed, when the caller's account can't be read", async () => {
    asMock(readCollaboratorAccount).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(readPortalOwner).not.toHaveBeenCalled();
  });
});

describe("verifyOwnerToken on a Collaborator Portal", () => {
  const auth = new AuthService("did:server");

  it("reads the caller's account fresh", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    asMock(readCollaboratorAccount).mockResolvedValue(MEMBER_ACCOUNT);
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBe(DID);
    expect(readCollaboratorAccount).toHaveBeenCalledWith(PROXY, MEMBER, { fresh: true });
  });

  it("answers unavailable when the caller's account can't be read, without falling back to collaboratorKeys", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    asMock(readCollaboratorAccount).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(getOwnerDid).not.toHaveBeenCalled();
    expect(refreshOwnerDid).not.toHaveBeenCalled();
  });

  it("makes no Collaborator chain read for a token that fails verification", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    asMock(ucans.verify).mockResolvedValue({ ok: false });
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBeNull();
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
  });

  it("answers unavailable, never allowed, when proxyOf can't be read", async () => {
    asMock(getCollaboratorProxy).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(getOwnerDid).not.toHaveBeenCalled();
    expect(markNoProxyAuthenticated).not.toHaveBeenCalled();
  });
});

describe("verifyOwnerToken on a Portal without a proxy", () => {
  const auth = new AuthService("did:server");

  it("keeps today's collaboratorKeys path", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(null);
    asMock(getOwnerDid).mockResolvedValue("did:key:zShared");
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBe("did:key:zShared");
    expect(getOwnerDid).toHaveBeenCalledWith(PORTAL, MEMBER);
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
    expect(markNoProxyAuthenticated).toHaveBeenCalledWith(PORTAL);
  });

  it("keeps a token that throws in verification a refusal, not unavailable", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(null);
    asMock(getOwnerDid).mockResolvedValue("did:key:zShared");
    asMock(ucans.verify).mockRejectedValue(new TypeError("malformed token"));
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBeNull();
  });

  it("still denies a wrong token the way it does today", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(null);
    asMock(getOwnerDid).mockResolvedValue("did:key:zShared");
    asMock(ucans.verify).mockResolvedValue({ ok: false });
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBeNull();
    expect(markNoProxyAuthenticated).not.toHaveBeenCalled();
  });

  it("arms the outage marker when the fresh DID authenticates after a stale cached one", async () => {
    const fresh = new AuthService("did:server");
    asMock(getCollaboratorProxy).mockResolvedValue(null);
    asMock(getOwnerDid).mockResolvedValue("did:key:zStale");
    asMock(refreshOwnerDid).mockResolvedValue("did:key:zRotated");
    asMock(ucans.verify).mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
    await expect(fresh.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBe("did:key:zRotated");
    expect(refreshOwnerDid).toHaveBeenCalledWith(PORTAL, MEMBER);
    expect(markNoProxyAuthenticated).toHaveBeenCalledTimes(1);
    expect(markNoProxyAuthenticated).toHaveBeenCalledWith(PORTAL);
  });
});

describe("verifyOwnerOp in a Collaborator room", () => {
  const auth = new AuthService("did:server");
  const room = { proxy: PROXY, portal: PORTAL, onChainName: "doc-1", creatorDid: DID };
  const op = { ddocId: "doc-1", boundOwnerIdentityDid: "did:key:zIdentity", boundOwnerDid: DID, roomPortal: PORTAL };

  it("ignores the identity proof", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    await expect(auth.verifyOwnerOp({ ...op, identityToken: "identity" })).resolves.toBe(false);
    expect(getIdentitySigningDid).not.toHaveBeenCalled();
  });

  it("makes no chain read when no token is locally valid", async () => {
    asMock(ucans.validate).mockRejectedValue(new Error("bad signature"));
    await expect(
      auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER, identityToken: "identity" })
    ).resolves.toBe(false);
    asMock(ucans.validate).mockResolvedValue({ payload: { aud: "did:someone-else" } });
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(false);
    expect(getCollaboratorRoom).not.toHaveBeenCalled();
    expect(getIdentitySigningDid).not.toHaveBeenCalled();
  });

  it("goes on to the room with a locally valid identity token alone", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(null);
    asMock(ucans.validate).mockImplementation(async (t: string) => {
      if (t !== "identity") throw new Error("bad signature");
      return { payload: { aud: "did:server", fct: [{ identityContractAddress: "0xabc" }] } };
    });
    asMock(getIdentitySigningDid).mockResolvedValue("did:key:zIdentity");
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "garbage", identityToken: "identity" })).resolves.toBe(true);
    expect(getCollaboratorRoom).toHaveBeenCalled();
  });

  it("skips the local check with the factory unset", async () => {
    asMock(collaboratorModeOn).mockReturnValue(false);
    asMock(getCollaboratorRoom).mockResolvedValue(null);
    await expect(auth.verifyOwnerOp(op)).resolves.toBe(false);
    expect(getCollaboratorRoom).toHaveBeenCalled();
    expect(ucans.validate).not.toHaveBeenCalled();
  });

  it("accepts the room's owner, read fresh", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(readCollaboratorAccount).mockResolvedValue(MEMBER_ACCOUNT);
    asMock(isRoomOwner).mockResolvedValue(true);
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(true);
    expect(getCollaboratorRoom).toHaveBeenCalledWith("doc-1", PORTAL, null, { fresh: true });
    expect(readCollaboratorAccount).toHaveBeenCalledWith(PROXY, MEMBER, { fresh: true });
    expect(isRoomOwner).toHaveBeenCalledWith(room, { did: DID, address: MEMBER }, { fresh: true, portalOwner: false });
  });

  it("passes a proven Portal owner through to the room-owner check", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(readCollaboratorAccount).mockResolvedValue(NO_ACCOUNT);
    asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: DID });
    asMock(isRoomOwner).mockResolvedValue(true);
    const ownerAddress = ADMIN_SA.toLowerCase() as `0x${string}`;
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress })).resolves.toBe(true);
    expect(isRoomOwner).toHaveBeenCalledWith(room, { did: DID, address: ownerAddress }, { fresh: true, portalOwner: true });
  });

  it("refuses an agent", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(readCollaboratorAccount).mockResolvedValue({
      did: DID,
      member: false,
      agent: { member: MEMBER, canWrite: true, active: true },
    });
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: AGENT })).resolves.toBe(false);
    expect(isRoomOwner).not.toHaveBeenCalled();
  });

  it("refuses an active member who is not the room's owner", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(readCollaboratorAccount).mockResolvedValue(MEMBER_ACCOUNT);
    asMock(isRoomOwner).mockResolvedValue(false);
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(false);
    expect(isRoomOwner).toHaveBeenCalledWith(room, { did: DID, address: MEMBER }, { fresh: true, portalOwner: false });
  });

  it("keeps the identity proof for a Portal without a proxy", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(null);
    asMock(ucans.validate).mockResolvedValue({
      payload: { aud: "did:server", fct: [{ identityContractAddress: "0xabc" }] },
    });
    asMock(getIdentitySigningDid).mockResolvedValue("did:key:zIdentity");
    await expect(auth.verifyOwnerOp({ ...op, identityToken: "identity" })).resolves.toBe(true);
    expect(ucans.validate).toHaveBeenCalled();
    expect(getCollaboratorRoom).toHaveBeenCalledWith("doc-1", PORTAL, null, { fresh: true });
  });

  it("refuses a suspended creator", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(readCollaboratorAccount).mockResolvedValue(SUSPENDED_ACCOUNT);
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(false);
  });

  it("answers unavailable, never allowed, when the room can't be looked up", async () => {
    asMock(getCollaboratorRoom).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
  });

  it("answers unavailable, never allowed, when the room owner read fails", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(readCollaboratorAccount).mockResolvedValue(MEMBER_ACCOUNT);
    asMock(isRoomOwner).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).rejects.toBeInstanceOf(AuthUnavailableError);
  });
});

describe("isLocallyValid", () => {
  const auth = new AuthService("did:server");

  it("accepts a token that validates and names this server as audience", async () => {
    await expect(auth.isLocallyValid("tok")).resolves.toBe(true);
  });

  it("refuses a missing token, a bad signature or expiry, and another audience, without a chain read", async () => {
    await expect(auth.isLocallyValid(undefined)).resolves.toBe(false);
    await expect(auth.isLocallyValid("")).resolves.toBe(false);
    asMock(ucans.validate).mockRejectedValueOnce(new Error("expired"));
    await expect(auth.isLocallyValid("tok")).resolves.toBe(false);
    asMock(ucans.validate).mockResolvedValueOnce({ payload: { aud: "did:someone-else" } });
    await expect(auth.isLocallyValid("tok")).resolves.toBe(false);
    expect(getCollaboratorProxy).not.toHaveBeenCalled();
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
  });
});
