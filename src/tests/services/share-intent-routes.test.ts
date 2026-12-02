import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createShareIntentCreateHandler,
  createShareIntentPatchHandler,
  createShareIntentListHandler,
  pushIntentUpdate,
} from "../../services/share-intent-routes";
import { ShareIntentConflictError } from "../../services/share-intent-store";

function res() {
  const r: any = {};
  r.status = vi.fn(() => r);
  r.json = vi.fn(() => r);
  return r;
}

const intentRow = (over: Partial<Record<string, unknown>> = {}) => ({
  id: "i-1",
  documentId: "doc-1",
  seq: 1,
  kind: "add",
  delta: "sealed",
  baseGateHash: "bafy",
  state: "queued",
  userOpHash: null,
  error: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

describe("share intent routes", () => {
  let deps: any, io: any, emit: any;
  beforeEach(() => {
    vi.clearAllMocks();
    emit = vi.fn();
    io = { to: vi.fn(() => ({ emit })) };
    deps = {
      authService: { verifyOwnerOp: vi.fn().mockResolvedValue(true) },
      sessionManager: {
        getSession: vi.fn().mockResolvedValue({ sessionDid: "s", ownerDid: "od", ownerIdentityDid: "oid" }),
        getNonTerminatedSessionsForDocument: vi.fn().mockResolvedValue([{ sessionDid: "s" }, { sessionDid: "s2" }]),
      },
      shareIntentStore: {
        createIntent: vi.fn(),
        patchIntent: vi.fn(),
        listIntents: vi.fn(),
      },
    };
  });

  const ownerBody = { sessionDid: "s", identityToken: "tok" };

  describe("POST intents", () => {
    it("400s on a malformed intent before touching auth", async () => {
      const r = res();
      await createShareIntentCreateHandler(deps, io)(
        { params: { documentId: "doc-1" }, body: { ...ownerBody, intent: { id: "i-1", kind: "nope", delta: "x" } } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.authService.verifyOwnerOp).not.toHaveBeenCalled();
    });

    it("404s when the session is unknown and 403s when the owner proof fails", async () => {
      const body = { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "x" } };
      deps.sessionManager.getSession.mockResolvedValueOnce(null);
      let r = res();
      await createShareIntentCreateHandler(deps, io)({ params: { documentId: "doc-1" }, body } as any, r);
      expect(r.status).toHaveBeenCalledWith(404);

      deps.authService.verifyOwnerOp.mockResolvedValueOnce(false);
      r = res();
      await createShareIntentCreateHandler(deps, io)({ params: { documentId: "doc-1" }, body } as any, r);
      expect(r.status).toHaveBeenCalledWith(403);
      expect(deps.shareIntentStore.createIntent).not.toHaveBeenCalled();
    });

    it("stores the intent with the bound owner proof and pushes it to every session room", async () => {
      const stored = intentRow();
      deps.shareIntentStore.createIntent.mockResolvedValue({ created: true, intent: stored });
      const r = res();
      await createShareIntentCreateHandler(deps, io)(
        {
          params: { documentId: "doc-1" },
          body: { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "sealed", baseGateHash: "bafy", state: "admitted" } },
        } as any,
        r
      );
      expect(deps.authService.verifyOwnerOp).toHaveBeenCalledWith(
        expect.objectContaining({ ddocId: "doc-1", boundOwnerIdentityDid: "oid", identityToken: "tok" })
      );
      expect(deps.shareIntentStore.createIntent).toHaveBeenCalledWith({
        id: "i-1", documentId: "doc-1", kind: "add", delta: "sealed", baseGateHash: "bafy", state: "admitted",
      });
      expect(io.to).toHaveBeenCalledTimes(1);
      expect(io.to).toHaveBeenCalledWith(["session::doc-1__s", "session::doc-1__s2"]);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith("/document/intent_update", { roomId: "doc-1", intent: stored });
      expect(r.status).toHaveBeenCalledWith(200);
      expect(r.json).toHaveBeenCalledWith({ ok: true, created: true, intent: stored });
    });

    it("replays an existing id without a second push", async () => {
      deps.shareIntentStore.createIntent.mockResolvedValue({ created: false, intent: intentRow() });
      const r = res();
      await createShareIntentCreateHandler(deps, io)(
        { params: { documentId: "doc-1" }, body: { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "sealed" } } } as any,
        r
      );
      expect(emit).not.toHaveBeenCalled();
      expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ created: false }));
    });

    it("409s when the store refuses the id", async () => {
      deps.shareIntentStore.createIntent.mockRejectedValue(new ShareIntentConflictError("taken"));
      const r = res();
      await createShareIntentCreateHandler(deps, io)(
        { params: { documentId: "doc-1" }, body: { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "sealed" } } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(409);
    });
  });

  describe("PATCH intents/:intentId", () => {
    it("moves the state, keeps the hash, and pushes", async () => {
      const updated = intentRow({ state: "anchoring", userOpHash: "0xabc" });
      deps.shareIntentStore.patchIntent.mockResolvedValue(updated);
      const r = res();
      await createShareIntentPatchHandler(deps, io)(
        { params: { documentId: "doc-1", intentId: "i-1" }, body: { ...ownerBody, state: "anchoring", userOpHash: "0xabc" } } as any,
        r
      );
      expect(deps.shareIntentStore.patchIntent).toHaveBeenCalledWith("doc-1", "i-1", { state: "anchoring", userOpHash: "0xabc" });
      expect(emit).toHaveBeenCalledWith("/document/intent_update", { roomId: "doc-1", intent: updated });
      expect(r.status).toHaveBeenCalledWith(200);
    });

    it("404s for an unknown intent and 409s on a refused transition", async () => {
      deps.shareIntentStore.patchIntent.mockResolvedValueOnce(null);
      let r = res();
      await createShareIntentPatchHandler(deps, io)(
        { params: { documentId: "doc-1", intentId: "nope" }, body: { ...ownerBody, state: "settled" } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(404);

      deps.shareIntentStore.patchIntent.mockRejectedValueOnce(new ShareIntentConflictError("cannot move"));
      r = res();
      await createShareIntentPatchHandler(deps, io)(
        { params: { documentId: "doc-1", intentId: "i-1" }, body: { ...ownerBody, state: "queued" } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(409);
      expect(emit).not.toHaveBeenCalled();
    });

    it("400s an anchoring move without the user-operation hash the sweep needs", async () => {
      const r = res();
      await createShareIntentPatchHandler(deps, io)(
        { params: { documentId: "doc-1", intentId: "i-1" }, body: { ...ownerBody, state: "anchoring" } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.shareIntentStore.patchIntent).not.toHaveBeenCalled();
    });

    it("400s on an unknown state without touching auth", async () => {
      const r = res();
      await createShareIntentPatchHandler(deps, io)(
        { params: { documentId: "doc-1", intentId: "i-1" }, body: { ...ownerBody, state: "done" } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.authService.verifyOwnerOp).not.toHaveBeenCalled();
    });
  });

  describe("POST intents/list", () => {
    it("returns the stream after `since` for the proven owner", async () => {
      const rows = [intentRow({ seq: 3 }), intentRow({ id: "i-2", seq: 4 })];
      deps.shareIntentStore.listIntents.mockResolvedValue(rows);
      const r = res();
      await createShareIntentListHandler(deps)(
        { params: { documentId: "doc-1" }, body: { ...ownerBody, since: 2 } } as any,
        r
      );
      expect(deps.shareIntentStore.listIntents).toHaveBeenCalledWith("doc-1", 2);
      expect(r.json).toHaveBeenCalledWith({ ok: true, intents: rows });
    });

    it("403s a non-owner", async () => {
      deps.authService.verifyOwnerOp.mockResolvedValueOnce(false);
      const r = res();
      await createShareIntentListHandler(deps)({ params: { documentId: "doc-1" }, body: ownerBody } as any, r);
      expect(r.status).toHaveBeenCalledWith(403);
      expect(deps.shareIntentStore.listIntents).not.toHaveBeenCalled();
    });
  });

  it("pushIntentUpdate targets every non-terminated session room in one emit, and none when there are no sessions", async () => {
    await pushIntentUpdate(io, deps.sessionManager, "doc-1", intentRow() as any);
    expect(io.to).toHaveBeenCalledTimes(1);
    expect(io.to).toHaveBeenCalledWith(["session::doc-1__s", "session::doc-1__s2"]);
    deps.sessionManager.getNonTerminatedSessionsForDocument.mockResolvedValueOnce([]);
    await pushIntentUpdate(io, deps.sessionManager, "doc-1", intentRow() as any);
    expect(io.to).toHaveBeenCalledTimes(1);
  });
});
