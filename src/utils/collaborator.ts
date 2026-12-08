import NodeCache from "node-cache";
import { getAddress, isAddress, zeroAddress, type Hex } from "viem";
import { config } from "../config";
import { COLLABORATOR_ABI, COLLABORATOR_FACTORY_ABI, PORTAL_OWNER_ABI } from "../abi/collaborator-abi";
import { logger } from "../services/logger";
import { mongodbStore } from "../services/mongodb-store";
import type { CollaboratorRoom } from "../types/index";
import { collaboratorClient } from "./collaborator-client";
import { PUBLISHED_CHECK_ABI } from "./contract";
import type { DidHolder } from "./did-holder";

const ACTIVE_TTL_SECONDS = 60;
const NEGATIVE_TTL_SECONDS = 30;
const NO_PROXY_FALLBACK_SECONDS = 24 * 60 * 60;
const answers = new NodeCache({ stdTTL: ACTIVE_TTL_SECONDS });
// A Portal gets at most one proxy, and it never changes, so a found one is kept.
const proxies = new Map<string, Hex>();

type ReadOptions = { fresh?: boolean };
/** portalOwner: this caller was proven the Portal owner earlier in the same request. */
type RoomOwnerOptions = ReadOptions & { portalOwner?: boolean };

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
    proxy = await collaboratorClient.readContract({
      address: factory,
      abi: COLLABORATOR_FACTORY_ABI,
      functionName: "proxyOf",
      args: [key],
    });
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

/** Called when a Portal with no proxy authenticated a caller; arms the outage fallback from a real zero read only. */
export const markNoProxyAuthenticated = (portal: string): void => {
  if (!factoryAddress()) return;
  const key = getAddress(portal);
  if (!answers.get(`noProxy:${key}`)) return;
  answers.set(`noProxySeen:${key}`, true, NO_PROXY_FALLBACK_SECONDS);
};

export const resolveCollaboratorDid = async (
  proxy: Hex,
  did: string,
  opts: ReadOptions = {}
): Promise<DidHolder> => {
  const key = `did:${proxy}:${did}`;
  const cached = opts.fresh ? undefined : answers.get<DidHolder>(key);
  if (cached) return cached;
  const [member, agent, active] = await collaboratorClient.readContract({
    address: proxy,
    abi: COLLABORATOR_ABI,
    functionName: "resolveDid",
    args: [did],
  });
  const holder = { member, agent, active };
  answers.set(key, holder, active ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return holder;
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
  const allowed = await collaboratorClient.readContract({
    address: proxy,
    abi: COLLABORATOR_ABI,
    functionName: "canAdmin",
    args: [fileId, did],
  });
  answers.set(key, allowed, allowed ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  return allowed;
};

/** The Portal's owner address and that address's collaboratorKeys DID; with `address`, null when the owner is another address. A failed read throws. */
export const readPortalOwner = async (
  portal: Hex,
  opts: ReadOptions & { address?: string } = {}
): Promise<{ address: Hex; did: string } | null> => {
  const ownerKey = `owner:${portal.toLowerCase()}`;
  let address = opts.fresh ? undefined : answers.get<Hex>(ownerKey);
  if (!address) {
    address = await collaboratorClient.readContract({
      address: portal,
      abi: PORTAL_OWNER_ABI,
      functionName: "owner",
    });
    answers.set(ownerKey, address, ACTIVE_TTL_SECONDS);
  }
  if (opts.address !== undefined && address.toLowerCase() !== opts.address.toLowerCase()) return null;
  const didKey = `ownerDid:${portal.toLowerCase()}:${address.toLowerCase()}`;
  let did = opts.fresh ? undefined : answers.get<string>(didKey);
  if (did === undefined) {
    did = await collaboratorClient.readContract({
      address: portal,
      abi: PORTAL_OWNER_ABI,
      functionName: "collaboratorKeys",
      args: [address],
    });
    answers.set(didKey, did, did ? ACTIVE_TTL_SECONDS : NEGATIVE_TTL_SECONDS);
  }
  return { address, did };
};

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
  if (appFileId !== onChainName) {
    answers.set(`file:${key}`, false, NEGATIVE_TTL_SECONDS);
    return null;
  }
  answers.set(`file:${key}`, fileId, ACTIVE_TTL_SECONDS);
  return fileId;
};

/** Before the file is on-chain, its creator's member DID while active; after, the creator or the Portal owner, each still needing canAdmin. */
export const isRoomOwner = async (
  room: CollaboratorRoom,
  did: string,
  opts: RoomOwnerOptions = {}
): Promise<boolean> => {
  const fileId = await findOnChainFileId(room.portal, room.onChainName, opts);
  if (fileId !== null) {
    const isCreator = room.creatorDid === null || did === room.creatorDid;
    if (!(await readCanAdmin(room.proxy, fileId, did, opts))) return false;
    if (isCreator || opts.portalOwner) return true;
    return (await readPortalOwner(room.portal, opts))?.did === did;
  }
  if (did !== room.creatorDid) return false;
  const holder = await resolveCollaboratorDid(room.proxy, did, opts);
  return holder.active && holder.agent === zeroAddress;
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
  return {
    proxy,
    portal: getAddress(portal),
    onChainName: anchor ? (anchor.ddocId ?? documentId) : (ddocId ?? documentId),
    creatorDid: anchor?.ownerDid ?? null,
  };
};
