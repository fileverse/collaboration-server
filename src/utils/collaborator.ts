import NodeCache from "node-cache";
import { getAddress, isAddress, zeroAddress, type Hex } from "viem";
import { config } from "../config";
import { COLLABORATOR_ABI, COLLABORATOR_FACTORY_ABI, PORTAL_OWNER_ABI } from "../abi/collaborator-abi";
import { logger } from "../services/logger";
import { mongodbStore, type MoveRecord } from "../services/mongodb-store";
import type { CollaboratorRoom } from "../types/index";
import { collaboratorClient } from "./collaborator-client";
import { PUBLISHED_CHECK_ABI } from "./contract";

const ACTIVE_TTL_SECONDS = 60;
const NEGATIVE_TTL_SECONDS = 30;
const NO_PROXY_FALLBACK_SECONDS = 24 * 60 * 60;
const answers = new NodeCache({ stdTTL: ACTIVE_TTL_SECONDS });
// A Portal gets at most one proxy, and it never changes, so a found one is kept.
const proxies = new Map<string, Hex>();
// A move record is never removed, so a found one is kept; its members can grow, so it is read again after a minute.
const moveRecords = new Map<string, { record: MoveRecord; at: number }>();
const inflight = new Map<string, Promise<unknown>>();

type ReadOptions = { fresh?: boolean };
/** portalOwner: this caller was proven the Portal owner earlier in the same request. */
type RoomOwnerOptions = ReadOptions & { portalOwner?: boolean };
/** A verified caller: the DID it signed with and the address it signed from. */
export type RoomCaller = { did: string; address: string };

export interface CollaboratorAgent {
  member: Hex;
  canWrite: boolean;
  active: boolean;
}

/** What the contract records at one address; agent is read only when the address is not a live member. */
export interface CollaboratorAccount {
  did: string;
  member: boolean;
  agent: CollaboratorAgent | null;
}

// Simultaneous identical reads share one request; a fresh read only joins another fresh one.
const shared = <T>(key: string, fresh: boolean | undefined, read: () => Promise<T>): Promise<T> => {
  const slot = fresh ? `fresh:${key}` : key;
  const pending = inflight.get(slot);
  if (pending) return pending as Promise<T>;
  const request = read().finally(() => inflight.delete(slot));
  inflight.set(slot, request);
  return request;
};

let loggedBadFactory = false;

const factoryAddress = (): Hex | null => {
  const factory = config.collaborator.factoryAddress;
  if (!factory) return null;
  if (!isAddress(factory)) {
    if (!loggedBadFactory) {
      loggedBadFactory = true;
      logger.error("COLLABORATOR_FACTORY_ADDRESS is set but is not a valid address; Collaborator mode is off");
    }
    return null;
  }
  if (factory.toLowerCase() === zeroAddress) return null;
  return getAddress(factory);
};

/** True when a valid factory address is set, so some Portal may be in Collaborator mode. */
export const collaboratorModeOn = (): boolean => factoryAddress() !== null;

/** The Portal's Collaborator proxy, or null for a Portal on today's path. With fresh, a kept "no proxy" is not used. */
export const getCollaboratorProxy = async (portal: string, opts: ReadOptions = {}): Promise<Hex | null> => {
  const factory = factoryAddress();
  if (!factory) return null;
  const key = getAddress(portal);
  const known = proxies.get(key);
  if (known) return known;
  if (!opts.fresh && answers.get(`noProxy:${key}`)) return null;
  let proxy: Hex;
  try {
    proxy = await shared(`proxyOf:${key}`, opts.fresh, () =>
      collaboratorClient.readContract({
        address: factory,
        abi: COLLABORATOR_FACTORY_ABI,
        functionName: "proxyOf",
        args: [key],
      })
    );
  } catch (err) {
    // A Portal seen without a proxy in the last day keeps today's path while the chain is unreachable.
    if (answers.get(`noProxySeen:${key}`)) return null;
    throw err;
  }
  if (proxy === zeroAddress) {
    answers.set(`noProxy:${key}`, true, NEGATIVE_TTL_SECONDS);
    return null;
  }
  answers.del(`noProxySeen:${key}`);
  proxies.set(key, proxy);
  return proxy;
};

/** The Portal's kept proxy, with no read; null until a read has found one. */
export const knownCollaboratorProxy = (portal: string): Hex | null => {
  if (!factoryAddress()) return null;
  return proxies.get(getAddress(portal)) ?? null;
};

/** Called when a Portal with no proxy authenticated a caller; arms the outage fallback from a real zero read only. */
export const markNoProxyAuthenticated = (portal: string): void => {
  if (!factoryAddress()) return;
  const key = getAddress(portal);
  if (!answers.get(`noProxy:${key}`)) return;
  answers.set(`noProxySeen:${key}`, true, NO_PROXY_FALLBACK_SECONDS);
};

export const readIsMember = async (proxy: Hex, member: Hex, opts: ReadOptions = {}): Promise<boolean> => {
  const key = `member:${proxy}:${member.toLowerCase()}`;
  const cached = opts.fresh ? undefined : answers.get<boolean>(key);
  if (cached !== undefined) return cached;
  const live = await shared(key, opts.fresh, () =>
    collaboratorClient.readContract({
      address: proxy,
      abi: COLLABORATOR_ABI,
      functionName: "isMember",
      args: [member],
    })
  );
  answers.set(key, live, live ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return live;
};

/** The DID a member or agent registered on the contract, or "" when none. A failed read throws. */
export const readDidOf = async (proxy: Hex, address: Hex, opts: ReadOptions = {}): Promise<string> => {
  const key = `didOf:${proxy}:${address.toLowerCase()}`;
  const cached = opts.fresh ? undefined : answers.get<string>(key);
  if (cached !== undefined) return cached;
  const did = await shared(key, opts.fresh, () =>
    collaboratorClient.readContract({
      address: proxy,
      abi: COLLABORATOR_ABI,
      functionName: "didOf",
      args: [address],
    })
  );
  answers.set(key, did, did ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return did;
};

const readAgentOf = async (proxy: Hex, agent: Hex, opts: ReadOptions = {}): Promise<CollaboratorAgent> => {
  const key = `agentOf:${proxy}:${agent.toLowerCase()}`;
  const cached = opts.fresh ? undefined : answers.get<CollaboratorAgent>(key);
  if (cached) return cached;
  const [member, canWrite, active] = await shared(key, opts.fresh, () =>
    collaboratorClient.readContract({
      address: proxy,
      abi: COLLABORATOR_ABI,
      functionName: "agentOf",
      args: [agent],
    })
  );
  const read = { member, canWrite, active };
  answers.set(key, read, active ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return read;
};

/** The DID, membership and agent record at one address. A failed read throws. */
export const readCollaboratorAccount = async (
  proxy: Hex,
  address: string,
  opts: ReadOptions = {}
): Promise<CollaboratorAccount> => {
  const at = getAddress(address);
  const [did, member] = await Promise.all([readDidOf(proxy, at, opts), readIsMember(proxy, at, opts)]);
  return { did, member, agent: member ? null : await readAgentOf(proxy, at, opts) };
};

/** True when the address records this DID and is a live member or an active agent. */
export const activeWithDid = (account: CollaboratorAccount, did: string): boolean =>
  account.did === did && (account.member || account.agent?.active === true);

/** The file's recorded creator and the agent that made it (zero when the member did). A failed read throws. */
export const readCreatorOf = async (
  proxy: Hex,
  fileId: bigint,
  opts: ReadOptions = {}
): Promise<{ member: Hex; agent: Hex }> => {
  const key = `creatorOf:${proxy}:${fileId}`;
  const cached = opts.fresh ? undefined : answers.get<{ member: Hex; agent: Hex }>(key);
  if (cached) return cached;
  const [member, agent] = await shared(key, opts.fresh, () =>
    collaboratorClient.readContract({
      address: proxy,
      abi: COLLABORATOR_ABI,
      functionName: "creatorOf",
      args: [fileId],
    })
  );
  const creator = { member, agent };
  answers.set(key, creator, member !== zeroAddress ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return creator;
};

export const readCanAdmin = async (
  proxy: Hex,
  fileId: bigint,
  did: string,
  opts: ReadOptions = {}
): Promise<boolean> => {
  const key = `admin:${proxy}:${fileId}:${did}`;
  const cached = opts.fresh ? undefined : answers.get<boolean>(key);
  if (cached !== undefined) return cached;
  const allowed = await shared(key, opts.fresh, () =>
    collaboratorClient.readContract({
      address: proxy,
      abi: COLLABORATOR_ABI,
      functionName: "canAdmin",
      args: [fileId, did],
    })
  );
  answers.set(key, allowed, allowed ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return allowed;
};

const readPortalOwnerAddress = async (portal: Hex, opts: ReadOptions = {}): Promise<Hex> => {
  const ownerKey = `owner:${portal.toLowerCase()}`;
  let address = opts.fresh ? undefined : answers.get<Hex>(ownerKey);
  if (!address) {
    address = await shared(ownerKey, opts.fresh, () =>
      collaboratorClient.readContract({
        address: portal,
        abi: PORTAL_OWNER_ABI,
        functionName: "owner",
      })
    );
    answers.set(ownerKey, address, ACTIVE_TTL_SECONDS);
  }
  return address;
};

/** The Portal's owner address and that address's collaboratorKeys DID; with `address`, null when the owner is another address. A failed read throws. */
export const readPortalOwner = async (
  portal: Hex,
  opts: ReadOptions & { address?: string } = {}
): Promise<{ address: Hex; did: string } | null> => {
  const address = await readPortalOwnerAddress(portal, opts);
  if (opts.address !== undefined && address.toLowerCase() !== opts.address.toLowerCase()) return null;
  const didKey = `ownerDid:${portal.toLowerCase()}:${address.toLowerCase()}`;
  let did = opts.fresh ? undefined : answers.get<string>(didKey);
  if (did === undefined) {
    did = await shared(didKey, opts.fresh, () =>
      collaboratorClient.readContract({
        address: portal,
        abi: PORTAL_OWNER_ABI,
        functionName: "collaboratorKeys",
        args: [address],
      })
    );
    answers.set(didKey, did, did ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  }
  return { address, did };
};

/** The Portal's file count, read fresh. A failed read throws. */
export const readPortalFileCount = async (portal: Hex): Promise<bigint> =>
  collaboratorClient.readContract({ address: portal, abi: PORTAL_OWNER_ABI, functionName: "getFileCount" });

/** The Portal's move record, or null when it never moved. A failed read throws. */
export const getMoveRecord = async (portal: string, opts: ReadOptions = {}): Promise<MoveRecord | null> => {
  const key = portal.toLowerCase();
  const kept = moveRecords.get(key);
  if (!opts.fresh) {
    if (kept && Date.now() - kept.at < ACTIVE_TTL_SECONDS * 1000) return kept.record;
    if (!kept && answers.get(`noMove:${key}`)) return null;
  }
  const record = await mongodbStore.getMoveRecord(key);
  if (!record) {
    moveRecords.delete(key);
    answers.set(`noMove:${key}`, true, NEGATIVE_TTL_SECONDS);
    return null;
  }
  answers.del(`noMove:${key}`);
  moveRecords.set(key, { record, at: Date.now() });
  return record;
};

/** Drops this server's kept move record once a write changed it. */
export const forgetMoveRecord = (portal: string): void => {
  const key = portal.toLowerCase();
  moveRecords.delete(key);
  answers.del(`noMove:${key}`);
};

const moveRecorded = async (portal: string, opts: ReadOptions): Promise<boolean> =>
  moveRecords.has(portal.toLowerCase()) || (await getMoveRecord(portal, opts)) !== null;

/** The file's on-chain ID, or null while it isn't on-chain. */
export const findOnChainFileId = async (
  portal: Hex,
  onChainName: string,
  opts: ReadOptions = {}
): Promise<bigint | null> => {
  if (!onChainName) return null;
  const key = `${portal.toLowerCase()}:${onChainName}`;
  const cached = opts.fresh ? undefined : answers.get<bigint | false>(`file:${key}`);
  if (cached !== undefined) return cached === false ? null : cached;
  const { fileId, appFileId } = await shared(`file:${key}`, opts.fresh, async () => {
    const fileId = await collaboratorClient.readContract({
      address: portal,
      abi: PUBLISHED_CHECK_ABI,
      functionName: "appFileIdToFileId",
      args: [onChainName],
    });
    // The lookup returns 0 for a missing name and for the Portal's first file; the file's own name decides.
    const [appFileId] = await collaboratorClient.readContract({
      address: portal,
      abi: PUBLISHED_CHECK_ABI,
      functionName: "files",
      args: [fileId],
    });
    return { fileId, appFileId };
  });
  if (appFileId !== onChainName) {
    answers.set(`file:${key}`, false, NEGATIVE_TTL_SECONDS);
    return null;
  }
  answers.set(`file:${key}`, fileId, ACTIVE_TTL_SECONDS);
  return fileId;
};

const sameAddress = (a: string | null | undefined, b: string): boolean => !!a && a.toLowerCase() === b.toLowerCase();

// The file's recorded creator, signing from that member address while it is live.
const isFileCreator = async (
  room: CollaboratorRoom,
  fileId: bigint,
  caller: RoomCaller,
  opts: ReadOptions
): Promise<boolean> => {
  const creator = await readCreatorOf(room.proxy, fileId, opts);
  if (creator.member === zeroAddress || !sameAddress(creator.member, caller.address)) return false;
  return readIsMember(room.proxy, creator.member, opts);
};

// The Portal owner on its own address with its own DID; canAdmin also refuses a closed workspace.
const isPortalOwnerCaller = async (
  room: CollaboratorRoom,
  fileId: bigint,
  caller: RoomCaller,
  opts: RoomOwnerOptions
): Promise<boolean> => {
  if (!opts.portalOwner) {
    const owner = await readPortalOwner(room.portal, { fresh: opts.fresh, address: caller.address });
    if (owner?.did !== caller.did) return false;
  }
  return readCanAdmin(room.proxy, fileId, caller.did, opts);
};

// The Portal's move record and, when the room's file was published on that Portal before the move, its on-chain id.
const readMoveState = async (
  room: CollaboratorRoom,
  opts: ReadOptions
): Promise<{ record: MoveRecord | null; publishedFileId: bigint | null }> => {
  const record = await getMoveRecord(room.portal, opts);
  if (!record) return { record: null, publishedFileId: null };
  const fileId = await findOnChainFileId(room.portal, room.onChainName, opts);
  return { record, publishedFileId: fileId !== null && fileId < BigInt(record.fileCountAtMove) ? fileId : null };
};

/** True when the room's file was on its Portal's chain before the Portal moved. A failed read throws. */
export const publishedBeforeMove = async (room: CollaboratorRoom, opts: ReadOptions = {}): Promise<boolean> =>
  (await readMoveState(room, opts)).publishedFileId !== null;

// Created before the move: for a file published before it, its recorded creator or the Portal owner; otherwise the mapped creator while a member, else the Portal owner on its own address with its own DID. Never the pinned DID.
const isPreMoveRoomOwner = async (room: CollaboratorRoom, caller: RoomCaller, opts: RoomOwnerOptions): Promise<boolean> => {
  const { record, publishedFileId: fileId } = await readMoveState(room, opts);
  if (!record) return false;
  if (fileId !== null) {
    return (await isFileCreator(room, fileId, caller, opts)) || (await isPortalOwnerCaller(room, fileId, caller, opts));
  }
  const entry = room.creatorIdentityDid
    ? record.members.find((m) => m.identityDid === room.creatorIdentityDid)
    : undefined;
  const creatorMember = entry && isAddress(entry.member) ? getAddress(entry.member) : null;
  if (creatorMember && (await readIsMember(room.proxy, creatorMember, opts))) return sameAddress(creatorMember, caller.address);
  // With no Portal pinned, the workspace owner never takes it.
  if (room.preMoveNoPortal) return false;
  if (opts.portalOwner) return true;
  const address = getAddress(caller.address);
  return (await readPortalOwner(room.portal, { fresh: opts.fresh, address }))?.did === caller.did;
};

/** Decided by the caller's address. Before the file is on-chain, its creator: the pinned DID, at the anchor's address, as a live member. After, that creator while recorded on chain, or the Portal owner. A room created before its Portal moved has its own rule. */
export const isRoomOwner = async (
  room: CollaboratorRoom,
  caller: RoomCaller,
  opts: RoomOwnerOptions = {}
): Promise<boolean> => {
  if (room.preMove || room.preMoveNoPortal) return isPreMoveRoomOwner(room, caller, opts);
  const isCreator =
    (room.creatorDid === null || caller.did === room.creatorDid) &&
    (!room.ownerAddress || sameAddress(room.ownerAddress, caller.address));
  const fileId = await findOnChainFileId(room.portal, room.onChainName, opts);
  if (fileId !== null) {
    if (isCreator && (await isFileCreator(room, fileId, caller, opts))) return true;
    return isPortalOwnerCaller(room, fileId, caller, opts);
  }
  if (room.creatorDid === null || !isCreator) return false;
  const address = getAddress(caller.address);
  return (await readIsMember(room.proxy, address, opts)) && (await readDidOf(room.proxy, address, opts)) === caller.did;
};

/** The room's Collaborator view, or null when its Portal has no proxy. */
export const getCollaboratorRoom = async (
  documentId: string,
  portal: string,
  ddocId?: string | null,
  opts: ReadOptions = {}
): Promise<CollaboratorRoom | null> => {
  const proxy = await getCollaboratorProxy(portal, opts);
  if (!proxy) return null;
  const anchor = await mongodbStore.getDocumentAnchor(documentId);
  const room: CollaboratorRoom = {
    proxy,
    portal: getAddress(portal),
    onChainName: anchor ? (anchor.ddocId ?? documentId) : (ddocId ?? documentId),
    creatorDid: anchor?.ownerDid ?? null,
    preMove: false,
    creatorIdentityDid: anchor?.ownerIdentityDid ?? null,
    anchorPortal: anchor?.portalAddress ?? null,
    contractPinned: anchor?.contractPinned === true,
    ownerAddress: anchor?.ownerAddress ?? null,
  };
  if (!anchor || anchor.contractPinned) return room;
  if (anchor.portalAddress && anchor.portalAddress.toLowerCase() !== room.portal.toLowerCase()) return room;
  if (!(await moveRecorded(room.portal, opts))) return room;
  return anchor.portalAddress ? { ...room, preMove: true } : { ...room, preMoveNoPortal: true };
};
