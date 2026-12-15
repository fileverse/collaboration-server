import type { Namespace, Server } from "socket.io";
import type { ShareIntentGrantRecord } from "../types/index";
import type { ShareIntentGrantEvent, ShareIntentStore } from "./share-intent-store";
import { logger } from "./logger";

// The /grants namespace (instant access): a recipient refused on a private doc
// joins the room for that doc id and hears when a pending grant is set or
// dropped, so a page already on the access screen opens without a reload.
// It is outside the default namespace's auth middleware on purpose: the
// recipient has no session yet, and the room carries only grant addresses
// (link-key-encrypted blobs on IPFS), never the staged gate calls. A socket
// here sends nothing but join and leave.

export interface GrantsClientToServerEvents {
  join: (documentId: unknown) => void;
  leave: (documentId: unknown) => void;
}
export interface GrantsServerToClientEvents {
  grant: (grant: ShareIntentGrantRecord) => void;
  "grant-gone": (payload: { intentId: string }) => void;
}

export type GrantsNamespace = Namespace<GrantsClientToServerEvents, GrantsServerToClientEvents>;

const MAX_DOC_ID_LENGTH = 128;
const MAX_ROOMS_PER_SOCKET = 8;

export const isDocumentIdArg = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_DOC_ID_LENGTH;

/** The join handler, pure so it is testable without a server. */
export const handleGrantJoin = (
  socket: { rooms: Set<string>; join: (room: string) => void },
  documentId: unknown
): boolean => {
  if (!isDocumentIdArg(documentId)) return false;
  // A socket's own id is in `rooms` too; a page watches one doc, a few at most.
  if (socket.rooms.size > MAX_ROOMS_PER_SOCKET) return false;
  socket.join(documentId);
  return true;
};

export const attachShareIntentGrants = (
  io: Server,
  store: Pick<ShareIntentStore, "setGrantListener">
): GrantsNamespace => {
  const nsp = io.of("/grants") as unknown as GrantsNamespace;
  nsp.on("connection", (socket) => {
    socket.on("join", (documentId) => {
      if (!handleGrantJoin(socket, documentId)) {
        logger.warn(`[grants] join refused socket=${socket.id}`);
      }
    });
    socket.on("leave", (documentId) => {
      if (isDocumentIdArg(documentId)) socket.leave(documentId);
    });
  });
  store.setGrantListener((event: ShareIntentGrantEvent) => {
    if (event.type === "grant") nsp.to(event.documentId).emit("grant", event.grant);
    else nsp.to(event.documentId).emit("grant-gone", { intentId: event.intentId });
  });
  return nsp;
};
