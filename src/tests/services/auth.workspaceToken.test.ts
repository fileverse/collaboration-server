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
  readPortalOwner: vi.fn(),
  resolveCollaboratorDid: vi.fn(),
}));

import { AuthService } from "../../services/auth";
import { getIdentitySigningDid, getOwnerDid, refreshOwnerDid } from "../../utils/contract";
import {
  collaboratorModeOn,
  getCollaboratorProxy,
  getCollaboratorRoom,
  isRoomOwner,
  markNoProxyAuthenticated,
  readPortalOwner,
  resolveCollaboratorDid,
} from "../../utils/collaborator";

const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
const PORTAL = "0x1A592FAf20Dd976fcbb5Fc829d504F2bfbE87E3B" as const;
const PROXY = "0x0000000000000000000000000000000000000Bb1" as const;
const MEMBER = "0x0000000000000000000000000000000000000a11" as const;
const AGENT = "0x0000000000000000000000000000000000000a22" as const;
const ADMIN_SA = "0x0000000000000000000000000000000000000A33" as const;
const ZERO = "0x0000000000000000000000000000000000000000";
const DID = "did:key:zCaller";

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
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: ZERO, active: true });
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
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: AGENT, active: true });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, AGENT)).resolves.toEqual({ did: DID, kind: "agent" });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
  });

  it("refuses the proxy's own address (the shared DID) before any read", async () => {
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, PROXY)).resolves.toBeNull();
    expect(resolveCollaboratorDid).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
    expect(getOwnerDid).not.toHaveBeenCalled();
  });

  it("refuses a suspended member", async () => {
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: ZERO, active: false });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
  });

  it("makes no chain read for a token that fails verification", async () => {
    asMock(ucans.verify).mockResolvedValue({ ok: false });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
    expect(resolveCollaboratorDid).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
  });

  it("accepts the Portal owner's DID from the AdminSA, read fresh on the Collaborator path", async () => {
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: ZERO, agent: ZERO, active: false });
    asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: DID });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, ADMIN_SA.toLowerCase())).resolves.toEqual({
      did: DID,
      kind: "portalOwner",
    });
    expect(readPortalOwner).toHaveBeenCalledWith(PORTAL, { fresh: true, address: ADMIN_SA.toLowerCase() });
    expect(refreshOwnerDid).not.toHaveBeenCalled();
  });

  it("refuses a non-owner address even when the owner's DID is the token's", async () => {
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: ZERO, agent: ZERO, active: false });
    asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: DID });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
    expect(readPortalOwner).toHaveBeenCalledWith(PORTAL, { fresh: true, address: MEMBER });
  });

  it("refuses when the owner read finds another owner address", async () => {
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: ZERO, agent: ZERO, active: false });
    asMock(readPortalOwner).mockResolvedValue(null);
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, MEMBER)).resolves.toBeNull();
  });

  it("refuses the owner's address with a DID that isn't the owner's", async () => {
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: ZERO, agent: ZERO, active: false });
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, ADMIN_SA)).resolves.toBeNull();
  });

  it("denies when the Portal owner can't be read", async () => {
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: ZERO, agent: ZERO, active: false });
    asMock(readPortalOwner).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyWorkspaceToken("tok", PORTAL, PROXY, ADMIN_SA)).rejects.toThrow("rpc down");
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    await expect(auth.verifyOwnerToken("tok", PORTAL, ADMIN_SA)).resolves.toBeNull();
    const room = { proxy: PROXY, portal: PORTAL, onChainName: "doc-1", creatorDid: DID };
    await expect(auth.verifyRoomOwnerToken(room, "tok", ADMIN_SA.toLowerCase())).resolves.toBe(false);
    expect(isRoomOwner).not.toHaveBeenCalled();
  });
});

describe("verifyOwnerToken on a Collaborator Portal", () => {
  const auth = new AuthService("did:server");

  it("reads resolveDid fresh", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: ZERO, active: true });
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBe(DID);
    expect(resolveCollaboratorDid).toHaveBeenCalledWith(PROXY, DID, { fresh: true });
  });

  it("denies when resolveDid can't be read, without falling back to collaboratorKeys", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    asMock(resolveCollaboratorDid).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBeNull();
    expect(getOwnerDid).not.toHaveBeenCalled();
    expect(refreshOwnerDid).not.toHaveBeenCalled();
  });

  it("makes no Collaborator chain read for a token that fails verification", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(PROXY);
    asMock(ucans.verify).mockResolvedValue({ ok: false });
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBeNull();
    expect(resolveCollaboratorDid).not.toHaveBeenCalled();
  });

  it("denies when proxyOf can't be read", async () => {
    asMock(getCollaboratorProxy).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBeNull();
    expect(getOwnerDid).not.toHaveBeenCalled();
  });
});

describe("verifyOwnerToken on a Portal without a proxy", () => {
  const auth = new AuthService("did:server");

  it("keeps today's collaboratorKeys path", async () => {
    asMock(getCollaboratorProxy).mockResolvedValue(null);
    asMock(getOwnerDid).mockResolvedValue("did:key:zShared");
    await expect(auth.verifyOwnerToken("tok", PORTAL, MEMBER)).resolves.toBe("did:key:zShared");
    expect(getOwnerDid).toHaveBeenCalledWith(PORTAL, MEMBER);
    expect(resolveCollaboratorDid).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
    expect(markNoProxyAuthenticated).toHaveBeenCalledWith(PORTAL);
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
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: ZERO, active: true });
    asMock(isRoomOwner).mockResolvedValue(true);
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(true);
    expect(getCollaboratorRoom).toHaveBeenCalledWith("doc-1", PORTAL, null, { fresh: true });
    expect(resolveCollaboratorDid).toHaveBeenCalledWith(PROXY, DID, { fresh: true });
    expect(isRoomOwner).toHaveBeenCalledWith(room, DID, { fresh: true, portalOwner: false });
  });

  it("passes a proven Portal owner through to the room-owner check", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: ZERO, agent: ZERO, active: false });
    asMock(readPortalOwner).mockResolvedValue({ address: ADMIN_SA, did: DID });
    asMock(isRoomOwner).mockResolvedValue(true);
    const ownerAddress = ADMIN_SA.toLowerCase() as `0x${string}`;
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress })).resolves.toBe(true);
    expect(isRoomOwner).toHaveBeenCalledWith(room, DID, { fresh: true, portalOwner: true });
  });

  it("refuses an agent", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: AGENT, active: true });
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: AGENT })).resolves.toBe(false);
    expect(isRoomOwner).not.toHaveBeenCalled();
  });

  it("refuses an active member who is not the room's owner", async () => {
    asMock(getCollaboratorRoom).mockResolvedValue(room);
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: ZERO, active: true });
    asMock(isRoomOwner).mockResolvedValue(false);
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(false);
    expect(isRoomOwner).toHaveBeenCalledWith(room, DID, { fresh: true, portalOwner: false });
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
    asMock(resolveCollaboratorDid).mockResolvedValue({ member: MEMBER, agent: ZERO, active: false });
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(false);
  });

  it("refuses when the room can't be looked up", async () => {
    asMock(getCollaboratorRoom).mockRejectedValue(new Error("rpc down"));
    await expect(auth.verifyOwnerOp({ ...op, ownerToken: "tok", ownerAddress: MEMBER })).resolves.toBe(false);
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
    expect(resolveCollaboratorDid).not.toHaveBeenCalled();
    expect(readPortalOwner).not.toHaveBeenCalled();
  });
});
