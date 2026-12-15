import { Server, Socket } from "socket.io";
import type { WireFormat } from "../services/wire-format";

// ***************************************
// Domain Models (unchanged)
// ***************************************

/**
 * Identifies which Fileverse app a document/session/update belongs to.
 * The collaboration server is shared between ddoc and dsheet.
 * Absent ⇒ "ddoc" (legacy: all data predating this field is ddoc).
 */
export type AppType = "ddoc" | "dsheet";

export interface DocumentUpdate {
  id: string;
  documentId: string;
  data: string; // encrypted Y.js update
  updateType: string;
  committed: boolean;
  commitCid: string | null;
  createdAt: number;
  sessionDid: string;
  appType?: AppType;
  seq?: number;
  publishedMarker?: string | null;
  // Snapshot rows only: the author's contiguous range-read floor. Hydration serves
  // seq > floorSeq (NOT > the snapshot's own seq) so a concurrent writer's update that
  // the snapshot author never applied is still re-served instead of orphaned.
  floorSeq?: number | null;
  /** The agent whose socket sent this update; stored only, never served. */
  agentAddress?: string;
}

export interface DocumentCommit {
  id: string;
  documentId: string;
  cid: string; // IPFS hash
  updates: string[]; // list of update IDs included in this commit
  createdAt: number;
  sessionDid: string;
  appType?: AppType;
}

export interface IPFSUploadResponse {
  ipfsUrl: string;
  ipfsHash: string;
  ipfsStorage: string;
  cachedUrl: string;
  fileSize: number;
  mimetype: string;
}

export interface UCANPayload {
  aud: string; // audience (server DID)
  iss: string; // issuer (client DID)
  capabilities: Array<{
    with: {
      scheme: string;
      hierPart: string;
    };
    can: {
      namespace: string;
      segments: string[];
    };
  }>;
}

// ***************************************
// Error Codes
// ***************************************

export enum ErrorCode {
  AUTH_TOKEN_MISSING = "AUTH_TOKEN_MISSING",
  AUTH_TOKEN_INVALID = "AUTH_TOKEN_INVALID",
  SESSION_NOT_FOUND = "SESSION_NOT_FOUND",
  SESSION_TERMINATED = "SESSION_TERMINATED",
  SESSION_ROTATED = "SESSION_ROTATED",
  SESSION_DID_MISSING = "SESSION_DID_MISSING",
  DOCUMENT_ID_MISSING = "DOCUMENT_ID_MISSING",
  UPDATE_DATA_MISSING = "UPDATE_DATA_MISSING",
  COMMIT_UNAUTHORIZED = "COMMIT_UNAUTHORIZED",
  COMMIT_MISSING_DATA = "COMMIT_MISSING_DATA",
  INVALID_ADDRESS = "INVALID_ADDRESS",
  NOT_AUTHENTICATED = "NOT_AUTHENTICATED",
  APP_MISMATCH = "APP_MISMATCH",
  JOIN_DISABLED = "JOIN_DISABLED",
  EDIT_REVOKED = "EDIT_REVOKED",
  ROOM_NOT_ESTABLISHED = "ROOM_NOT_ESTABLISHED",
  DB_ERROR = "DB_ERROR",
  INTERNAL_ERROR = "INTERNAL_ERROR",
  WIRE_FORMAT_UNSUPPORTED = "WIRE_FORMAT_UNSUPPORTED",
  WORKSPACE_MIGRATED = "WORKSPACE_MIGRATED",
}

// ***************************************
// Socket.IO Acknowledgement Response
// ***************************************

export interface AckResponse<T = Record<string, any>> {
  status: boolean;
  statusCode: number;
  data?: T;
  error?: string;
  errorCode?: ErrorCode;
}

// ***************************************
// Client → Server Event Payload Types
// ***************************************

export interface AuthArgs {
  documentId: string;
  sessionDid: string;
  collaborationToken: string;
  ownerToken?: string;
  ownerAddress?: string;
  contractAddress?: string;
  ddocId?: string;
  roomInfo?: string;
  appType?: AppType;
  identityToken?: string;
  editUcan?: string;
  actorHandle?: string;
  /** Privilege-reducing join mode (workspace member): the server must never create or
   *  bind a session for this connection, and the role is capped at editor. */
  joinOnly?: boolean;
  // in-place re-auth into the post-rotation sessionDid — suppress the membership blip and leave the old room silently.
  rotationCutover?: boolean;
  /** Wire ciphers this client can read. Absent means ["ecies"]. */
  wireFormats?: WireFormat[];
}

export interface AuthResponseData {
  message: string;
  role: "owner" | "editor";
  sessionType: "new" | "existing";
  roomInfo?: string;
  /** Latest stored roomKey-encrypted title (DocumentMeta) — fresher than the
   *  session-frozen roomInfo blob after a mid-session rename. */
  title?: string | null;
  /** The write format announced for this document. */
  wireFormat: WireFormat;
}

export interface DocumentUpdateArgs {
  documentId?: string;
  data: string;
  collaborationToken: string;
}

export interface DocumentUpdateResponseData {
  id: string;
  documentId: string;
  data: string;
  updateType: string;
  commitCid: string | null;
  createdAt: number;
}

export interface SnapshotArgs {
  documentId?: string;
  data: string;
  collaborationToken: string;
  publishedMarker?: string | null;
  // The author's contiguous range-read floor at authorship time — the seq up to which
  // this full-state snapshot is provably complete. Hydration cuts the tail here.
  floorSeq: number;
}

export interface MirrorSnapshotArgs {
  documentId?: string;
  data: string;
  fileKeyEpoch: number;
}

export interface DocumentMetaArgs {
  documentId?: string;
  ddocId?: string;
  editLock: string | null;
  title: string | null;
}

export interface DocumentCommitArgs {
  documentId?: string;
  updates: string[];
  cid: string;
  ownerToken: string;
  ownerAddress: string;
  contractAddress: string;
}

export interface DocumentCommitResponseData {
  cid: string;
  createdAt: number;
  documentId: string;
  updates: string[];
}

export interface CommitHistoryArgs {
  documentId?: string;
  offset?: number;
  limit?: number;
  sort?: "asc" | "desc";
}

export interface UpdateHistoryArgs {
  documentId?: string;
  offset?: number;
  limit?: number;
  sort?: "asc" | "desc";
  filters?: { committed?: boolean };
  sinceSeq?: number;
}

export interface PeersListArgs {
  documentId?: string;
}

export interface AwarenessArgs {
  documentId?: string;
  data: any;
  collaborationToken?: string;
}

export interface TerminateSessionArgs {
  documentId: string;
  sessionDid: string;
  ownerToken: string;
  ownerAddress: string;
  contractAddress: string;
}

export interface CommitHistoryResponseData {
  history: DocumentCommit[];
  total: number;
}

export interface UpdateHistoryResponseData {
  history: DocumentUpdate[];
  total: number;
  snapshot: DocumentUpdate | null;
  nextSeq: number | null;
  hasMore: boolean;
}

export interface PeersListResponseData {
  peers: string[];
}

export interface MessageResponseData {
  message: string;
}

// ***************************************
// Server → Client Event Payload Types
// ***************************************

export interface HandshakePayload {
  server_did: string;
  message: string;
  /** Server clock (ms epoch). Clients build their auth UCAN time bounds from it, since a skewed device clock fails nbf/exp. */
  server_time: number;
}

export interface ContentUpdatePayload {
  id: string;
  data: string;
  createdAt: number;
  roomId: string;
}

export interface AwarenessUpdatePayload {
  data: any;
  roomId: string;
}

export interface MembershipChangePayload {
  action: "user_joined" | "user_left";
  user: { role: "owner" | "editor" };
  roomId: string;
}

export interface MetaUpdatePayload {
  roomId: string;
  /** roomKey-encrypted; the server never sees the plaintext title. */
  title: string | null;
}

export interface WireFormatPayload {
  roomId: string;
  wireFormat: "xchacha";
}

export interface SessionTerminatedPayload {
  roomId: string;
}

export interface ServerErrorPayload {
  errorCode: ErrorCode;
  message: string;
  roomId: string;
}

export interface EpochAvailablePayload {
  roomId: string;
  epoch: number;
  /** opaque, double-wrapped: inner = blob/appLock wrap (excludes the removed actor),
   *  outer = roomKey_e (excludes the server). The server never unwraps it. */
  payload: string;
}

export interface CutoverPayload {
  roomId: string;
  epoch: number;
}

export interface EpochLoadedArgs {
  documentId: string;
  epoch: number;
}

// ***************************************
// Socket.IO Typed Event Maps
// ***************************************

type ClientEventHandler<Args, Data> = (
  args: Args,
  callback: (response: AckResponse<Data>) => void
) => void;

export interface ClientToServerEvents {
  "/auth": ClientEventHandler<AuthArgs, AuthResponseData>;
  "/documents/update": ClientEventHandler<DocumentUpdateArgs, DocumentUpdateResponseData>;
  "/documents/commit": ClientEventHandler<DocumentCommitArgs, DocumentCommitResponseData>;
  "/documents/commit/history": ClientEventHandler<CommitHistoryArgs, CommitHistoryResponseData>;
  "/documents/update/history": ClientEventHandler<UpdateHistoryArgs, UpdateHistoryResponseData>;
  "/documents/snapshot": ClientEventHandler<SnapshotArgs, { id: string; seq: number }>;
  "/documents/mirror-snapshot": ClientEventHandler<MirrorSnapshotArgs, { ok: true }>;
  "/documents/meta": ClientEventHandler<DocumentMetaArgs, { ok: true }>;
  "/documents/peers/list": ClientEventHandler<PeersListArgs, PeersListResponseData>;
  "/documents/awareness": ClientEventHandler<AwarenessArgs, MessageResponseData>;
  "/documents/terminate": ClientEventHandler<TerminateSessionArgs, MessageResponseData>;
  "/session/epoch_loaded": ClientEventHandler<EpochLoadedArgs, { ok: true }>;
}

export interface ServerToClientEvents {
  "/server/handshake": (data: HandshakePayload) => void;
  "/server/error": (data: ServerErrorPayload) => void;
  "/document/content_update": (data: ContentUpdatePayload) => void;
  "/document/awareness_update": (data: AwarenessUpdatePayload) => void;
  "/document/meta_update": (data: MetaUpdatePayload) => void;
  "/room/membership_change": (data: MembershipChangePayload) => void;
  "/session/terminated": (data: SessionTerminatedPayload) => void;
  "/session/epoch_available": (data: EpochAvailablePayload) => void;
  "/session/cutover": (data: CutoverPayload) => void;
  "/document/wire_format": (data: WireFormatPayload) => void;
}

// Wire shape of a share intent, as the routes return it.
export interface ShareIntentRecord {
  id: string;
  documentId: string;
  seq: number;
  kind:
    | "add"
    | "roleUp"
    | "attachGroup"
    | "widenAudience"
    | "workspaceOn"
    | "remove"
    | "roleDown"
    | "detachGroup"
    | "narrowAudience";
  delta: string;
  baseGateHash: string | null;
  state: "queued" | "admitted" | "anchoring" | "anchored" | "settled" | "failed" | "superseded";
  /** the ERC-4337 user-operation hash the device got from the bundler on send */
  userOpHash: string | null;
  error: string | null;
  /** the pending grant while the row is open: the staged blob a recipient may open with */
  grant: ShareIntentGrantRecord | null;
  /** a grant was handed out on this row at some point, even if since dropped */
  hadGrant: boolean;
  /** the row owes the gate a drop if it does not land (the calls themselves never leave the server) */
  owesDrop: boolean;
  createdAt: number;
  updatedAt: number;
}

// Wire shape of a pending grant, as the routes and the /grants namespace give it
// to recipients. Never the staged gate calls or their tokens.
export interface ShareIntentGrantRecord {
  intentId: string;
  /** the members this row vouches for: a recipient opens on this grant only as one of them */
  idHashes: string[];
  gateCid: string;
  baseGateCid: string | null;
  contentCid: string | null;
  postedAt: number;
}

export interface InterServerEvents {
  ping: () => void;
}

export interface CollaboratorRoom {
  proxy: `0x${string}`;
  portal: `0x${string}`;
  /** The file's name on the Portal (its appFileId). */
  onChainName: string;
  /** The DID pinned on the document at its first owner bind. */
  creatorDid: string | null;
  /** Created before the Portal moved onto its contract: the pinned DID decides nothing. */
  preMove?: boolean;
  /** As preMove, for a pin that recorded no Portal. */
  preMoveNoPortal?: boolean;
  /** The creator's identity DID proven at the first owner bind. */
  creatorIdentityDid?: string | null;
  /** The pin's Portal as stored. */
  anchorPortal?: string | null;
  /** The pin was written under the contract. */
  contractPinned?: boolean;
  /** The creator's member address, recorded with a pin written under the contract. */
  ownerAddress?: string | null;
}

export interface SocketData {
  documentId: string;
  sessionDid: string;
  role: "owner" | "editor";
  authenticated: boolean;
  appType: AppType;
  rail?: "gp" | "workspace" | "creator-agent" | "public";
  railKind?: "gp-actor" | "workspace" | "creator-agent" | "public";
  actorHandle?: string;
  actorIdentityDid?: string;
  editEpoch?: number;
  lastAdmitRecheckAt?: number;
  /** Last inbound event other than awareness, for the idle member check. */
  lastOpAt?: number;
  /** Rail admission + per-op revocation rechecks apply (ddoc always; dsheet iff the
   *  room has a bound owner identity — legacy dsheet rooms keep legacy semantics). */
  editPlaneEnforced?: boolean;
  wireFormats?: WireFormat[];
  /** A Collaborator room's caller, for the rechecks on open sockets. */
  workspace?: CollaboratorRoom & { did: string; address: string };
  // Portal of a session opened under the legacy rules; it ends once the Portal has a Collaborator contract.
  legacyPortal?: string;
  /** The caller's agent address, lowercased, when an agent joined; stamped on its update rows. */
  agentAddress?: string;
}

// ***************************************
// Socket.IO Type Aliases
// ***************************************

export type AppServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

export type AppSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

// ***************************************
// Configuration Types
// ***************************************

export interface DatabaseConfig {
  uri: string; // MongoDB connection string
}

export interface RedisConfig {
  url: string;
  enabled: boolean;
}

export interface SocketIOConfig {
  pingInterval: number;
  pingTimeout: number;
  maxHttpBufferSize: number;
}

export interface ServerConfig {
  port: number;
  host: string;
  corsOrigins: string[];
  database: DatabaseConfig;
  redis: RedisConfig;
  socketio: SocketIOConfig;
  auth: {
    serverDid: string;
    serverKeyPair?: any;
  };
  gate: {
    did: string | undefined;
    /** the gate's base URL, for the reconcile worker's post-anchor calls (P2) */
    url: string | undefined;
  };
  collaborator: { factoryAddress?: string };
  rateLimit: {
    windowMs: number;
    max: number;
  };
  rpcURL: string;
  wsURL: string;
  nodeEnv: string;
  publishReconcile: {
    interval: string;
    batchSize: number;
  };
  deleteGrace: {
    windowMs: number;
    interval: string;
    batchSize: number;
  };
  agenda: {
    concurrency: number;
    /** one run's hold on a job's lock, above the sweep's worst pass */
    lockLifetimeMs: number;
  };
  webhook: {
    apiKey?: string;
  };
  wireFormat: {
    target: WireFormat;
  };
  /** ERC-4337 bundler JSON-RPC URL (with its key) the receipt sweep asks; unset disables the sweep */
  bundlerRpcUrl?: string;
  shareIntents: {
    /** Agenda interval of the receipt sweep */
    receiptInterval: string;
    /** an anchoring intent younger than this is left to its executor */
    receiptMinAgeMs: number;
    batchSize: number;
    /** per bundler read */
    bundlerTimeoutMs: number;
    /** per gate call from the worker */
    gateTimeoutMs: number;
    /** transient gate failures a post-anchor call may hit before the intent fails */
    postAnchorMaxAttempts: number;
    /** the longest wait between two post-anchor attempts on one row */
    postAnchorMaxBackoffMs: number;
    /** a device's hold on a row it admitted */
    leaseMs: number;
    /** how long a settled intent stays listed before Mongo expires it */
    settledTtlSeconds: number;
  };
}
