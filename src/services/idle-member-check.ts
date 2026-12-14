import type { AppServer, AppSocket, SocketData } from "../types/index";
import { readPortalOwner, resolveCollaboratorDid } from "../utils/collaborator";
import { holdsActiveDid } from "../utils/did-holder";
import { logger } from "./logger";

export const IDLE_CHECK_INTERVAL_MS = 60_000;
export const IDLE_AFTER_MS = 60_000;

type SocketWorkspace = NonNullable<SocketData["workspace"]>;

// The join rule without the token: an active holder of the DID at this address, or the Portal owner on its own key.
async function stillInWorkspace(workspace: SocketWorkspace): Promise<boolean> {
  const holder = await resolveCollaboratorDid(workspace.proxy, workspace.did, { fresh: true });
  if (holdsActiveDid(holder, workspace.address)) return true;
  const owner = await readPortalOwner(workspace.portal, { fresh: true, address: workspace.address });
  return owner?.did === workspace.did;
}

async function checkIdleSockets(io: AppServer): Promise<number> {
  const now = Date.now();
  const groups = new Map<string, { workspace: SocketWorkspace; sockets: AppSocket[] }>();
  // Local sockets only: every instance checks its own.
  for (const socket of io.sockets.sockets.values()) {
    const { workspace, lastOpAt } = socket.data;
    if (!workspace || now - (lastOpAt ?? 0) < IDLE_AFTER_MS) continue;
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
  return dropped.reduce((sum, n) => sum + n, 0);
}

/** Every minute, drops idle Collaborator sockets whose caller is no longer in the workspace; a failed read keeps them. */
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
