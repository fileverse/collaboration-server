import type { EditActivityItem, EditActivityStatus } from "../types/index";

const STATUSES: ReadonlySet<string> = new Set(["applied", "notFound", "invalid"]);

export const postEditActivity = async (params: {
  indexerUrl: string;
  indexerOrigin: string;
  apiKey: string;
  items: EditActivityItem[];
}): Promise<EditActivityStatus[]> => {
  const res = await fetch(`${params.indexerUrl.replace(/\/+$/, "")}/ddoc/edit-activity`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: params.indexerOrigin,
      "x-api-key": params.apiKey,
    },
    body: JSON.stringify({ items: params.items }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`indexer edit-activity ${res.status}`);
  const body: any = await res.json();
  const results = body?.results;
  if (!Array.isArray(results) || results.length !== params.items.length) {
    throw new Error("indexer edit-activity: results do not match the items sent");
  }
  return results.map((r: any) => {
    if (!STATUSES.has(r?.status)) throw new Error("indexer edit-activity: unknown status");
    return r.status as EditActivityStatus;
  });
};
