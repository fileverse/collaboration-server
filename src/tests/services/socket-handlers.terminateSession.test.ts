import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { handleTerminateSession } from "../../services/socket-handlers";
import type { AppServer, AppSocket } from "../../types";
import type { SocketHandlerDeps } from "../../services/socket-handlers.deps";
import { ErrorCode } from "../../types";
import { collaboratorModeOn, getCollaboratorRoom } from "../../utils/collaborator";

vi.mock("../../utils/collaborator", () => ({
  collaboratorModeOn: vi.fn().mockReturnValue(false),
  getCollaboratorRoom: vi.fn(),
  isRoomOwner: vi.fn(),
  readCollaboratorAccount: vi.fn(),
}));

function createFakeIO(fetchSocketsResponse: any[] = []): AppServer {
  const fetchSocketsMock = vi.fn().mockResolvedValue(fetchSocketsResponse);

  return {
    in: vi.fn(() => ({
      fetchSockets: fetchSocketsMock,
    })),
  } as unknown as AppServer;
}

/**
 * Fake socket for handler tests.
 * If you pass a broadcastOperator, socket.to(room) will return it so you can assert
 * on broadcastOperator.emit(event, payload) in the test.
 */
function createFakeSocket(broadcastOperator?: { emit: ReturnType<typeof vi.fn> }) {
  const toReturn = broadcastOperator ?? { emit: vi.fn() };
  const socket = {
    id: "socket-1",
    data: {
      authenticated: true,
      documentId: "doc-1",
      sessionDid: "session-1",
      role: "owner" as const,
      appType: "ddoc" as const,
    },
    to: vi.fn(() => toReturn),
  } as unknown as AppSocket;
  return socket;
}

describe("handleTerminateSession", () => {
  const fakeAuthService = {
    verifyOwnerToken: vi.fn<[], Promise<string | null>>(),
    verifyRoomOwnerToken: vi.fn<[], Promise<boolean>>(),
    isLocallyValid: vi.fn<[], Promise<boolean>>(),
  };
  const fakeSessionManager = {
    getSession: vi.fn(),
    deactivateSession: vi.fn(),
    terminateSession: vi.fn(),
    updateSessionOwnerDid: vi.fn(),
  };
  const fakeMongoDBStore = {} as any;
  const deps: SocketHandlerDeps = {
    authService: fakeAuthService as any,
    sessionManager: fakeSessionManager as any,
    mongodbStore: fakeMongoDBStore,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 400 when sessionDid is empty", async () => {
    const fakeIO = createFakeIO();
    const fakeSocket = createFakeSocket();
    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "",
      ownerToken: "test-owner-token",
      ownerAddress: "test-owner-address",
      contractAddress: "test-contract-address",
    };
    const callback = vi.fn();
    const callbackResponse = {
      status: false,
      statusCode: 400,
      error: "Session DID is required",
      errorCode: ErrorCode.SESSION_DID_MISSING,
    };
    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);
    expect(callback).toHaveBeenCalledWith(callbackResponse);
    expect(fakeSessionManager.getSession).not.toHaveBeenCalled();
  });

  it("returns 400 when contract or owner address format is invalid", async () => {
    const fakeIO = createFakeIO();
    const fakeSocket = createFakeSocket();
    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "not-a-valid-address",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    const fakeSessionResponse = { ownerDid: "fake-owner-did", sessionDid: fakeArgs.sessionDid };
    fakeSessionManager.getSession.mockResolvedValue(fakeSessionResponse);

    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    expect(fakeSessionManager.getSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeArgs.sessionDid
    );
    expect(callback).toHaveBeenCalledWith({
      status: false,
      statusCode: 400,
      error: "Invalid contract address or owner address format",
      errorCode: ErrorCode.INVALID_ADDRESS,
    });
    expect(fakeAuthService.verifyOwnerToken).not.toHaveBeenCalled();
  });

  it("refuses a non-owner in a Collaborator room without the shared-DID path or a heal", async () => {
    const room = { proxy: "0xb1", portal: "0xp", onChainName: "doc-1", creatorDid: "did:key:c" };
    vi.mocked(getCollaboratorRoom).mockResolvedValueOnce(room as any);
    fakeAuthService.verifyRoomOwnerToken.mockResolvedValueOnce(false);
    fakeSessionManager.getSession.mockResolvedValue({
      sessionDid: "test-session-did",
      ownerDid: "match-owner-did",
      portalAddress: "0x0000000000000000000000000000000000000002",
    });
    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();
    await handleTerminateSession(deps, createFakeIO(), createFakeSocket(), fakeArgs, callback);
    expect(fakeAuthService.verifyRoomOwnerToken).toHaveBeenCalledWith(room, fakeArgs.ownerToken, fakeArgs.ownerAddress);
    expect(fakeAuthService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(fakeSessionManager.updateSessionOwnerDid).not.toHaveBeenCalled();
    expect(fakeSessionManager.terminateSession).not.toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith({
      status: false,
      statusCode: 401,
      error: "Unauthorized",
      errorCode: ErrorCode.AUTH_TOKEN_INVALID,
    });
  });

  it("looks the room up by the session's stored Portal, not the request's contractAddress", async () => {
    const stored = "0x00000000000000000000000000000000000000aa";
    const requested = "0x00000000000000000000000000000000000000bb";
    vi.mocked(getCollaboratorRoom).mockResolvedValueOnce({ proxy: "0xb1", portal: stored } as any);
    fakeAuthService.verifyRoomOwnerToken.mockResolvedValueOnce(false);
    fakeSessionManager.getSession.mockResolvedValue({ sessionDid: "s", ownerDid: "od", portalAddress: stored });
    const args = {
      documentId: "d", sessionDid: "s", ownerToken: "t",
      ownerAddress: "0x0000000000000000000000000000000000000001", contractAddress: requested,
    };
    await handleTerminateSession(deps, createFakeIO(), createFakeSocket(), args, vi.fn());
    expect(getCollaboratorRoom).toHaveBeenCalledWith("d", stored, null, { fresh: true });
    expect(fakeAuthService.verifyRoomOwnerToken).toHaveBeenCalledWith(
      expect.objectContaining({ portal: stored }), "t", args.ownerAddress
    );
  });

  describe("with Collaborator mode on", () => {
    const stored = "0x00000000000000000000000000000000000000aa";
    const args = {
      documentId: "d", sessionDid: "s", ownerToken: "t",
      ownerAddress: "0x0000000000000000000000000000000000000001", contractAddress: stored,
    };
    beforeEach(() => {
      vi.mocked(collaboratorModeOn).mockReturnValue(true);
      fakeSessionManager.getSession.mockResolvedValue({ sessionDid: "s", ownerDid: "od", portalAddress: stored });
    });
    afterEach(() => {
      vi.mocked(collaboratorModeOn).mockReturnValue(false);
    });

    it("refuses a token that fails locally before any chain read", async () => {
      fakeAuthService.isLocallyValid.mockResolvedValueOnce(false);
      const callback = vi.fn();
      await handleTerminateSession(deps, createFakeIO(), createFakeSocket(), args, callback);
      expect(fakeAuthService.isLocallyValid).toHaveBeenCalledWith("t");
      expect(callback).toHaveBeenCalledWith({
        status: false,
        statusCode: 401,
        error: "Unauthorized",
        errorCode: ErrorCode.AUTH_TOKEN_INVALID,
      });
      expect(getCollaboratorRoom).not.toHaveBeenCalled();
      expect(fakeAuthService.verifyOwnerToken).not.toHaveBeenCalled();
      expect(fakeAuthService.verifyRoomOwnerToken).not.toHaveBeenCalled();
      expect(fakeSessionManager.terminateSession).not.toHaveBeenCalled();
    });

    it("goes on to the room lookup with a locally valid token", async () => {
      fakeAuthService.isLocallyValid.mockResolvedValueOnce(true);
      vi.mocked(getCollaboratorRoom).mockResolvedValueOnce({ proxy: "0xb1", portal: stored } as any);
      fakeAuthService.verifyRoomOwnerToken.mockResolvedValueOnce(true);
      const callback = vi.fn();
      await handleTerminateSession(deps, createFakeIO(), createFakeSocket(), args, callback);
      expect(getCollaboratorRoom).toHaveBeenCalledWith("d", stored, null, { fresh: true });
      expect(fakeSessionManager.terminateSession).toHaveBeenCalledWith("d", "s");
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: true }));
    });
  });

  it("makes no local check with the factory unset", async () => {
    fakeSessionManager.getSession.mockResolvedValue({ sessionDid: "s", ownerDid: "od", portalAddress: null });
    fakeAuthService.verifyOwnerToken.mockResolvedValueOnce("od");
    const args = {
      documentId: "d", sessionDid: "s", ownerToken: "t",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    await handleTerminateSession(deps, createFakeIO(), createFakeSocket(), args, vi.fn());
    expect(fakeAuthService.isLocallyValid).not.toHaveBeenCalled();
    expect(fakeSessionManager.terminateSession).toHaveBeenCalled();
  });

  it("refuses without terminating when the room lookup fails", async () => {
    const stored = "0x00000000000000000000000000000000000000aa";
    vi.mocked(getCollaboratorRoom).mockRejectedValueOnce(new Error("rpc down"));
    fakeSessionManager.getSession.mockResolvedValue({ sessionDid: "s", ownerDid: "od", portalAddress: stored });
    const args = {
      documentId: "d", sessionDid: "s", ownerToken: "t",
      ownerAddress: "0x0000000000000000000000000000000000000001", contractAddress: stored,
    };
    const callback = vi.fn();
    await handleTerminateSession(deps, createFakeIO(), createFakeSocket(), args, callback);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ status: false, statusCode: 500 }));
    expect(fakeAuthService.verifyOwnerToken).not.toHaveBeenCalled();
    expect(fakeAuthService.verifyRoomOwnerToken).not.toHaveBeenCalled();
    expect(fakeSessionManager.deactivateSession).not.toHaveBeenCalled();
    expect(fakeSessionManager.terminateSession).not.toHaveBeenCalled();
  });

  it("returns 404 when session is not found", async () => {
    const fakeIO = createFakeIO();
    const fakeSocket = createFakeSocket();
    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    fakeSessionManager.getSession.mockResolvedValue(undefined);
    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    const callbackResponse = {
      status: false,
      statusCode: 404,
      error: "Session not found",
      errorCode: ErrorCode.SESSION_NOT_FOUND,
    };
    expect(fakeSessionManager.getSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeArgs.sessionDid
    );
    expect(callback).toHaveBeenCalledWith(callbackResponse);
  });

  it("returns 401 when ownerDid does not match session owner", async () => {
    const fakeIO = createFakeIO();
    const fakeSocket = createFakeSocket();
    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    const fakeSessionResponse = { ownerDid: "fake-owner-did" };
    const ownerDidResponse = "different-owner-did";
    fakeSessionManager.getSession.mockResolvedValue(fakeSessionResponse);
    fakeAuthService.verifyOwnerToken.mockResolvedValue(ownerDidResponse);

    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    expect(fakeSessionManager.getSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeArgs.sessionDid
    );

    expect(fakeAuthService.verifyOwnerToken).toHaveBeenCalledWith(
      fakeArgs.ownerToken,
      fakeArgs.contractAddress,
      fakeArgs.ownerAddress,
    );

    const callbackResponse = {
      status: false,
      statusCode: 401,
      error: "Unauthorized",
      errorCode: ErrorCode.AUTH_TOKEN_INVALID,
    };
    expect(callback).toHaveBeenCalledWith(callbackResponse);
  });

  it("returns 200 when session is terminated", async () => {
    // Mock: io.in(roomName).fetchSockets() will resolve to this array
    const fetchSocketsResponse = [
      {
        id: "peer-1",
        data: { authenticated: true },
        leave: vi.fn(),
      },
    ];
    /**
     * To mock this
     * const sockets = await io.in(roomName).fetchSockets();
     * such that, the fetchSockets() returns a mock value that we set.
     */
    const fakeIO = createFakeIO(fetchSocketsResponse);

    /**
     * Likewise, we want to mock
     * socket.to(roomName).emit() calls
     * socket.to(roomName) returns a broadcast operator, which has an emit function on itself.
     * So, we want to mock all of that.
     */
    const fakeBroadcastOperator = { emit: vi.fn() };
    const fakeSocket = createFakeSocket(fakeBroadcastOperator);

    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    const fakeSessionResponse = {
      sessionDid: fakeArgs.sessionDid,
      ownerDid: "match-owner-did",
      appType: "ddoc" as const,
    };
    const ownerDidResponse = "match-owner-did";

    // set the mock return values
    fakeSessionManager.getSession.mockResolvedValue(fakeSessionResponse);
    fakeAuthService.verifyOwnerToken.mockResolvedValue(ownerDidResponse);
    fakeSessionManager.terminateSession.mockResolvedValue(undefined);

    // now actually call the function
    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    expect(fakeSessionManager.getSession).toHaveBeenCalledOnce();
    expect(fakeSessionManager.getSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeArgs.sessionDid
    );

    expect(fakeAuthService.verifyOwnerToken).toHaveBeenCalledOnce();
    expect(fakeAuthService.verifyOwnerToken).toHaveBeenCalledWith(
      fakeArgs.ownerToken,
      fakeArgs.contractAddress,
      fakeArgs.ownerAddress,
    );

    const roomName = `session::${fakeArgs.documentId}__${fakeSessionResponse.sessionDid}`;

    expect(fakeSocket.to).toHaveBeenCalledWith(roomName);
    expect(fakeBroadcastOperator.emit).toHaveBeenCalledWith("/session/terminated", {
      roomId: fakeArgs.documentId,
    });

    expect(fetchSocketsResponse[0].leave).toHaveBeenCalledWith(roomName);
    expect(fetchSocketsResponse[0].data.authenticated).toBe(false);
    expect(fakeSessionManager.terminateSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeSessionResponse.sessionDid
    );

    const callbackResponse = {
      status: true,
      statusCode: 200,
      data: { message: "Session terminated" },
    };
    expect(callback).toHaveBeenCalledWith(callbackResponse);
  });

  it("uses the TARGET session's own sessionDid, not the calling socket's, when terminating cross-appType", async () => {
    // Regression test: a socket last-authenticated to a "dsheet" session must not be able to
    // use its own socket.data when terminating a DIFFERENT target session/document
    // that is actually a "ddoc". terminateSession must be scoped to the target session's
    // own identity, not whatever the calling socket happens to be.
    const fetchSocketsResponse = [
      {
        id: "peer-1",
        data: { authenticated: true },
        leave: vi.fn(),
      },
    ];
    const fakeIO = createFakeIO(fetchSocketsResponse);

    const fakeBroadcastOperator = { emit: vi.fn() };
    const fakeSocket = createFakeSocket(fakeBroadcastOperator);
    // Calling socket is authenticated as a "dsheet" session.
    (fakeSocket.data as { appType: "ddoc" | "dsheet" }).appType = "dsheet";

    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    // Target session (the one actually being terminated) is a "ddoc" session.
    const fakeSessionResponse = {
      sessionDid: fakeArgs.sessionDid,
      ownerDid: "match-owner-did",
      appType: "ddoc" as const,
    };
    const ownerDidResponse = "match-owner-did";

    fakeSessionManager.getSession.mockResolvedValue(fakeSessionResponse);
    fakeAuthService.verifyOwnerToken.mockResolvedValue(ownerDidResponse);
    fakeSessionManager.terminateSession.mockResolvedValue(undefined);

    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    expect(fakeSessionManager.terminateSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeSessionResponse.sessionDid
    );
  });

  it("lets the owner terminate after a rotation (heal instead of 401)", async () => {
    const fetchSocketsResponse: any[] = [];
    const fakeIO = createFakeIO(fetchSocketsResponse);
    const fakeBroadcastOperator = { emit: vi.fn() };
    const fakeSocket = createFakeSocket(fakeBroadcastOperator);

    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    const fakeSessionResponse = {
      sessionDid: fakeArgs.sessionDid,
      ownerDid: "did:key:old",
      portalAddress: "0x0000000000000000000000000000000000000002",
      appType: "ddoc" as const,
    };
    fakeSessionManager.getSession.mockResolvedValue(fakeSessionResponse);
    fakeAuthService.verifyOwnerToken.mockResolvedValue("did:key:new");
    fakeSessionManager.terminateSession.mockResolvedValue(undefined);

    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    expect(fakeSessionManager.updateSessionOwnerDid).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeSessionResponse.sessionDid,
      "did:key:new"
    );
    expect(fakeSessionManager.terminateSession).toHaveBeenCalledWith(
      fakeArgs.documentId,
      fakeSessionResponse.sessionDid
    );
    expect(callback).toHaveBeenCalledWith({
      status: true,
      statusCode: 200,
      data: { message: "Session terminated" },
    });
  });

  it("returns 500 when an unexpected error occurs in terminate session handler", async () => {
    const fakeIO = createFakeIO();
    const fakeSocket = createFakeSocket();
    const fakeArgs = {
      documentId: "test-document-id",
      sessionDid: "test-session-did",
      ownerToken: "test-owner-token",
      ownerAddress: "0x0000000000000000000000000000000000000001",
      contractAddress: "0x0000000000000000000000000000000000000002",
    };
    const callback = vi.fn();

    fakeSessionManager.getSession.mockRejectedValue(new Error("db error"));

    await handleTerminateSession(deps, fakeIO, fakeSocket, fakeArgs, callback);

    expect(callback).toHaveBeenCalledWith({
      status: false,
      statusCode: 500,
      error: "Internal server error",
      errorCode: ErrorCode.INTERNAL_ERROR,
    });
  });
});

