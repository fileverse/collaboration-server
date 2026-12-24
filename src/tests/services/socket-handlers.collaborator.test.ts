import { describe, it, expect, vi, beforeEach } from "vitest";

const getCollaboratorRoom = vi.fn();
const isRoomOwner = vi.fn();
const readCollaboratorAccount = vi.fn();
const readIsMember = vi.fn();
const readCreatorOf = vi.fn();
const readDidOf = vi.fn();
const findOnChainFileId = vi.fn();
type Account = { did: string; member: boolean; agent: { member: string; canWrite: boolean; active: boolean } | null };
vi.mock("../../utils/collaborator", () => ({
  activeWithDid: (account: Account, did: string) =>
    account.did === did && (account.member || account.agent?.active === true),
  getCollaboratorRoom: (...a: unknown[]) => getCollaboratorRoom(...a),
  isRoomOwner: (...a: unknown[]) => isRoomOwner(...a),
  knownCollaboratorProxy: () => null,
  readCollaboratorAccount: (...a: unknown[]) => readCollaboratorAccount(...a),
  readIsMember: (...a: unknown[]) => readIsMember(...a),
  readCreatorOf: (...a: unknown[]) => readCreatorOf(...a),
  readDidOf: (...a: unknown[]) => readDidOf(...a),
  findOnChainFileId: (...a: unknown[]) => findOnChainFileId(...a),
}));

import {
  handleAuth,
  handleDocumentCommit,
  handleDocumentUpdate,
  handleMirrorSnapshot,
  handleSetDocumentMeta,
  isStillAdmitted,
} from "../../services/socket-handlers";
import { ErrorCode } from "../../types";
import type { AppServer, AppSocket, AuthArgs, SocketData } from "../../types";
import type { SocketHandlerDeps } from "../../services/socket-handlers.deps";

const PORTAL = "0x00000000000000000000000000000000000000a1";
const OTHER_PORTAL = "0x00000000000000000000000000000000000000b2";
const MEMBER = "0x0000000000000000000000000000000000000a11";
const OTHER_MEMBER = "0x0000000000000000000000000000000000000a33";
const AGENT = "0x0000000000000000000000000000000000000a22";
const ZERO = "0x0000000000000000000000000000000000000000";
const ROOM = {
  proxy: "0x0000000000000000000000000000000000000Bb1",
  portal: PORTAL,
  onChainName: "doc-1",
  creatorDid: "did:key:zCreator",
} as const;

const authService = {
  verifyOwnerToken: vi.fn(),
  verifyWorkspaceToken: vi.fn(),
  verifyCollaborationToken: vi.fn(),
  verifyIdentityToken: vi.fn(),
  verifyEditUcan: vi.fn(),
};
const sessionManager = {
  getRuntimeSession: vi.fn(),
  getSession: vi.fn(),
  getRotation: vi.fn(),
  getOtherNonTerminatedSessions: vi.fn(),
  createSession: vi.fn(),
  addClientToSession: vi.fn(),
  getWorkspaceEditEnabled: vi.fn(),
  getCollabJoinEnabled: vi.fn(),
  updateSessionOwnerDid: vi.fn(),
  fillOwnerIdentityDidIfAbsent: vi.fn(),
  updateRoomInfo: vi.fn(),
  terminateSession: vi.fn(),
};
const mongodbStore = {
  getWireFormat: vi.fn(),
  getDocumentMeta: vi.fn(),
  getMinEditEpoch: vi.fn(),
  pinDocumentPortalIfAbsent: vi.fn(),
  createCommit: vi.fn(),
  upsertDocumentMeta: vi.fn(),
  createUpdate: vi.fn(),
};
const deps = { authService, sessionManager, mongodbStore } as unknown as SocketHandlerDeps;
const io = {
  to: () => ({ emit: () => undefined }),
  in: () => ({ fetchSockets: async () => [] }),
} as unknown as AppServer;

const newSocket = (data: Partial<SocketData> = {}) =>
  ({
    id: "socket-1",
    data: { authenticated: false, documentId: "", sessionDid: "", role: "editor", appType: "ddoc", ...data },
    to: vi.fn(() => ({ emit: vi.fn() })),
    join: vi.fn(),
    disconnect: vi.fn(),
  }) as unknown as AppSocket;

const ownerArgs = (): AuthArgs => ({
  documentId: "doc-1",
  sessionDid: "session-1",
  collaborationToken: "collab",
  ownerToken: "owner",
  ownerAddress: MEMBER,
  contractAddress: PORTAL,
  identityToken: "identity",
});

beforeEach(() => {
  vi.resetAllMocks();
  mongodbStore.getWireFormat.mockResolvedValue("ecies");
  mongodbStore.getDocumentMeta.mockResolvedValue(null);
  mongodbStore.pinDocumentPortalIfAbsent.mockImplementation(async (p: { portalAddress: string }) => ({
    portalAddress: p.portalAddress,
  }));
  authService.verifyCollaborationToken.mockResolvedValue(true);
  authService.verifyIdentityToken.mockResolvedValue("did:key:zSomeIdentity");
  sessionManager.getOtherNonTerminatedSessions.mockResolvedValue([]);
  getCollaboratorRoom.mockResolvedValue(ROOM);
});

describe("joining a Collaborator room", () => {
  beforeEach(() =>
    sessionManager.getSession.mockResolvedValue({
      sessionDid: "session-1",
      ownerDid: "did:key:zCreator",
      ownerIdentityDid: "did:key:zCreatorIdentity",
      portalAddress: PORTAL,
      appType: "ddoc",
      roomInfo: "info",
    })
  );

  it("seats a member who isn't the owner as a workspace-rail editor, and never rebinds the room", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zMember", kind: "member" });
    isRoomOwner.mockResolvedValue(false);
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("editor");
    expect(socket.data.rail).toBe("workspace");
    expect(socket.data.workspace).toMatchObject({ did: "did:key:zMember", address: MEMBER.toLowerCase() });
    expect(authService.verifyWorkspaceToken).toHaveBeenCalledWith("owner", PORTAL, ROOM.proxy, MEMBER, { fresh: true });
    expect(authService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(sessionManager.updateSessionOwnerDid).not.toHaveBeenCalled();
  });

  it("seats the owner the contract names", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zCreator", kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("owner");
    expect(isRoomOwner).toHaveBeenCalledWith(
      ROOM,
      { did: "did:key:zCreator", address: MEMBER.toLowerCase() },
      { fresh: true, portalOwner: false }
    );
  });

  it("seats a proven Portal owner without reading the owner again", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zPortalOwner", kind: "portalOwner" });
    isRoomOwner.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("owner");
    expect(isRoomOwner).toHaveBeenCalledWith(
      ROOM,
      { did: "did:key:zPortalOwner", address: MEMBER.toLowerCase() },
      { fresh: true, portalOwner: true }
    );
  });

  it("keeps the Portal owner off the workspace rail", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zPortalOwner", kind: "portalOwner" });
    isRoomOwner.mockResolvedValue(false);
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(true);
    sessionManager.getCollabJoinEnabled.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("editor");
    expect(socket.data.rail).toBe("public");
  });

  it("gives an owner token for another Portal no caller, no owner seat and no workspace rail", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zMember", kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(true);
    sessionManager.getCollabJoinEnabled.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, { ...ownerArgs(), contractAddress: OTHER_PORTAL }, vi.fn());
    expect(authService.verifyWorkspaceToken).not.toHaveBeenCalled();
    expect(authService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(isRoomOwner).not.toHaveBeenCalled();
    expect(socket.data.role).toBe("editor");
    expect(socket.data.rail).toBe("public");
    expect(socket.data.workspace).toBeUndefined();
  });

  it("never seats an agent as owner", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zAgent", kind: "agent" });
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("editor");
    expect(isRoomOwner).not.toHaveBeenCalled();
  });

  it("counts the owner token for nothing when the room's mode can't be read", async () => {
    getCollaboratorRoom.mockRejectedValue(new Error("rpc down"));
    sessionManager.getCollabJoinEnabled.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("editor");
    expect(socket.data.rail).toBe("public");
    expect(authService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(sessionManager.updateSessionOwnerDid).not.toHaveBeenCalled();
  });
});

const accounts = (byAddress: Record<string, Account>) =>
  readCollaboratorAccount.mockImplementation(
    async (_proxy: string, address: string) =>
      byAddress[address.toLowerCase()] ?? { did: "", member: false, agent: { member: ZERO, canWrite: false, active: false } }
  );
const agentAccount = (member: string, active = true): Account => ({
  did: "did:key:zAgent",
  member: false,
  agent: { member, canWrite: true, active },
});
const creatorsAgent: Record<string, Account> = { [AGENT.toLowerCase()]: agentAccount(MEMBER) };

describe("the creator's own agent in a Collaborator room", () => {
  const agentArgs = (): AuthArgs => ({ ...ownerArgs(), ownerAddress: AGENT, identityToken: undefined });

  beforeEach(() => {
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, ownerAddress: MEMBER.toLowerCase() });
    readIsMember.mockImplementation(async (_proxy: string, member: string) => member.toLowerCase() === MEMBER.toLowerCase());
    sessionManager.getSession.mockResolvedValue({
      sessionDid: "session-1",
      ownerDid: "did:key:zCreator",
      ownerIdentityDid: "did:key:zCreatorIdentity",
      portalAddress: PORTAL,
      appType: "ddoc",
      roomInfo: "info",
    });
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zAgent", kind: "agent" });
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(false);
    sessionManager.getCollabJoinEnabled.mockResolvedValue(false);
  });

  it("seats the agent of the doc's creator as an editor on the creator-agent rail, reading its address and member fresh", async () => {
    accounts(creatorsAgent);
    const socket = newSocket();
    await handleAuth(deps, io, socket, agentArgs(), vi.fn());
    expect(socket.data.role).toBe("editor");
    expect(socket.data.rail).toBe("creator-agent");
    expect(socket.data.railKind).toBe("creator-agent");
    expect(socket.data.agentAddress).toBe(AGENT.toLowerCase());
    expect(readCollaboratorAccount).toHaveBeenCalledWith(ROOM.proxy, AGENT, { fresh: true });
    expect(readIsMember).toHaveBeenCalledWith(ROOM.proxy, MEMBER, { fresh: true });
    expect(isRoomOwner).not.toHaveBeenCalled();
  });

  it("refuses another member's agent", async () => {
    accounts({ [AGENT.toLowerCase()]: agentAccount(OTHER_MEMBER) });
    const socket = newSocket();
    const callback = vi.fn();
    await handleAuth(deps, io, socket, agentArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
    expect(socket.data.rail).toBeUndefined();
  });

  it("refuses when the room's anchor records no creator address", async () => {
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, ownerAddress: null });
    accounts(creatorsAgent);
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), agentArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
  });

  it("refuses, and falls to link editing, when the agent's address can't be read", async () => {
    readCollaboratorAccount.mockRejectedValue(new Error("rpc down"));
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), agentArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
  });

  it("keeps team edit first for an agent", async () => {
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(true);
    accounts(creatorsAgent);
    const socket = newSocket();
    await handleAuth(deps, io, socket, agentArgs(), vi.fn());
    expect(socket.data.rail).toBe("workspace");
    expect(socket.data.agentAddress).toBe(AGENT.toLowerCase());
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
  });
});

describe("creating a Collaborator room", () => {
  beforeEach(() => {
    sessionManager.getSession.mockResolvedValue(undefined);
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: null });
  });

  it("binds a new document to the creating member's own DID", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zMember", kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(isRoomOwner).toHaveBeenCalledWith(
      { ...ROOM, creatorDid: "did:key:zMember" },
      { did: "did:key:zMember", address: MEMBER.toLowerCase() },
      { fresh: true, portalOwner: false }
    );
    expect(mongodbStore.pinDocumentPortalIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerDid: "did:key:zMember",
        expectedOwnerDid: "did:key:zMember",
        ownerAddress: MEMBER.toLowerCase(),
      })
    );
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ ownerDid: "did:key:zMember" }));
    expect(socket.data.role).toBe("owner");
  });

  const expectNothingCreated = () => {
    expect(sessionManager.getOtherNonTerminatedSessions).not.toHaveBeenCalled();
    expect(sessionManager.terminateSession).not.toHaveBeenCalled();
    expect(sessionManager.createSession).not.toHaveBeenCalled();
  };

  it("refuses when the room's mode can't be read", async () => {
    getCollaboratorRoom.mockRejectedValue(new Error("rpc down"));
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), ownerArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 500 }));
    expect(authService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(mongodbStore.pinDocumentPortalIfAbsent).not.toHaveBeenCalled();
    expectNothingCreated();
  });

  it("refuses when the caller's DID can't be read", async () => {
    authService.verifyWorkspaceToken.mockRejectedValue(new Error("rpc down"));
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), ownerArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 500 }));
    expect(mongodbStore.pinDocumentPortalIfAbsent).not.toHaveBeenCalled();
    expectNothingCreated();
  });

  it("refuses when the owner check can't be read", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zMember", kind: "member" });
    isRoomOwner.mockRejectedValue(new Error("rpc down"));
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), ownerArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 500 }));
    expect(mongodbStore.pinDocumentPortalIfAbsent).not.toHaveBeenCalled();
    expectNothingCreated();
  });

  it("refuses a member who isn't the pinned creator, checking them against that creator", async () => {
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: "did:key:zCreator" });
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zOtherMember", kind: "member" });
    isRoomOwner.mockResolvedValue(false);
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), ownerArgs(), callback);
    expect(isRoomOwner).toHaveBeenCalledWith(
      { ...ROOM, creatorDid: "did:key:zCreator" },
      { did: "did:key:zOtherMember", address: MEMBER.toLowerCase() },
      { fresh: true, portalOwner: false }
    );
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 401 }));
    expect(mongodbStore.pinDocumentPortalIfAbsent).not.toHaveBeenCalled();
    expectNothingCreated();
  });

  it("refuses the loser of a first-create race before terminating or creating anything", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zLoser", kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    mongodbStore.pinDocumentPortalIfAbsent.mockResolvedValue({ portalAddress: PORTAL, ownerDid: "did:key:zWinner" });
    sessionManager.getOtherNonTerminatedSessions.mockResolvedValue([{ documentId: "doc-1", sessionDid: "winner-session" }]);
    const socket = newSocket();
    const callback = vi.fn();
    await handleAuth(deps, io, socket, ownerArgs(), callback);
    expect(mongodbStore.pinDocumentPortalIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDid: "did:key:zLoser", expectedOwnerDid: "did:key:zLoser" })
    );
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
    expectNothingCreated();
    expect(socket.data.role).not.toBe("owner");
  });

  it("lets the Portal owner create on a member's on-chain file, keeping the member as creator", async () => {
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: "did:key:zCreator" });
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zPortalOwner", kind: "portalOwner" });
    isRoomOwner.mockResolvedValue(true);
    mongodbStore.pinDocumentPortalIfAbsent.mockResolvedValue({ portalAddress: PORTAL, ownerDid: "did:key:zCreator" });
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(isRoomOwner).toHaveBeenCalledWith(
      { ...ROOM, creatorDid: "did:key:zCreator" },
      { did: "did:key:zPortalOwner", address: MEMBER.toLowerCase() },
      { fresh: true, portalOwner: true }
    );
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ ownerDid: "did:key:zPortalOwner" }));
    expect(socket.data.workspace).toMatchObject({ creatorDid: "did:key:zCreator", did: "did:key:zPortalOwner" });
  });

  it("keeps today's create for a pinned row with no ownerDid", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zMember", kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    mongodbStore.pinDocumentPortalIfAbsent.mockResolvedValue({ portalAddress: PORTAL, ownerDid: null });
    await handleAuth(deps, io, newSocket(), ownerArgs(), vi.fn());
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ ownerDid: "did:key:zMember" }));
  });
});

describe("the creating agent sets up a Collaborator room", () => {
  const MEMBER_DID = "did:key:zMemberDid";
  const agentArgs = (): AuthArgs => ({ ...ownerArgs(), ownerAddress: AGENT, identityToken: undefined });
  const refused = async (args: AuthArgs = agentArgs()) => {
    const callback = vi.fn();
    const socket = newSocket();
    await handleAuth(deps, io, socket, args, callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 401 }));
    expect(mongodbStore.pinDocumentPortalIfAbsent).not.toHaveBeenCalled();
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(socket.data.role).not.toBe("owner");
  };

  beforeEach(() => {
    sessionManager.getSession.mockResolvedValue(undefined);
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: null });
    authService.verifyWorkspaceToken.mockResolvedValue({ did: "did:key:zAgent", kind: "agent" });
    findOnChainFileId.mockResolvedValue(BigInt(7));
    readCreatorOf.mockResolvedValue({ member: MEMBER, agent: AGENT });
    accounts({ [AGENT.toLowerCase()]: agentAccount(MEMBER) });
    readIsMember.mockResolvedValue(true);
    readDidOf.mockResolvedValue(MEMBER_DID);
    mongodbStore.pinDocumentPortalIfAbsent.mockImplementation(async (p: { portalAddress: string; ownerDid: string; ownerAddress: string }) => p);
  });

  it("pins the member as owner and seats the agent as a creator-agent editor with no identity proof", async () => {
    const socket = newSocket();
    const callback = vi.fn();
    await handleAuth(deps, io, socket, agentArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    expect(findOnChainFileId).toHaveBeenCalledWith(PORTAL, "doc-1", { fresh: true });
    expect(readCreatorOf).toHaveBeenCalledWith(ROOM.proxy, BigInt(7), { fresh: true });
    expect(readCollaboratorAccount).toHaveBeenCalledWith(ROOM.proxy, AGENT, { fresh: true });
    expect(authService.verifyIdentityToken).not.toHaveBeenCalled();
    expect(mongodbStore.pinDocumentPortalIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerDid: MEMBER_DID,
        expectedOwnerDid: MEMBER_DID,
        ownerAddress: MEMBER.toLowerCase(),
        ownerIdentityDid: null,
        contractPinned: true,
      })
    );
    expect(sessionManager.createSession).toHaveBeenCalledWith(expect.objectContaining({ ownerDid: MEMBER_DID }));
    expect(sessionManager.createSession.mock.calls[0][0].ownerIdentityDid).toBeUndefined();
    expect(socket.data.role).toBe("editor");
    expect(socket.data.rail).toBe("creator-agent");
    expect(socket.data.railKind).toBe("creator-agent");
    expect(socket.data.actorHandle).toBe(AGENT.toLowerCase());
    expect(sessionManager.getOtherNonTerminatedSessions).toHaveBeenCalledWith("doc-1", MEMBER_DID, PORTAL, "session-1");
    expect(socket.data.agentAddress).toBe(AGENT.toLowerCase());
    expect(socket.data.editPlaneEnforced).toBe(true);
    expect(socket.data.workspace).toMatchObject({
      creatorDid: MEMBER_DID,
      ownerAddress: MEMBER.toLowerCase(),
      did: "did:key:zAgent",
      address: AGENT.toLowerCase(),
    });
  });

  it("ignores an identity proof the agent presents", async () => {
    await handleAuth(deps, io, newSocket(), { ...agentArgs(), identityToken: "identity" }, vi.fn());
    expect(authService.verifyIdentityToken).not.toHaveBeenCalled();
    expect(mongodbStore.pinDocumentPortalIfAbsent).toHaveBeenCalledWith(expect.objectContaining({ ownerIdentityDid: null }));
  });

  it("refuses when another live session exists, terminating nothing", async () => {
    sessionManager.getOtherNonTerminatedSessions.mockResolvedValue([{ documentId: "doc-1", sessionDid: "member-session" }]);
    await refused();
    expect(sessionManager.terminateSession).not.toHaveBeenCalled();
  });

  it("refuses a live session that appears after its first check, terminating nothing", async () => {
    sessionManager.getOtherNonTerminatedSessions
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ documentId: "doc-1", sessionDid: "member-session" }]);
    const callback = vi.fn();
    const socket = newSocket();
    await handleAuth(deps, io, socket, agentArgs(), callback);
    expect(sessionManager.getOtherNonTerminatedSessions).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 401 }));
    expect(sessionManager.terminateSession).not.toHaveBeenCalled();
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(socket.data.authenticated).toBe(false);
  });

  it("refuses an agent creating a dsheet room", async () => {
    await refused({ ...agentArgs(), appType: "dsheet" });
  });

  it("refuses when the file is not on chain yet", async () => {
    findOnChainFileId.mockResolvedValue(null);
    await refused();
  });

  it("refuses when the member made the file (no agent recorded)", async () => {
    readCreatorOf.mockResolvedValue({ member: MEMBER, agent: ZERO });
    await refused();
  });

  it("lets another active agent of the same member create the room (a reconnect)", async () => {
    readCreatorOf.mockResolvedValue({ member: MEMBER, agent: "0x0000000000000000000000000000000000000a99" });
    const socket = newSocket();
    await handleAuth(deps, io, socket, agentArgs(), vi.fn());
    expect(socket.data.rail).toBe("creator-agent");
    expect(socket.data.role).toBe("editor");
    expect(mongodbStore.pinDocumentPortalIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({ ownerDid: MEMBER_DID, ownerAddress: MEMBER.toLowerCase() })
    );
  });

  it("refuses an agent of a different member", async () => {
    accounts({ [AGENT.toLowerCase()]: agentAccount(OTHER_MEMBER) });
    await refused();
  });

  it("refuses an inactive agent", async () => {
    accounts({ [AGENT.toLowerCase()]: agentAccount(MEMBER, false) });
    await refused();
  });

  it("refuses an agent without write access", async () => {
    const account = agentAccount(MEMBER);
    accounts({ [AGENT.toLowerCase()]: { ...account, agent: { ...account.agent!, canWrite: false } } });
    await refused();
  });

  it("refuses when the member has left the workspace", async () => {
    readIsMember.mockResolvedValue(false);
    await refused();
  });

  it("refuses when the room's pinned creator DID differs", async () => {
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: "did:key:zSomeoneElse" });
    await refused();
  });

  it("refuses when the room's pinned owner address differs", async () => {
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: MEMBER_DID, ownerAddress: OTHER_MEMBER });
    await refused();
  });

  it("refuses the loser of a first-create race", async () => {
    mongodbStore.pinDocumentPortalIfAbsent.mockResolvedValue({ portalAddress: PORTAL, ownerDid: "did:key:zWinner" });
    const callback = vi.fn();
    await handleAuth(deps, io, newSocket(), agentArgs(), callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
    expect(sessionManager.createSession).not.toHaveBeenCalled();
  });

  it("still requires the identity proof from a member and seats them as owner", async () => {
    authService.verifyWorkspaceToken.mockResolvedValue({ did: MEMBER_DID, kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    const noProof = vi.fn();
    await handleAuth(deps, io, newSocket(), { ...ownerArgs(), identityToken: undefined }, noProof);
    expect(noProof).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 401 }));
    const socket = newSocket();
    await handleAuth(deps, io, socket, ownerArgs(), vi.fn());
    expect(socket.data.role).toBe("owner");
    expect(readCreatorOf).not.toHaveBeenCalled();
  });

  it("seats the member as owner on the agent-made room with no identity token", async () => {
    sessionManager.getSession.mockResolvedValue({
      sessionDid: "session-1",
      ownerDid: MEMBER_DID,
      portalAddress: PORTAL,
      appType: "ddoc",
      roomInfo: "info",
    });
    getCollaboratorRoom.mockResolvedValue({ ...ROOM, creatorDid: MEMBER_DID, ownerAddress: MEMBER.toLowerCase() });
    authService.verifyWorkspaceToken.mockResolvedValue({ did: MEMBER_DID, kind: "member" });
    isRoomOwner.mockResolvedValue(true);
    const socket = newSocket();
    await handleAuth(deps, io, socket, { ...ownerArgs(), identityToken: undefined }, vi.fn());
    expect(socket.data.role).toBe("owner");
    expect(authService.verifyIdentityToken).not.toHaveBeenCalled();
  });
});

describe("isStillAdmitted in a Collaborator room", () => {
  const workspace = { ...ROOM, did: "did:key:zCreator", address: MEMBER.toLowerCase() };
  const open = (data: Partial<SocketData>) =>
    newSocket({ authenticated: true, documentId: "doc-1", sessionDid: "session-1", editPlaneEnforced: true, workspace, ...data });
  const settled = (socket: AppSocket) => vi.waitFor(() => expect(socket.data.chainRecheckInFlight).toBe(false));

  it("keeps an owner admitted while the chain check runs, then drops them once the contract no longer names them", async () => {
    isRoomOwner.mockResolvedValue(false);
    const owner = open({ role: "owner" });
    await expect(isStillAdmitted(owner, deps)).resolves.toBe(true);
    await vi.waitFor(() => expect(owner.disconnect).toHaveBeenCalledWith(true));
    expect(owner.data.chainRevoked).toBe(true);
    await expect(isStillAdmitted(owner, deps)).resolves.toBe(false);
    expect(isRoomOwner).toHaveBeenCalledTimes(1);
    expect(isRoomOwner).toHaveBeenCalledWith(workspace, { did: "did:key:zCreator", address: MEMBER.toLowerCase() });
  });

  it("keeps an owner admitted when the chain read fails", async () => {
    isRoomOwner.mockRejectedValue(new Error("rpc down"));
    const owner = open({ role: "owner" });
    await expect(isStillAdmitted(owner, deps)).resolves.toBe(true);
    await settled(owner);
    expect(owner.disconnect).not.toHaveBeenCalled();
    expect(owner.data.chainRevoked).toBeUndefined();
    await expect(isStillAdmitted(owner, deps)).resolves.toBe(true);
  });

  it("reads the chain at most once per interval for a socket", async () => {
    isRoomOwner.mockResolvedValue(true);
    const owner = open({ role: "owner" });
    await isStillAdmitted(owner, deps);
    await settled(owner);
    await isStillAdmitted(owner, deps);
    await settled(owner);
    expect(isRoomOwner).toHaveBeenCalledTimes(1);
    owner.data.lastChainRecheckAt = Date.now() - 10_000;
    await isStillAdmitted(owner, deps);
    await settled(owner);
    expect(isRoomOwner).toHaveBeenCalledTimes(2);
    expect(owner.disconnect).not.toHaveBeenCalled();
  });

  it("drops a suspended DID from the workspace rail in the background, and keeps it on a failed read", async () => {
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(true);
    const editor = open({ role: "editor", rail: "workspace", railKind: "workspace" });
    readCollaboratorAccount.mockResolvedValueOnce({ did: "did:key:zCreator", member: true, agent: null });
    await expect(isStillAdmitted(editor, deps)).resolves.toBe(true);
    await settled(editor);
    expect(editor.disconnect).not.toHaveBeenCalled();

    editor.data.lastChainRecheckAt = 0;
    readCollaboratorAccount.mockRejectedValueOnce(new Error("rpc down"));
    await expect(isStillAdmitted(editor, deps)).resolves.toBe(true);
    await settled(editor);
    expect(editor.disconnect).not.toHaveBeenCalled();

    editor.data.lastChainRecheckAt = 0;
    readCollaboratorAccount.mockResolvedValueOnce({
      did: "did:key:zCreator",
      member: false,
      agent: { member: ZERO, canWrite: false, active: false },
    });
    await expect(isStillAdmitted(editor, deps)).resolves.toBe(true);
    await vi.waitFor(() => expect(editor.disconnect).toHaveBeenCalledWith(true));
    await expect(isStillAdmitted(editor, deps)).resolves.toBe(false);
    expect(readCollaboratorAccount).toHaveBeenCalledWith(ROOM.proxy, MEMBER.toLowerCase());
  });

  it("refuses the workspace rail at once, with no chain read, when the team edit tier is off", async () => {
    sessionManager.getWorkspaceEditEnabled.mockResolvedValue(false);
    const editor = open({ role: "editor", rail: "workspace", railKind: "workspace" });
    await expect(isStillAdmitted(editor, deps)).resolves.toBe(false);
    expect(readCollaboratorAccount).not.toHaveBeenCalled();
  });

  it("drops the creator's agent in the background once it goes inactive, and keeps it on a failed read", async () => {
    const agent = open({
      role: "editor",
      rail: "creator-agent",
      railKind: "creator-agent",
      workspace: { ...ROOM, ownerAddress: MEMBER.toLowerCase(), did: "did:key:zAgent", address: AGENT.toLowerCase() },
    });
    readIsMember.mockResolvedValue(true);
    accounts(creatorsAgent);
    await expect(isStillAdmitted(agent, deps)).resolves.toBe(true);
    await settled(agent);
    expect(agent.disconnect).not.toHaveBeenCalled();

    agent.data.lastChainRecheckAt = 0;
    readCollaboratorAccount.mockRejectedValue(new Error("rpc down"));
    await expect(isStillAdmitted(agent, deps)).resolves.toBe(true);
    await settled(agent);
    expect(agent.disconnect).not.toHaveBeenCalled();

    agent.data.lastChainRecheckAt = 0;
    accounts({ [AGENT.toLowerCase()]: agentAccount(MEMBER, false) });
    await expect(isStillAdmitted(agent, deps)).resolves.toBe(true);
    await vi.waitFor(() => expect(agent.disconnect).toHaveBeenCalledWith(true));
    await expect(isStillAdmitted(agent, deps)).resolves.toBe(false);
    expect(sessionManager.getCollabJoinEnabled).not.toHaveBeenCalled();
  });
});

describe("the agent tag on stored updates", () => {
  const stored = async (data: Partial<SocketData>) => {
    sessionManager.getRuntimeSession.mockResolvedValue({ sessionDid: "session-1" });
    mongodbStore.createUpdate.mockImplementation(async (update: object) => ({ ...update, seq: 1 }));
    const socket = newSocket({ authenticated: true, documentId: "doc-1", sessionDid: "session-1", ...data });
    const callback = vi.fn();
    await handleDocumentUpdate(deps, io, socket, { documentId: "doc-1", data: "AAAA", collaborationToken: "collab" } as never, callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    expect(callback.mock.calls[0]?.[0].data).not.toHaveProperty("agentAddress");
    return mongodbStore.createUpdate.mock.calls[0]?.[0];
  };

  it("stamps an update from an agent's socket with its address", async () => {
    expect(await stored({ agentAddress: AGENT.toLowerCase() })).toMatchObject({ agentAddress: AGENT.toLowerCase() });
  });

  it("leaves an update from anyone else untagged", async () => {
    expect(await stored({})).not.toHaveProperty("agentAddress");
  });
});

describe("handler rechecks on a Collaborator room's owner socket", () => {
  const workspace = { ...ROOM, did: "did:key:zCreator", address: MEMBER.toLowerCase() };
  const ownerSocket = () =>
    newSocket({
      authenticated: true,
      documentId: "doc-1",
      sessionDid: "session-1",
      editPlaneEnforced: true,
      role: "owner",
      workspace,
    });

  const updateArgs = { documentId: "doc-1", data: "AAAA", collaborationToken: "collab" } as never;

  it("lets an owner's update through while the chain check runs, then disconnects and refuses the next one", async () => {
    sessionManager.getRuntimeSession.mockResolvedValue({ sessionDid: "session-1" });
    authService.verifyCollaborationToken.mockResolvedValue(true);
    mongodbStore.createUpdate.mockImplementation(async (update: object) => ({ ...update, seq: 1 }));
    isRoomOwner.mockResolvedValue(false);
    const socket = ownerSocket();
    const first = vi.fn();
    await handleDocumentUpdate(deps, io, socket, updateArgs, first);
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    await vi.waitFor(() => expect(socket.disconnect).toHaveBeenCalledWith(true));
    expect(isRoomOwner).toHaveBeenCalledWith(workspace, { did: "did:key:zCreator", address: MEMBER.toLowerCase() });
    const second = vi.fn();
    await handleDocumentUpdate(deps, io, socket, updateArgs, second);
    expect(second).toHaveBeenCalledWith(
      expect.objectContaining({ status: false, statusCode: 403, errorCode: ErrorCode.EDIT_REVOKED })
    );
  });

  it("keeps an owner's updates going when the chain read fails", async () => {
    sessionManager.getRuntimeSession.mockResolvedValue({ sessionDid: "session-1" });
    authService.verifyCollaborationToken.mockResolvedValue(true);
    mongodbStore.createUpdate.mockImplementation(async (update: object) => ({ ...update, seq: 1 }));
    isRoomOwner.mockRejectedValue(new Error("rpc down"));
    const socket = ownerSocket();
    const callback = vi.fn();
    await handleDocumentUpdate(deps, io, socket, updateArgs, callback);
    await vi.waitFor(() => expect(socket.data.chainRecheckInFlight).toBe(false));
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  const commitArgs = {
    documentId: "doc-1",
    updates: ["u1"],
    cid: "cid-1",
    ownerToken: "owner",
    ownerAddress: MEMBER,
    contractAddress: PORTAL,
  };

  it("commits while the chain check runs, then refuses once it revoked the owner", async () => {
    isRoomOwner.mockResolvedValue(false);
    sessionManager.getRuntimeSession.mockResolvedValue({ sessionDid: "session-1" });
    authService.verifyOwnerToken.mockResolvedValue("did:key:zCreator");
    mongodbStore.createCommit.mockResolvedValue({ cid: "cid-1", createdAt: 1, documentId: "doc-1", updates: ["u1"] });
    const socket = ownerSocket();
    const first = vi.fn();
    await handleDocumentCommit(deps, socket, commitArgs as never, first);
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    await vi.waitFor(() => expect(socket.disconnect).toHaveBeenCalledWith(true));
    expect(isRoomOwner).toHaveBeenCalledWith(workspace, { did: "did:key:zCreator", address: MEMBER.toLowerCase() });
    authService.verifyOwnerToken.mockClear();
    mongodbStore.createCommit.mockClear();
    const second = vi.fn();
    await handleDocumentCommit(deps, socket, commitArgs as never, second);
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
    expect(authService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(mongodbStore.createCommit).not.toHaveBeenCalled();
  });

  it("commits for the owner the contract still names", async () => {
    isRoomOwner.mockResolvedValue(true);
    sessionManager.getRuntimeSession.mockResolvedValue({ sessionDid: "session-1" });
    authService.verifyOwnerToken.mockResolvedValue("did:key:zCreator");
    mongodbStore.createCommit.mockResolvedValue({ cid: "cid-1", createdAt: 1, documentId: "doc-1", updates: ["u1"] });
    const callback = vi.fn();
    await handleDocumentCommit(deps, ownerSocket(), commitArgs as never, callback);
    expect(authService.verifyOwnerToken).toHaveBeenCalledWith("owner", PORTAL, MEMBER);
    expect(authService.verifyOwnerToken.mock.calls[0]).toHaveLength(3);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
  });

  it("writes set-meta while the chain check runs, then refuses once it revoked the owner", async () => {
    isRoomOwner.mockResolvedValue(false);
    sessionManager.getRuntimeSession.mockResolvedValue({ sessionDid: "session-1", ownerDid: "did:key:zCreator" });
    const socket = ownerSocket();
    const first = vi.fn();
    await handleSetDocumentMeta(deps, socket, { documentId: "doc-1", editLock: "lock", title: "t" } as never, first);
    expect(mongodbStore.upsertDocumentMeta).toHaveBeenCalled();
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    await vi.waitFor(() => expect(socket.disconnect).toHaveBeenCalledWith(true));
    expect(isRoomOwner).toHaveBeenCalledWith(workspace, { did: "did:key:zCreator", address: MEMBER.toLowerCase() });
    mongodbStore.upsertDocumentMeta.mockClear();
    const second = vi.fn();
    await handleSetDocumentMeta(deps, socket, { documentId: "doc-1", editLock: "lock", title: "t" } as never, second);
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 403 }));
    expect(mongodbStore.upsertDocumentMeta).not.toHaveBeenCalled();
  });

  it("refuses the mirror once the chain check revoked the owner", async () => {
    isRoomOwner.mockResolvedValue(false);
    const socket = ownerSocket();
    const first = vi.fn();
    await handleMirrorSnapshot(deps, socket, { documentId: "doc-1", data: "AAAA", fileKeyEpoch: 0 } as never, first);
    expect(first).not.toHaveBeenCalledWith(expect.objectContaining({ errorCode: ErrorCode.EDIT_REVOKED }));
    await vi.waitFor(() => expect(socket.disconnect).toHaveBeenCalledWith(true));
    expect(isRoomOwner).toHaveBeenCalledWith(workspace, { did: "did:key:zCreator", address: MEMBER.toLowerCase() });
    const second = vi.fn();
    await handleMirrorSnapshot(deps, socket, { documentId: "doc-1", data: "AAAA", fileKeyEpoch: 0 } as never, second);
    expect(second).toHaveBeenCalledWith(
      expect.objectContaining({ status: false, statusCode: 403, errorCode: ErrorCode.EDIT_REVOKED })
    );
  });
});
