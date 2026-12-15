import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const readContract = vi.fn();
const getDocumentAnchor = vi.fn();
const getMoveRecord = vi.fn();
const mockConfig = vi.hoisted(() => ({
  collaborator: { factoryAddress: "0x00000000000000000000000000000000000000fa" as string | undefined },
}));
vi.mock("../../config", () => ({ config: mockConfig }));
const loggerError = vi.hoisted(() => vi.fn());
vi.mock("../../services/logger", () => ({ logger: { error: loggerError, warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../utils/contract", () => ({ PUBLISHED_CHECK_ABI: [] }));
vi.mock("../../utils/collaborator-client", () => ({
  collaboratorClient: { readContract: (...a: unknown[]) => readContract(...a) },
}));
vi.mock("../../services/mongodb-store", () => ({
  mongodbStore: {
    getDocumentAnchor: (...a: unknown[]) => getDocumentAnchor(...a),
    getMoveRecord: (...a: unknown[]) => getMoveRecord(...a),
  },
}));

import { zeroAddress } from "viem";
import {
  findOnChainFileId,
  getCollaboratorProxy,
  getCollaboratorRoom,
  isRoomOwner,
  markNoProxyAuthenticated,
  readCollaboratorAccount,
  readPortalOwner,
} from "../../utils/collaborator";

const PROXY = "0x0000000000000000000000000000000000000Bb1";
const MEMBER = "0x0000000000000000000000000000000000000A11";
const AGENT = "0x0000000000000000000000000000000000000A22";
const OTHER = "0x0000000000000000000000000000000000000A33";
const portal = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
// A proxy per room, so one case's kept reads never answer another's.
const proxyFor = (n: number) => `0x${(0xb000 + n).toString(16).padStart(40, "0")}` as `0x${string}`;

type Read = { functionName: string; args: unknown[] };
type Account = { did?: string; live?: boolean; agent?: [string, boolean, boolean] };
const chain = (state: {
  proxy?: string;
  fileIdByName?: Record<string, bigint>;
  nameById?: Record<string, string>;
  accounts?: Record<string, Account>;
  creators?: Record<string, string>;
  admins?: string[];
  owner?: string;
  ownerDid?: string;
}) =>
  readContract.mockImplementation(async ({ functionName, args }: Read) => {
    const at = (a: unknown) => state.accounts?.[String(a).toLowerCase()] ?? {};
    if (functionName === "proxyOf") return state.proxy ?? zeroAddress;
    if (functionName === "owner" && state.owner) return state.owner;
    if (functionName === "collaboratorKeys" && state.owner) return args[0] === state.owner ? (state.ownerDid ?? "") : "";
    if (functionName === "appFileIdToFileId") return state.fileIdByName?.[args[0] as string] ?? BigInt(0);
    if (functionName === "files") return [state.nameById?.[String(args[0])] ?? "", 0, "", "", "", BigInt(0), zeroAddress];
    if (functionName === "didOf") return at(args[0]).did ?? "";
    if (functionName === "isMember") return at(args[0]).live === true;
    if (functionName === "agentOf") return at(args[0]).agent ?? [zeroAddress, false, false];
    if (functionName === "creatorOf") return [state.creators?.[String(args[0])] ?? zeroAddress, zeroAddress];
    if (functionName === "canAdmin") return state.admins?.includes(args[1] as string) ?? false;
    throw new Error(`unexpected read ${functionName}`);
  });
const key = (a: string) => a.toLowerCase();

const readsOf = (name: string) => readContract.mock.calls.filter(([r]) => (r as Read).functionName === name).length;

beforeEach(() => {
  readContract.mockReset();
  getDocumentAnchor.mockReset();
  getMoveRecord.mockReset();
  getMoveRecord.mockResolvedValue(null);
  mockConfig.collaborator.factoryAddress = "0x00000000000000000000000000000000000000fa";
});
afterEach(() => {
  vi.useRealTimers();
});

describe("getCollaboratorProxy", () => {
  it("returns null without a read when the factory address is unset", async () => {
    mockConfig.collaborator.factoryAddress = undefined;
    await expect(getCollaboratorProxy(portal(1))).resolves.toBeNull();
    expect(readContract).not.toHaveBeenCalled();
  });

  it("keeps a found proxy", async () => {
    chain({ proxy: PROXY });
    await getCollaboratorProxy(portal(2));
    await expect(getCollaboratorProxy(portal(2))).resolves.toBe(PROXY);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it("keeps 'no proxy' for 30 seconds", async () => {
    vi.useFakeTimers();
    chain({});
    await getCollaboratorProxy(portal(3));
    await getCollaboratorProxy(portal(3));
    expect(readContract).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(31_000);
    await getCollaboratorProxy(portal(3));
    expect(readContract).toHaveBeenCalledTimes(2);
  });

  it("rejects on a failed read and keeps nothing", async () => {
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(4))).rejects.toThrow("rpc down");
    chain({ proxy: PROXY });
    await expect(getCollaboratorProxy(portal(4))).resolves.toBe(PROXY);
  });

  it("keeps today's path for a day when the read fails on a Portal seen without a proxy", async () => {
    vi.useFakeTimers();
    chain({});
    await expect(getCollaboratorProxy(portal(6))).resolves.toBeNull();
    markNoProxyAuthenticated(portal(6));
    vi.advanceTimersByTime(31_000);
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(6))).resolves.toBeNull();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(6))).rejects.toThrow("rpc down");
  });

  it("writes no marker for an unauthenticated zero read", async () => {
    vi.useFakeTimers();
    chain({});
    await expect(getCollaboratorProxy(portal(7))).resolves.toBeNull();
    vi.advanceTimersByTime(31_000);
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(7))).rejects.toThrow("rpc down");
  });

  it("does not extend the marker when authenticating on the fallback", async () => {
    vi.useFakeTimers();
    chain({});
    await getCollaboratorProxy(portal(8));
    markNoProxyAuthenticated(portal(8));
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);
    markNoProxyAuthenticated(portal(8));
    vi.advanceTimersByTime(13 * 60 * 60 * 1000);
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(8))).rejects.toThrow("rpc down");
  });

  it("clears the marker when a proxy is found", async () => {
    vi.useFakeTimers();
    chain({});
    await getCollaboratorProxy(portal(9));
    markNoProxyAuthenticated(portal(9));
    vi.advanceTimersByTime(31_000);
    chain({ proxy: PROXY });
    await getCollaboratorProxy(portal(9));
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(9))).resolves.toBe(PROXY);
  });

  it("does nothing when the factory is unset", () => {
    mockConfig.collaborator.factoryAddress = undefined;
    expect(() => markNoProxyAuthenticated(portal(10))).not.toThrow();
  });

  it("with fresh, reads past a kept 'no proxy' and finds a new proxy", async () => {
    chain({});
    await expect(getCollaboratorProxy(portal(30))).resolves.toBeNull();
    await expect(getCollaboratorProxy(portal(30))).resolves.toBeNull();
    expect(readContract).toHaveBeenCalledTimes(1);
    chain({ proxy: PROXY });
    await expect(getCollaboratorProxy(portal(30), { fresh: true })).resolves.toBe(PROXY);
    expect(readContract).toHaveBeenCalledTimes(2);
    await expect(getCollaboratorProxy(portal(30), { fresh: true })).resolves.toBe(PROXY);
    expect(readContract).toHaveBeenCalledTimes(2);
  });

  it("with fresh, keeps the day fallback on a failed read and throws without it", async () => {
    chain({});
    await getCollaboratorProxy(portal(31));
    markNoProxyAuthenticated(portal(31));
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(31), { fresh: true })).resolves.toBeNull();
    expect(readContract).toHaveBeenCalledTimes(2);
    readContract.mockRejectedValueOnce(new Error("rpc down"));
    await expect(getCollaboratorProxy(portal(32), { fresh: true })).rejects.toThrow("rpc down");
  });
});

describe("readCollaboratorAccount", () => {
  it("keeps an active answer for 60 seconds, unless asked fresh", async () => {
    vi.useFakeTimers();
    chain({ accounts: { [key(MEMBER)]: { did: "did:key:zA", live: true } } });
    await expect(readCollaboratorAccount(PROXY, MEMBER)).resolves.toEqual({ did: "did:key:zA", member: true, agent: null });
    await readCollaboratorAccount(PROXY, MEMBER);
    expect(readContract).toHaveBeenCalledTimes(2);
    await readCollaboratorAccount(PROXY, MEMBER, { fresh: true });
    expect(readContract).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(61_000);
    await readCollaboratorAccount(PROXY, MEMBER);
    expect(readContract).toHaveBeenCalledTimes(6);
  });
});

describe("findOnChainFileId", () => {
  it("treats a 0 lookup as missing unless file 0 carries the name", async () => {
    chain({ nameById: { "0": "first-file" } });
    await expect(findOnChainFileId(portal(5), "not-published")).resolves.toBeNull();
    await expect(findOnChainFileId(portal(5), "first-file")).resolves.toBe(0n);
  });

  it("finds no file for an empty name, without a read", async () => {
    chain({});
    await expect(findOnChainFileId(portal(33), "", { fresh: true })).resolves.toBeNull();
    expect(readContract).not.toHaveBeenCalled();
  });
});

describe("isRoomOwner", () => {
  const room = (n: number, creatorDid: string | null = "did:key:zCreator") => ({
    proxy: proxyFor(n),
    portal: portal(n),
    onChainName: "doc-1",
    creatorDid,
  });
  const caller = (did: string, address: string = MEMBER) => ({ did, address: address.toLowerCase() });

  it("before the file is on-chain, is the creator's DID while it is an active member's", async () => {
    chain({
      accounts: {
        [key(MEMBER)]: { did: "did:key:zCreator", live: true },
        [key(OTHER)]: { did: "did:key:zOtherMember", live: true },
      },
    });
    await expect(isRoomOwner(room(10), caller("did:key:zCreator"), { fresh: true })).resolves.toBe(true);
    await expect(isRoomOwner(room(10), caller("did:key:zOtherMember", OTHER), { fresh: true })).resolves.toBe(false);
  });

  it("before the file is on-chain, drops a suspended creator", async () => {
    chain({ accounts: { [key(MEMBER)]: { did: "did:key:zCreator", live: false } } });
    await expect(isRoomOwner(room(11), caller("did:key:zCreator"), { fresh: true })).resolves.toBe(false);
  });

  it("never makes an agent DID the owner before the file is on-chain", async () => {
    chain({ accounts: { [key(AGENT)]: { did: "did:key:zAgent", agent: [MEMBER, true, true] } } });
    await expect(
      isRoomOwner(room(12, "did:key:zAgent"), caller("did:key:zAgent", AGENT), { fresh: true })
    ).resolves.toBe(false);
  });

  describe("once the file is on-chain", () => {
    const OWNER = "0x00000000000000000000000000000000000000c1";
    // MEMBER is the recorded creator and a live member under the pinned DID.
    const onChain = (admins: string[], ownerDid?: string, live = true) =>
      chain({
        fileIdByName: { "doc-1": BigInt(4) },
        nameById: { "4": "doc-1" },
        admins,
        owner: OWNER,
        ownerDid,
        creators: { "4": MEMBER },
        accounts: { [key(MEMBER)]: { did: "did:key:zCreator", live } },
      });

    it("denies a front-runner who passes canAdmin but is neither creator nor Portal owner", async () => {
      onChain(["did:key:zFrontRunner"], "did:key:zPortalOwner");
      await expect(isRoomOwner(room(13), caller("did:key:zFrontRunner", OTHER), { fresh: true })).resolves.toBe(false);
    });

    it("allows the recorded creator at its own address without reading the Portal owner", async () => {
      onChain([], "did:key:zPortalOwner");
      await expect(isRoomOwner(room(14), caller("did:key:zCreator"), { fresh: true })).resolves.toBe(true);
      expect(readsOf("owner")).toBe(0);
      expect(readsOf("collaboratorKeys")).toBe(0);
    });

    it("denies the creator once it is no longer a live member", async () => {
      onChain(["did:key:zCreator"], undefined, false);
      await expect(isRoomOwner(room(15), caller("did:key:zCreator"), { fresh: true })).resolves.toBe(false);
    });

    it("allows the Portal owner with canAdmin, reading the owner's own key on the Collaborator client", async () => {
      onChain(["did:key:zPortalOwner"], "did:key:zPortalOwner");
      await expect(isRoomOwner(room(16), caller("did:key:zPortalOwner", OWNER), { fresh: true })).resolves.toBe(true);
      expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: portal(16), functionName: "owner" }));
      expect(readContract).toHaveBeenCalledWith(
        expect.objectContaining({ address: portal(16), functionName: "collaboratorKeys", args: [OWNER] })
      );
    });

    it("denies the Portal owner without canAdmin", async () => {
      onChain([], "did:key:zPortalOwner");
      await expect(isRoomOwner(room(17), caller("did:key:zPortalOwner", OWNER), { fresh: true })).resolves.toBe(false);
    });

    it("denies when the owner's collaboratorKeys does not match the DID", async () => {
      onChain(["did:key:zPortalOwner"], "did:key:zSomeoneElse");
      await expect(isRoomOwner(room(18), caller("did:key:zPortalOwner", OWNER), { fresh: true })).resolves.toBe(false);
    });

    it("never allows on a failed owner read, and keeps nothing from it", async () => {
      onChain(["did:key:zPortalOwner"], "did:key:zPortalOwner");
      const fallThrough = readContract.getMockImplementation()!;
      readContract.mockImplementation(async (r: Read) => {
        if (r.functionName === "owner") throw new Error("rpc down");
        return fallThrough(r);
      });
      await expect(isRoomOwner(room(19), caller("did:key:zPortalOwner", OWNER))).rejects.toThrow("rpc down");
      readContract.mockImplementation(async (r: Read) => {
        if (r.functionName === "collaboratorKeys") throw new Error("rpc down");
        return fallThrough(r);
      });
      await expect(isRoomOwner(room(19), caller("did:key:zPortalOwner", OWNER))).rejects.toThrow("rpc down");
      readContract.mockImplementation(fallThrough);
      await expect(isRoomOwner(room(19), caller("did:key:zPortalOwner", OWNER))).resolves.toBe(true);
    });

    it("with no pinned creator, the recorded creator decides, never canAdmin alone", async () => {
      onChain(["did:key:zAnyone", "did:key:zCreator"]);
      await expect(isRoomOwner(room(20, null), caller("did:key:zCreator"), { fresh: true })).resolves.toBe(true);
      expect(readsOf("owner")).toBe(0);
      await expect(isRoomOwner(room(20, null), caller("did:key:zAnyone", OTHER), { fresh: true })).resolves.toBe(false);
    });

    it("keeps the Portal owner's DID for the per-op recheck, and reads it again when asked fresh", async () => {
      onChain(["did:key:zPortalOwner"], "did:key:zPortalOwner");
      await expect(isRoomOwner(room(34), caller("did:key:zPortalOwner", OWNER))).resolves.toBe(true);
      await expect(isRoomOwner(room(34), caller("did:key:zPortalOwner", OWNER))).resolves.toBe(true);
      expect(readsOf("owner")).toBe(1);
      expect(readsOf("collaboratorKeys")).toBe(1);
      await expect(isRoomOwner(room(34), caller("did:key:zPortalOwner", OWNER), { fresh: true })).resolves.toBe(true);
      expect(readsOf("owner")).toBe(2);
      expect(readsOf("collaboratorKeys")).toBe(2);
    });

    it("drops a kept Portal owner after 60 seconds", async () => {
      vi.useFakeTimers();
      onChain(["did:key:zPortalOwner"], "did:key:zPortalOwner");
      await readPortalOwner(portal(35));
      await readPortalOwner(portal(35));
      expect(readsOf("owner")).toBe(1);
      vi.advanceTimersByTime(61_000);
      await expect(readPortalOwner(portal(35))).resolves.toEqual({ address: OWNER, did: "did:key:zPortalOwner" });
      expect(readsOf("owner")).toBe(2);
    });

    it("with an address, stops after owner() when the owner is another address", async () => {
      onChain([], "did:key:zPortalOwner");
      await expect(readPortalOwner(portal(40), { fresh: true, address: MEMBER })).resolves.toBeNull();
      expect(readsOf("owner")).toBe(1);
      expect(readsOf("collaboratorKeys")).toBe(0);
      await expect(readPortalOwner(portal(40), { fresh: true, address: OWNER.toUpperCase().replace("0X", "0x") })).resolves.toEqual({
        address: OWNER,
        did: "did:key:zPortalOwner",
      });
      expect(readsOf("collaboratorKeys")).toBe(1);
      await expect(readPortalOwner(portal(40), { address: MEMBER })).resolves.toBeNull();
      expect(readsOf("owner")).toBe(2);
    });

    it("a fresh read that finds another owner replaces the kept owner for the recheck", async () => {
      const NEW_OWNER = "0x00000000000000000000000000000000000000c2";
      onChain(["did:key:zPortalOwner"], "did:key:zPortalOwner");
      await expect(isRoomOwner(room(41), caller("did:key:zPortalOwner", OWNER))).resolves.toBe(true);
      chain({
        fileIdByName: { "doc-1": BigInt(4) },
        nameById: { "4": "doc-1" },
        admins: ["did:key:zPortalOwner"],
        owner: NEW_OWNER,
        ownerDid: "did:key:zNewOwner",
        creators: { "4": MEMBER },
        accounts: { [key(MEMBER)]: { did: "did:key:zCreator", live: true } },
      });
      await expect(readPortalOwner(portal(41), { fresh: true, address: MEMBER })).resolves.toBeNull();
      await expect(isRoomOwner(room(41), caller("did:key:zPortalOwner", OWNER))).resolves.toBe(false);
      expect(readsOf("owner")).toBe(2);
    });

    it("does not read the owner again for a caller already proven the Portal owner, but still needs canAdmin", async () => {
      onChain(["did:key:zPortalOwner"], "did:key:zPortalOwner");
      await expect(
        isRoomOwner(room(36), caller("did:key:zPortalOwner", OWNER), { fresh: true, portalOwner: true })
      ).resolves.toBe(true);
      expect(readsOf("owner")).toBe(0);
      onChain([], "did:key:zPortalOwner");
      await expect(
        isRoomOwner(room(37), caller("did:key:zPortalOwner", OWNER), { fresh: true, portalOwner: true })
      ).resolves.toBe(false);
    });
  });

  it("a proven Portal owner is not the owner before the file is on-chain", async () => {
    chain({ accounts: { [key(MEMBER)]: { did: "did:key:zPortalOwner", live: true } } });
    await expect(
      isRoomOwner(room(38), caller("did:key:zPortalOwner"), { fresh: true, portalOwner: true })
    ).resolves.toBe(false);
  });
});

describe("getCollaboratorRoom", () => {
  it("takes the on-chain name and creator from the pinned document", async () => {
    chain({ proxy: PROXY });
    getDocumentAnchor.mockResolvedValue({ ddocId: "opaque-onchain-id", ownerDid: "did:key:zCreator" });
    await expect(getCollaboratorRoom("0xOffchainId", portal(20))).resolves.toEqual({
      proxy: PROXY,
      portal: portal(20),
      onChainName: "opaque-onchain-id",
      creatorDid: "did:key:zCreator",
      preMove: false,
      creatorIdentityDid: null,
      anchorPortal: null,
      contractPinned: false,
      ownerAddress: null,
    });
  });

  it("ignores a caller-supplied ddocId when the pinned row has none", async () => {
    chain({ proxy: PROXY });
    getDocumentAnchor.mockResolvedValue({ ddocId: null, ownerDid: "did:key:zCreator" });
    const room = await getCollaboratorRoom("0xOffchainId", portal(21), "someone-elses-file");
    expect(room?.onChainName).toBe("0xOffchainId");
  });

  it("reads the mode past a kept 'no proxy' when asked fresh", async () => {
    chain({});
    await expect(getCollaboratorRoom("doc-x", portal(39))).resolves.toBeNull();
    chain({ proxy: PROXY });
    getDocumentAnchor.mockResolvedValue(null);
    await expect(getCollaboratorRoom("doc-x", portal(39))).resolves.toBeNull();
    await expect(getCollaboratorRoom("doc-x", portal(39), null, { fresh: true })).resolves.toMatchObject({ proxy: PROXY });
  });

  it("uses the caller's ddocId when no row exists", async () => {
    chain({ proxy: PROXY });
    getDocumentAnchor.mockResolvedValue(null);
    const room = await getCollaboratorRoom("0xOffchainId", portal(22), "file-1");
    expect(room?.onChainName).toBe("file-1");
  });
});

describe("a malformed factory address", () => {
  afterEach(() => {
    mockConfig.collaborator.factoryAddress = "0x00000000000000000000000000000000000000fa";
  });

  it("logs once per process, stays inert and never logs the value", async () => {
    mockConfig.collaborator.factoryAddress = "not-an-address";
    await expect(getCollaboratorProxy(portal(901))).resolves.toBeNull();
    await expect(getCollaboratorProxy(portal(902))).resolves.toBeNull();
    expect(loggerError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain("not-an-address");
    expect(readContract).not.toHaveBeenCalled();
  });
});
