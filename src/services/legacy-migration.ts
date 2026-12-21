import NodeCache from "node-cache";
import type { AppSocket } from "../types/index";
import { ErrorCode } from "../types/index";
import { getCollaboratorProxy, knownCollaboratorProxy } from "../utils/collaborator";
import { logger } from "./logger";

const MIGRATED_MESSAGE = "This workspace moved to its new contract. Reconnect.";
const MISS_HOLD_SECONDS = 30;

const refreshing = new Set<string>();
// The lookup answers null, not an error, on a failed read for a Portal seen without a proxy, so any miss holds.
const missed = new NodeCache({ stdTTL: MISS_HOLD_SECONDS });

// One read per Portal at a time, none for 30 seconds after one that found no proxy or failed; a found proxy is kept by the lookup.
function refreshProxy(portal: string): void {
  const key = portal.toLowerCase();
  if (refreshing.has(key) || missed.get(key)) return;
  refreshing.add(key);
  getCollaboratorProxy(portal)
    .then((proxy) => {
      if (!proxy) missed.set(key, true);
    })
    .catch((err) => {
      missed.set(key, true);
      logger.warn({ err, portal }, "legacy-migration-read-failed");
    })
    .finally(() => refreshing.delete(key));
}

/** True once a legacy socket's Portal is known to have a contract, with no awaited read; a miss refreshes in the background. */
export function legacyPortalMigrated(socket: AppSocket): boolean {
  const portal = socket.data.legacyPortal;
  if (!portal || socket.data.workspace) return false;
  if (knownCollaboratorProxy(portal)) return true;
  refreshProxy(portal);
  return false;
}

export function closeMigratedSocket(socket: AppSocket): void {
  socket.emit("/server/error", {
    errorCode: ErrorCode.WORKSPACE_MIGRATED,
    message: MIGRATED_MESSAGE,
    roomId: socket.data.documentId,
  });
  socket.disconnect(true);
}
