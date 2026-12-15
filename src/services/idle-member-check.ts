import type { AppServer, AppSocket, SocketData } from "../types/index";
import { activeWithDid, getCollaboratorProxy, readCollaboratorAccount, readPortalOwner } from "../utils/collaborator";
import { closeMigratedSocket } from "./legacy-migration";
import { logger } from "./logger";

export const IDLE_CHECK_INTERVAL_MS = 60_000;
export const IDLE_AFTER_MS = 60_000;

type SocketWorkspace = NonNullable<SocketData["workspace"]>;

// The join rule without the token: this address records the DID and is a live member or active agent, or the Portal owner on its own key.
async function stillInWorkspace(workspace: SocketWorkspace): Promise<boolean> {
  const account = await readCollaboratorAccount(workspace.proxy, workspace.address, { fresh: true });
  if (activeWithDid(account, workspace.did)) return true;
  const owner = await readPortalOwner(workspace.portal, { fresh: true, address: workspace.address });
  return owner?.did === workspace.did;
}

async function checkIdleSockets(io: AppServer): Promise<number> {
  const now = Date.now();
  const groups = new Map<string, { workspace: SocketWorkspace; sockets: AppSocket[] }>();
  // Local sockets only: every instance checks its own.
  const legacy = new Map<string, AppSocket[]>();
  for (const socket of io.sockets.sockets.values()) {
    const { workspace, legacyPortal, lastOpAt } = socket.data;
    if (now - (lastOpAt ?? 0) < IDLE_AFTER_MS) continue;
    if (!workspace) {
      if (legacyPortal) {
        const portal = legacyPortal.toLowerCase();
        legacy.set(portal, [...(legacy.get(portal) ?? []), socket]);
      }
      continue;
    }
    const key = `${workspace.proxy}:${workspace.did}:${workspace.address}`;
    const group = groups.get(key) ?? { workspace, sockets: [] };
    group.sockets.push(socket);
    groups.set(key, group);
  }
  const dropped = await Promise.all(
    [...groups.values()].map(async ({ workspace, sockets }) => {
      try {
        if (await stillInWorkspace(workspace)) return 0;
      } catch (err) {
        logger.warn({ err, proxy: workspace.proxy }, "idle-member-check-read-failed");
        return 0;
      }
      for (const socket of sockets) socket.disconnect(true);
      return sockets.length;
    })
  );
  const closed = await Promise.all(
    [...legacy.entries()].map(async ([portal, sockets]) => {
      try {
        if ((await getCollaboratorProxy(portal)) === null) return 0;
      } catch (err) {
        logger.warn({ err, portal }, "idle-member-check-read-failed");
        return 0;
      }
      for (const socket of sockets) closeMigratedSocket(socket);
      return sockets.length;
    })
  );
  return [...dropped, ...closed].reduce((sum, n) => sum + n, 0);
}

/** Every minute, drops idle Collaborator sockets whose caller is no longer in the workspace, and closes idle legacy sockets of a Portal that moved to its contract; a failed read keeps them. */
export function startIdleMemberCheck(io: AppServer): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    checkIdleSockets(io)
      .then((dropped) => {
        if (dropped > 0) logger.info({ dropped }, "idle-member-check");
      })
      .catch((err) => logger.error({ err }, "idle-member-check-failed"))
      .finally(() => {
        running = false;
      });
  }, IDLE_CHECK_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
