import { afterEach, describe, expect, it, vi } from "vitest";
import { postEditActivity } from "../../utils/indexer-client";

const params = {
  indexerUrl: "https://indexer.example/",
  indexerOrigin: "https://app.example",
  apiKey: "k",
  items: [
    { portalAddress: "0xp", appFileId: "a", editedAt: 1 },
    { portalAddress: "0xp", appFileId: "b", editedAt: 2 },
  ],
};

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: status < 300, status, json: async () => body }));

describe("postEditActivity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the items with the origin and key headers and returns the statuses", async () => {
    answer(200, { results: [{ status: "applied" }, { status: "notFound" }] });
    expect(await postEditActivity(params)).toEqual(["applied", "notFound"]);
    const [url, init] = (fetch as any).mock.calls[0];
    expect(url).toBe("https://indexer.example/ddoc/edit-activity");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ origin: "https://app.example", "x-api-key": "k" });
    expect(JSON.parse(init.body)).toEqual({ items: params.items });
  });

  it("throws on a non-2xx answer", async () => {
    answer(401, { message: "unauthorized" });
    await expect(postEditActivity(params)).rejects.toThrow("401");
  });

  it("throws when the results do not line up with the items", async () => {
    answer(200, { results: [{ status: "applied" }] });
    await expect(postEditActivity(params)).rejects.toThrow();
  });

  it("throws on an unknown status", async () => {
    answer(200, { results: [{ status: "applied" }, { status: "maybe" }] });
    await expect(postEditActivity(params)).rejects.toThrow();
  });
});
