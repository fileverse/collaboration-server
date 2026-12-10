import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createShareIntentCreateHandler,
  createShareIntentPatchHandler,
  createShareIntentListHandler,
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
  let deps: any;
  beforeEach(() => {
    vi.clearAllMocks();
    deps = {
      authService: { verifyOwnerOp: vi.fn().mockResolvedValue(true) },
      sessionManager: {
        getSession: vi
          .fn()
          .mockResolvedValue({ sessionDid: "s", ownerDid: "od", ownerIdentityDid: "oid" }),
      },
      shareIntentStore: {
        createIntent: vi.fn(),
        patchIntent: vi.fn(),
        listIntents: vi.fn(),
      },
    };
  });

  const ownerBody = { sessionDid: "s", identityToken: "tok" };
  const holder = "tab-1";

  describe("POST intents", () => {
    it("400s on a malformed intent before touching auth", async () => {
      const r = res();
      await createShareIntentCreateHandler(deps)(
        {
          params: { documentId: "doc-1" },
          body: { ...ownerBody, intent: { id: "i-1", kind: "nope", delta: "x" } },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.authService.verifyOwnerOp).not.toHaveBeenCalled();
    });

    it("404s when the session is unknown and 403s when the owner proof fails", async () => {
      const body = { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "x" } };
      deps.sessionManager.getSession.mockResolvedValueOnce(null);
      let r = res();
      await createShareIntentCreateHandler(deps)(
        { params: { documentId: "doc-1" }, body } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(404);

      deps.authService.verifyOwnerOp.mockResolvedValueOnce(false);
      r = res();
      await createShareIntentCreateHandler(deps)(
        { params: { documentId: "doc-1" }, body } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(403);
      expect(deps.shareIntentStore.createIntent).not.toHaveBeenCalled();
    });

    it("stores the intent with the bound owner proof and returns the stored row", async () => {
      const stored = intentRow();
      deps.shareIntentStore.createIntent.mockResolvedValue({ created: true, intent: stored });
      const r = res();
      await createShareIntentCreateHandler(deps)(
        {
          params: { documentId: "doc-1" },
          body: {
            ...ownerBody,
            intent: {
              id: "i-1",
              kind: "add",
              delta: "sealed",
              baseGateHash: "bafy",
              state: "admitted",
            },
          },
        } as any,
        r
      );
      expect(deps.authService.verifyOwnerOp).toHaveBeenCalledWith(
        expect.objectContaining({
          ddocId: "doc-1",
          boundOwnerIdentityDid: "oid",
          identityToken: "tok",
        })
      );
      expect(deps.shareIntentStore.createIntent).toHaveBeenCalledWith({
        id: "i-1",
        documentId: "doc-1",
        kind: "add",
        delta: "sealed",
        baseGateHash: "bafy",
        state: "admitted",
      });
      expect(r.status).toHaveBeenCalledWith(200);
      expect(r.json).toHaveBeenCalledWith({ ok: true, created: true, intent: stored });
    });

    it("replays an existing id as created:false", async () => {
      deps.shareIntentStore.createIntent.mockResolvedValue({ created: false, intent: intentRow() });
      const r = res();
      await createShareIntentCreateHandler(deps)(
        {
          params: { documentId: "doc-1" },
          body: { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "sealed" } },
        } as any,
        r
      );
      expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ created: false }));
    });

    it("409s when the store refuses the id", async () => {
      deps.shareIntentStore.createIntent.mockRejectedValue(new ShareIntentConflictError("taken"));
      const r = res();
      await createShareIntentCreateHandler(deps)(
        {
          params: { documentId: "doc-1" },
          body: { ...ownerBody, intent: { id: "i-1", kind: "add", delta: "sealed" } },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(409);
    });
  });

  describe("PATCH intents/:intentId", () => {
    it("moves the state and keeps the hash", async () => {
      const updated = intentRow({ state: "anchoring", userOpHash: "0xabc" });
      deps.shareIntentStore.patchIntent.mockResolvedValue(updated);
      const r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "anchoring", holder, userOpHash: "0xabc" },
        } as any,
        r
      );
      expect(deps.shareIntentStore.patchIntent).toHaveBeenCalledWith("doc-1", "i-1", {
        state: "anchoring",
        holder,
        userOpHash: "0xabc",
      });
      expect(r.json).toHaveBeenCalledWith({ ok: true, intent: updated });
      expect(r.status).toHaveBeenCalledWith(200);
    });

    it("404s for an unknown intent and 409s on a refused transition", async () => {
      deps.shareIntentStore.patchIntent.mockResolvedValueOnce(null);
      let r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "nope" },
          body: { ...ownerBody, state: "settled" },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(404);

      deps.shareIntentStore.patchIntent.mockRejectedValueOnce(
        new ShareIntentConflictError("cannot move")
      );
      r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "queued" },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(409);
    });

    it("400s an anchoring move without the user-operation hash the sweep needs", async () => {
      const r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "anchoring", holder },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.shareIntentStore.patchIntent).not.toHaveBeenCalled();
    });

    it("passes a well-formed postAnchor through and 400s a malformed one before auth", async () => {
      const postAnchor = {
        calls: [
          {
            kind: "revoke",
            docId: "d",
            idHash: "h",
            epoch: 2,
            addToDenylist: true,
            ownerUcan: "o",
            identityUcan: "i",
          },
        ],
      };
      deps.shareIntentStore.patchIntent.mockResolvedValue(intentRow({ state: "admitted" }));
      let r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "admitted", holder, postAnchor },
        } as any,
        r
      );
      expect(deps.shareIntentStore.patchIntent).toHaveBeenCalledWith("doc-1", "i-1", {
        state: "admitted",
        holder,
        postAnchor,
      });
      expect(r.status).toHaveBeenCalledWith(200);

      deps.authService.verifyOwnerOp.mockClear();
      r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: {
            ...ownerBody,
            state: "admitted",
            holder,
            postAnchor: { calls: [{ kind: "revoke", docId: "d", idHash: "h", epoch: 0 }] },
          },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.authService.verifyOwnerOp).not.toHaveBeenCalled();
    });

    it("requires the device's holder id on admitted and anchoring, so the row can be leased to it", async () => {
      for (const state of ["admitted", "anchoring"]) {
        const r = res();
        await createShareIntentPatchHandler(deps)(
          {
            params: { documentId: "doc-1", intentId: "i-1" },
            body: { ...ownerBody, state, userOpHash: "0x1" },
          } as any,
          r
        );
        expect(r.status).toHaveBeenCalledWith(400);
      }
      expect(deps.authService.verifyOwnerOp).not.toHaveBeenCalled();
    });

    it("takes a rewritten delta with admitted only, and passes it and the holder through", async () => {
      deps.shareIntentStore.patchIntent.mockResolvedValue(
        intentRow({ state: "admitted", delta: "resealed" })
      );
      let r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "admitted", holder, delta: "resealed" },
        } as any,
        r
      );
      expect(deps.shareIntentStore.patchIntent).toHaveBeenCalledWith("doc-1", "i-1", {
        state: "admitted",
        holder,
        delta: "resealed",
      });
      expect(r.status).toHaveBeenCalledWith(200);

      r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "settled", delta: "resealed" },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
    });

    it("400s on an unknown state without touching auth", async () => {
      const r = res();
      await createShareIntentPatchHandler(deps)(
        {
          params: { documentId: "doc-1", intentId: "i-1" },
          body: { ...ownerBody, state: "done" },
        } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
      expect(deps.authService.verifyOwnerOp).not.toHaveBeenCalled();
    });
  });

  describe("POST intents/list", () => {
    it("returns the open and failed intents for the proven owner, settled ones only on request", async () => {
      const rows = [intentRow({ seq: 3 }), intentRow({ id: "i-2", seq: 4 })];
      deps.shareIntentStore.listIntents.mockResolvedValue(rows);
      let r = res();
      await createShareIntentListHandler(deps)(
        { params: { documentId: "doc-1" }, body: ownerBody } as any,
        r
      );
      expect(deps.shareIntentStore.listIntents).toHaveBeenCalledWith("doc-1", {
        includeSettled: false,
      });
      expect(r.json).toHaveBeenCalledWith({ ok: true, intents: rows });

      r = res();
      await createShareIntentListHandler(deps)(
        { params: { documentId: "doc-1" }, body: { ...ownerBody, includeSettled: true } } as any,
        r
      );
      expect(deps.shareIntentStore.listIntents).toHaveBeenLastCalledWith("doc-1", {
        includeSettled: true,
      });

      r = res();
      await createShareIntentListHandler(deps)(
        { params: { documentId: "doc-1" }, body: { ...ownerBody, includeSettled: "yes" } } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(400);
    });

    it("403s a non-owner", async () => {
      deps.authService.verifyOwnerOp.mockResolvedValueOnce(false);
      const r = res();
      await createShareIntentListHandler(deps)(
        { params: { documentId: "doc-1" }, body: ownerBody } as any,
        r
      );
      expect(r.status).toHaveBeenCalledWith(403);
      expect(deps.shareIntentStore.listIntents).not.toHaveBeenCalled();
    });
  });
});
