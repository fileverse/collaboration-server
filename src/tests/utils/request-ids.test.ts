import { describe, it, expect, vi } from "vitest";
import { hasNonStringId, rejectNonStringIds } from "../../utils/request-ids";

describe("hasNonStringId", () => {
  it.each([
    [{ documentId: { $ne: null } }, true],
    [{ sessionDid: ["a", "b"] }, true],
    [{ documentId: 5 }, true],
    [{ documentId: "doc", sessionDid: "did:key:z" }, false],
    [{ documentId: null }, false],
    [{}, false],
    [undefined, false],
  ])("%j -> %s", (source, expected) => {
    expect(hasNonStringId(source)).toBe(expected);
  });
});

describe("rejectNonStringIds", () => {
  const run = (req: { body?: unknown; query?: unknown }) => {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    const next = vi.fn();
    rejectNonStringIds(req as never, res as never, next);
    return { res, next };
  };

  it("refuses an operator in the body or the query", () => {
    for (const req of [{ body: { sessionDid: { $ne: null } } }, { query: { sessionDid: { $gt: "" } } }]) {
      const { res, next } = run(req);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    }
  });

  it("passes string ids on", () => {
    const { res, next } = run({ body: { sessionDid: "did:key:z" }, query: { sessionDid: "did:key:z" } });
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });
});
