import { DocumentUpdate, DocumentCommit, AppType, PendingEditActivity, EditActivityOutcome } from "../types/index";
import { DocumentUpdateModel, DocumentCommitModel, CounterModel, SessionModel, DocumentMetaModel, DocumentMirrorModel, DocumentEditEpochModel, DocumentWireFormatModel, WorkspaceMoveRecordModel } from "../database/models";
import { logger, perfLogger } from "./logger";
import type { WireFormat } from "./wire-format";
import { config } from "../config/index";
import { createEditActivityRecorder } from "./edit-activity";

export class SessionTerminatedError extends Error {
  constructor() { super("session terminated"); this.name = "SessionTerminatedError"; }
}

// Hydration is logged on SIZE as well as latency: the reads that OOM-killed the dyno on
// 2026-08-31 each returned a 16MiB batch in ~200ms, so a latency-only trigger never saw them.
// Thresholds sit well above the healthy ceiling observed in prod (~360KB / ~110 rows).
const HYDRATION_SLOW_MS = 500;
const HYDRATION_LARGE_BYTES = 2 * 1024 * 1024;
const HYDRATION_LARGE_ROWS = 2_000;

// An opaque link id, by exact shape: addresses, hashes and on-chain ids can also start with 0x.
const LINK_ID_RE = /^0x[1-9A-HJ-NP-Za-km-z]{18}$/;

export const acceptedDdocId = (documentId: string, ddocId: unknown): string | null =>
  typeof ddocId === "string" &&
  ddocId.length > 0 &&
  ddocId.length <= 64 &&
  LINK_ID_RE.test(documentId) &&
  !LINK_ID_RE.test(ddocId)
    ? ddocId
    : null;

export interface DocumentAnchor {
  ddocId: string | null;
  ownerDid: string | null;
  ownerIdentityDid: string | null;
  portalAddress: string | null;
  contractPinned: boolean;
  ownerAddress: string | null;
}

export interface MoveRecord {
  members: Array<{ identityDid: string; member: string }>;
  fileCountAtMove: number;
}

export class MongoDBStore {
  private readonly editActivity = createEditActivityRecorder({
    store: this,
    bucketMs: config.editActivity.bucketMs,
  });

  // Update management
  async createUpdate(update: DocumentUpdate): Promise<DocumentUpdate> {
    try {
      const session: any = await SessionModel.findOne({
        documentId: update.documentId,
        sessionDid: update.sessionDid,
      });
      if (session?.state === "terminated") {
        throw new SessionTerminatedError();
      }
      if (!session) {
        return update; // ephemeral relay — no durable row, no seq burned
      }

      const counter = await CounterModel.findOneAndUpdate(
        { _id: update.documentId },
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
      );
      const seq = counter!.seq;

      const mongoUpdate = new DocumentUpdateModel({
        _id: update.id,
        documentId: update.documentId,
        seq,
        data: update.data,
        updateType: update.updateType,
        committed: update.committed,
        commitCid: update.commitCid,
        createdAt: update.createdAt,
        sessionDid: update.sessionDid,
        // Server-authoritative: the session row decides which app owns this stream —
        // an HTTP caller (e.g. /flush) has no trustworthy claim of its own.
        appType: session.appType ?? "ddoc",
        ...(update.agentAddress ? { agentAddress: update.agentAddress } : {}),
      });

      await mongoUpdate.save();
      if (update.updateType === "yjs_update") {
        void this.editActivity.record({ documentId: update.documentId, sessionDid: update.sessionDid, seq });
      }
      return { ...update, seq };
    } catch (error) {
      if (!(error instanceof SessionTerminatedError)) {
        logger.error({ err: error }, "Error creating update");
      }
      throw error;
    }
  }

  async getUpdate(updateId: string): Promise<DocumentUpdate | undefined> {
    try {
      const update = await DocumentUpdateModel.findById(updateId);
      if (!update) return undefined;

      return {
        id: update._id,
        documentId: update.documentId,
        data: update.data,
        updateType: update.updateType,
        committed: update.committed,
        commitCid: update.commitCid,
        createdAt: update.createdAt,
        sessionDid: update.sessionDid,
        seq: update.seq,
      };
    } catch (error) {
      logger.error({ err: error }, "Error getting update");
      return undefined;
    }
  }

  async getUpdatesByDocument(
    filters: { documentId: string; sessionDid: string },
    options: {
      limit?: number;
      offset?: number;
      committed?: boolean;
      sort?: "asc" | "desc";
    } = {}
  ): Promise<DocumentUpdate[]> {
    try {
      let query = DocumentUpdateModel.find(filters);

      // Filter by committed status
      if (options.committed !== undefined) {
        query = query.where({ committed: options.committed });
      }

      // Sort by creation time
      const sortOrder = options.sort === "desc" ? -1 : 1;
      query = query.sort({ createdAt: sortOrder });
      // Apply pagination
      if (options.offset !== undefined && options.offset > 0) {
        query = query.skip(options.offset);
      }
      if (options.limit !== undefined && options.limit > 0) {
        query = query.limit(options.limit);
      }

      const updates = await query.exec();

      return updates.map((update) => ({
        id: update._id,
        documentId: update.documentId,

        data: update.data,
        updateType: update.updateType,
        committed: update.committed,
        commitCid: update.commitCid,
        createdAt: update.createdAt,
        sessionDid: update.sessionDid,
        seq: update.seq,
      }));
    } catch (error) {
      logger.error({ err: error }, "Error getting updates by document");
      return [];
    }
  }

  async markUpdatesAsCommitted(updateIds: string[], commitId: string, documentId: string) {
    try {
      await DocumentUpdateModel.updateMany(
        { _id: { $in: updateIds }, documentId },
        {
          committed: true,
          commitCid: commitId,
        }
      );
    } catch (error) {
      logger.error({ err: error }, "Error marking updates as committed");
      throw error;
    }
  }

  async createSnapshot(snapshot: DocumentUpdate): Promise<DocumentUpdate> {
    const counter = await CounterModel.findOneAndUpdate(
      { _id: snapshot.documentId },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    const seq = counter!.seq;

    const doc = new DocumentUpdateModel({
      _id: snapshot.id,
      documentId: snapshot.documentId,
      seq,
      data: snapshot.data,
      updateType: "snapshot",
      publishedMarker: snapshot.publishedMarker ?? null,
      floorSeq: snapshot.floorSeq ?? null,
      committed: false,
      commitCid: null,
      createdAt: snapshot.createdAt,
      sessionDid: snapshot.sessionDid,
      appType: snapshot.appType,
    });
    await doc.save({ w: "majority", j: true });

    // Keep-latest: a superseded snapshot is unconditionally safe to drop.
    await DocumentUpdateModel.deleteMany({
      documentId: snapshot.documentId,
      sessionDid: snapshot.sessionDid,
      updateType: "snapshot",
      seq: { $lt: seq },
    });

    return { ...snapshot, seq, updateType: "snapshot" };
  }

  /**
   * View-plane keep-latest: one row per (documentId, fileKeyEpoch), overwritten in place.
   * fileKeyEpoch is client-asserted, so it never drives a destructive prune — recency comes
   * from the server-stamped createdAt at read time.
   */
  async upsertMirrorSnapshot(mirror: {
    documentId: string;
    data: string;
    fileKeyEpoch: number;
    sessionDid: string;
    createdAt: number;
  }): Promise<void> {
    await DocumentMirrorModel.findOneAndUpdate(
      { documentId: mirror.documentId, fileKeyEpoch: mirror.fileKeyEpoch },
      { $set: { data: mirror.data, createdAt: mirror.createdAt, authorSessionDid: mirror.sessionDid } },
      { upsert: true }
    );
  }

  /** The most recently written mirror snapshot (server-stamped createdAt), or null. Open read. */
  async getLatestMirror(
    documentId: string
  ): Promise<{ data: string; fileKeyEpoch: number; createdAt: number } | null> {
    const row: any = await DocumentMirrorModel.findOne({ documentId }).sort({ createdAt: -1 }).lean();
    if (!row) return null;
    return { data: row.data, fileKeyEpoch: row.fileKeyEpoch, createdAt: row.createdAt };
  }

  async getCurrentSeq(documentId: string): Promise<number> {
    const counter: any = await CounterModel.findById(documentId).lean();
    return counter?.seq ?? 0;
  }

  async getHydrationRange(
    documentId: string,
    sessionDid: string,
    options: { sinceSeq?: number; maxBytes?: number } = {}
  ): Promise<{ snapshot: DocumentUpdate | null; updates: DocumentUpdate[]; nextSeq: number | null; hasMore: boolean }> {
    const maxBytes = options.maxBytes ?? 9 * 1024 * 1024; // headroom under the 10MB socket buffer
    const startedAt = Date.now();

    const snapshotDoc: any = await DocumentUpdateModel.findOne({
      documentId, sessionDid, updateType: "snapshot",
    }).sort({ seq: -1 }).lean();

    // Cut the tail at the snapshot's authorship FLOOR, not its own seq: the snapshot is
    // only provably complete up to floorSeq, so seq > floorSeq re-serves any update the
    // author never applied (persist-before-fanout race) instead of orphaning it below the
    // snapshot's seq. Legacy floor-less snapshots fall back to seq (pre-fix behavior).
    const baseSeq = snapshotDoc ? (snapshotDoc.floorSeq ?? snapshotDoc.seq) : 0;
    const includeSnapshot = !(options.sinceSeq !== undefined && options.sinceSeq >= baseSeq);
    const fromSeq = includeSnapshot ? baseSeq : options.sinceSeq!;

    // Streamed, never materialized. This was an unbounded find().lean() that pulled EVERY
    // remaining row of the (documentId, sessionDid) stream into one array before the loop
    // below sliced out a single page — and because the client pages via hasMore/nextSeq,
    // each page re-read the whole tail again. On large streams that dragged GBs out of Mongo
    // and OOM-killed the web dyno. Page semantics below are unchanged: same byte budget,
    // same break condition, same hasMore/nextSeq.
    const cursor = DocumentUpdateModel.find({
      documentId, sessionDid, updateType: { $ne: "snapshot" }, seq: { $gt: fromSeq },
    }).sort({ seq: 1 }).lean().cursor();

    const updates: DocumentUpdate[] = [];
    const snapshotBytes = includeSnapshot && snapshotDoc ? (snapshotDoc.data?.length ?? 0) : 0;
    let bytes = snapshotBytes;
    let hasMore = false;
    let nextSeq: number | null = null;
    let scanned = 0;
    try {
      if (snapshotBytes >= maxBytes) {
        // A snapshot that alone fills the page budget is served by itself — the loop below
        // force-includes one update per page, which here could push the emit past the socket
        // buffer. The cursor resumes at the floor, where the snapshot is no longer included.
        const first: any = await cursor.next();
        if (first) { scanned = 1; hasMore = true; nextSeq = fromSeq; }
      } else {
        for (let r: any = await cursor.next(); r; r = await cursor.next()) {
          scanned++;
          bytes += r.data?.length ?? 0;
          if (updates.length > 0 && bytes > maxBytes) { hasMore = true; nextSeq = updates[updates.length - 1].seq!; break; }
          updates.push({ id: r._id, documentId: r.documentId, seq: r.seq, data: r.data, updateType: r.updateType, committed: r.committed, commitCid: r.commitCid, createdAt: r.createdAt, sessionDid: r.sessionDid, publishedMarker: r.publishedMarker });
        }
      }
    } finally {
      try { await cursor.close(); } catch { /* cleanup is best-effort; the page is already built */ }
    }

    const snapshot: DocumentUpdate | null = includeSnapshot && snapshotDoc
      ? { id: snapshotDoc._id, documentId: snapshotDoc.documentId, seq: snapshotDoc.seq, data: snapshotDoc.data, updateType: "snapshot", committed: false, commitCid: null, createdAt: snapshotDoc.createdAt, sessionDid: snapshotDoc.sessionDid, publishedMarker: snapshotDoc.publishedMarker, floorSeq: snapshotDoc.floorSeq ?? null }
      : null;

    const elapsedMs = Date.now() - startedAt;
    const slow = elapsedMs > HYDRATION_SLOW_MS;
    const large = bytes >= HYDRATION_LARGE_BYTES || scanned >= HYDRATION_LARGE_ROWS;
    if (slow || large) {
      // scanned = rows pulled off the cursor (the page, plus the row that broke the budget).
      perfLogger.warn(
        {
          doc: documentId,
          sinceSeq: options.sinceSeq ?? null,
          hasSnapshot: !!snapshotDoc,
          scanned,
          served: updates.length,
          bytes,
          hasMore,
          ms: elapsedMs,
        },
        slow ? "slow hydration" : "large hydration"
      );
    }

    return { snapshot, updates, nextSeq, hasMore };
  }

  // Document metadata (pre-publish recovery: owner-authored editLock + title)
  async upsertDocumentMeta(meta: {
    documentId: string;
    sessionDid: string;
    ownerDid: string | null;
    ownerIdentityDid: string | null;
    portalAddress: string | null;
    ddocId: string | null;
    appType: AppType;
    editLock: string | null;
    title: string | null;
    contractPinned?: boolean;
    ownerAddress?: string;
  }): Promise<void> {
    await DocumentMetaModel.findOneAndUpdate(
      { _id: meta.documentId },
      {
        $setOnInsert: {
          ownerDid: meta.ownerDid,
          ownerIdentityDid: meta.ownerIdentityDid,
          portalAddress: meta.portalAddress,
          ddocId: meta.ddocId,
          appType: meta.appType,
          ...(meta.contractPinned ? { contractPinned: true } : {}),
          ...(meta.contractPinned && meta.ownerAddress ? { ownerAddress: meta.ownerAddress.toLowerCase() } : {}),
        },
        $set: {
          sessionDid: meta.sessionDid,
          editLock: meta.editLock,
          title: meta.title,
          updatedAt: Date.now(),
        },
      },
      { upsert: true, new: true, writeConcern: { w: "majority", j: true } }
    );
    if (meta.ddocId) {
      await DocumentMetaModel.updateOne(
        { _id: meta.documentId, $or: [{ ddocId: null }, { ddocId: { $exists: false } }] },
        { $set: { ddocId: meta.ddocId } }
      );
    }
  }

  // First-writer-immutable document->owner binding (see docs/architecture/edit-permission.md).
  // The pin closes C1: a colliding appFileId minted on another portal can never rebind an
  // already-pinned documentId. Returns the EFFECTIVE portalAddress so the caller can reject
  // a mismatch atomically (no read-modify-write race). Two steps so a LEGACY row that predates
  // the pin (portalAddress null/absent) gets backfilled instead of locking its real owner out —
  // a filter-guarded upsert would dup-key on an already-pinned _id, so the ensure-then-backfill
  // split is deliberate. Mirrors session-manager.fillOwnerIdentityDidIfAbsent.
  async pinDocumentPortalIfAbsent(p: {
    documentId: string;
    portalAddress: string;
    ownerDid: string | null;
    ownerIdentityDid: string | null;
    sessionDid: string;
    ddocId: string | null;
    appType: AppType;
    /** When set, a row pinned to a different ownerDid gets no ddocId backfill. */
    expectedOwnerDid?: string;
    /** A Collaborator room's pin, written under the contract. */
    contractPinned?: boolean;
    /** The creator's member address, written with contractPinned. */
    ownerAddress?: string;
  }): Promise<{ portalAddress: string | null; ownerDid: string | null; ownerAddress: string | null }> {
    // 1. Ensure the row exists; pin all binding fields on INSERT only.
    await DocumentMetaModel.findOneAndUpdate(
      { _id: p.documentId },
      {
        $setOnInsert: {
          portalAddress: p.portalAddress,
          ownerDid: p.ownerDid,
          ownerIdentityDid: p.ownerIdentityDid,
          sessionDid: p.sessionDid,
          updatedAt: Date.now(),
          isPublished: false,
          ddocId: p.ddocId,
          appType: p.appType,
          ...(p.contractPinned ? { contractPinned: true } : {}),
          ...(p.contractPinned && p.ownerAddress ? { ownerAddress: p.ownerAddress.toLowerCase() } : {}),
        },
      },
      { upsert: true, writeConcern: { w: "majority", j: true } }
    );
    // 2. Backfill a legacy null/absent portal — never overwrites an existing real pin.
    await DocumentMetaModel.updateOne(
      { _id: p.documentId, $or: [{ portalAddress: null }, { portalAddress: { $exists: false } }] },
      { $set: { portalAddress: p.portalAddress } }
    );
    // 3. Read the effective pin.
    const doc: any = await DocumentMetaModel.findById(p.documentId).select("portalAddress ownerDid ownerAddress").lean();
    const effective: string | null = doc?.portalAddress ?? null;
    const ownerDid: string | null = doc?.ownerDid ?? null;
    const otherOwner = p.expectedOwnerDid !== undefined && ownerDid !== null && ownerDid !== p.expectedOwnerDid;
    // 4. Backfill ddocId only for the pinned portal: the caller is rejected on a mismatch, and
    // a write-once value must not be settable by that rejected caller.
    if (p.ddocId && !otherOwner && effective && effective.toLowerCase() === p.portalAddress.toLowerCase()) {
      await DocumentMetaModel.updateOne(
        { _id: p.documentId, $or: [{ ddocId: null }, { ddocId: { $exists: false } }] },
        { $set: { ddocId: p.ddocId } }
      );
    }
    return { portalAddress: effective, ownerDid, ownerAddress: doc?.ownerAddress ?? null };
  }

  async getDocumentMeta(
    documentId: string
  ): Promise<{ editLock: string | null; title: string | null } | null> {
    const meta: any = await DocumentMetaModel.findById(documentId).select("editLock title").lean();
    if (!meta) return null;
    return { editLock: meta.editLock ?? null, title: meta.title ?? null };
  }

  // The pinned on-chain name, first owner and Portal, for Collaborator rooms.
  async getDocumentAnchor(documentId: string): Promise<DocumentAnchor | null> {
    const meta: any = await DocumentMetaModel.findById(documentId)
      .select("ddocId ownerDid ownerIdentityDid portalAddress contractPinned ownerAddress")
      .lean();
    if (!meta) return null;
    return {
      ddocId: meta.ddocId ?? null,
      ownerDid: meta.ownerDid ?? null,
      ownerIdentityDid: meta.ownerIdentityDid ?? null,
      portalAddress: meta.portalAddress ?? null,
      contractPinned: meta.contractPinned === true,
      ownerAddress: meta.ownerAddress ?? null,
    };
  }

  async getMoveRecord(portal: string): Promise<MoveRecord | null> {
    const row: any = await WorkspaceMoveRecordModel.findById(portal.toLowerCase())
      .select("members fileCountAtMove")
      .lean();
    if (!row) return null;
    return {
      members: Array.isArray(row.members) ? row.members : [],
      fileCountAtMove: Number(row.fileCountAtMove),
    };
  }

  // Adds new identities and updates known ones, never drops one; fileCountAtMove is kept from the first write.
  async mergeMoveRecord(
    portal: string,
    members: Array<{ identityDid: string; member: string }>,
    fileCountAtMove?: number
  ): Promise<void> {
    const ids = members.map((m) => m.identityDid);
    await WorkspaceMoveRecordModel.updateOne(
      { _id: portal.toLowerCase() },
      [
        {
          $set: {
            members: {
              $concatArrays: [
                {
                  $filter: {
                    input: { $ifNull: ["$members", []] },
                    as: "m",
                    cond: { $not: [{ $in: ["$$m.identityDid", { $literal: ids }] }] },
                  },
                },
                { $literal: members },
              ],
            },
            ...(fileCountAtMove !== undefined
              ? { fileCountAtMove: { $ifNull: ["$fileCountAtMove", { $literal: fileCountAtMove }] } }
              : {}),
            updatedAt: { $literal: Date.now() },
          },
        },
      ],
      { upsert: true, setDefaultsOnInsert: false, writeConcern: { w: "majority", j: true } }
    );
  }

  // Wire-format lock. No row means ECIES.
  async getWireFormat(documentId: string): Promise<WireFormat> {
    const row: any = await DocumentWireFormatModel.findById(documentId).select("wireFormat").lean();
    return row?.wireFormat === "xchacha" ? "xchacha" : "ecies";
  }

  // Idempotent under a race: two concurrent auths both end locked, exactly one sees true.
  async lockWireFormat(documentId: string): Promise<boolean> {
    try {
      const res = await DocumentWireFormatModel.updateOne(
        { _id: documentId },
        { $setOnInsert: { wireFormat: "xchacha", lockedAt: Date.now() } },
        { upsert: true, writeConcern: { w: "majority", j: true } }
      );
      return res.upsertedCount === 1;
    } catch (err) {
      // A concurrent upsert on the same _id can surface as a duplicate-key error instead
      // of a clean loss of the upsertedCount race; the other caller took the lock.
      if (typeof err === "object" && err !== null && "code" in err && (err as { code: unknown }).code === 11000) {
        return false;
      }
      throw err;
    }
  }

  async setMinEditEpoch(documentId: string, epoch: number): Promise<void> {
    await DocumentEditEpochModel.findOneAndUpdate(
      { _id: documentId },
      { $max: { minEditEpoch: epoch } },
      { upsert: true }
    );
  }

  async getMinEditEpoch(documentId: string): Promise<number> {
    const row: any = await DocumentEditEpochModel.findById(documentId).lean();
    return row?.minEditEpoch ?? 0;
  }

  // Record the epoch each evicted handle was removed at (monotonic $max, so a re-eviction only
  // raises it). Consulted by the LIVE per-actor re-check — see isStillAdmitted.
  async setEvictedHandles(documentId: string, handles: string[], epoch: number): Promise<void> {
    const update: Record<string, number> = {};
    for (const h of handles) update[`evictedHandles.${h}`] = epoch;
    if (Object.keys(update).length === 0) return;
    await DocumentEditEpochModel.findOneAndUpdate(
      { _id: documentId },
      { $max: update },
      { upsert: true }
    );
  }

  // The epoch a specific handle was evicted at, or undefined if it was never evicted. The LIVE
  // re-check kicks a socket iff its admitted editEpoch is below this — never a non-evicted handle.
  async getEvictedHandleEpoch(documentId: string, handle: string): Promise<number | undefined> {
    const row: any = await DocumentEditEpochModel.findById(documentId).lean();
    const v = row?.evictedHandles?.[handle];
    return typeof v === "number" ? v : undefined;
  }

  // Discovery: docs bound to the proven owner (identity DID or portal owner DID) — recovery for a wiped device.
  async listDocumentsForOwner(
    by: { ownerIdentityDid?: string; ownerDid?: string; portalAddress?: string }
  ): Promise<{
    documents: Array<{
      documentId: string;
      ddocId: string | null;
      editLock: string | null;
      title: string | null;
      appType: AppType;
    }>;
    deletedDocumentIds: string[];
    deletedDocuments: Array<{ documentId: string; ddocId: string | null }>;
  }> {
    const filter: Record<string, any> = {};
    if (by.ownerIdentityDid) filter.ownerIdentityDid = by.ownerIdentityDid;
    else if (by.ownerDid) filter.ownerDid = by.ownerDid;
    else return { documents: [], deletedDocumentIds: [], deletedDocuments: [] };
    // Published docs are discovered via the indexer; the collab server only lists
    // unpublished durable docs (the publish reconciler flips this flag).
    filter.isPublished = { $ne: true };

    const metas: any[] = await DocumentMetaModel.find(filter)
      .select("editLock title appType portalAddress tombstonedAt ddocId")
      .lean();

    // Scope to the portal the caller proved. A team editLock is an identity envelope and
    // decrypts on ANY portal, so without this the client merges another workspace's doc on
    // whichever portal pass reaches it first and stamps it with the wrong portal. Matched in
    // JS, not in the query: stored portals are not case-normalised (the pin at
    // pinDocumentPortalIfAbsent compares case-insensitively) and the indexed filter above
    // already bounds this to tens of rows. Rows predating the pin (null portal) have nothing
    // to match on, so they stay visible on every pass rather than becoming unrecoverable.
    const scope = typeof by.portalAddress === "string" ? by.portalAddress.toLowerCase() : null;
    const scoped = scope
      ? metas.filter((m) => !m.portalAddress || String(m.portalAddress).toLowerCase() === scope)
      : metas;

    // Deleted docs must never be offered for recovery: a tombstone is final, while the meta
    // row itself lingers until the grace purge. Their ids go back separately so a client
    // that already re-added one can drop it.
    const documents = scoped
      .filter((m) => !m.tombstonedAt)
      .map((m) => ({
        documentId: m._id,
        ddocId: m.ddocId ?? null,
        editLock: m.editLock ?? null,
        title: m.title ?? null,
        appType: (m.appType as AppType) ?? "ddoc",
      }));
    const deletedDocumentIds = scoped.filter((m) => m.tombstonedAt).map((m) => String(m._id));
    const deletedDocuments = scoped
      .filter((m) => m.tombstonedAt)
      .map((m) => ({ documentId: String(m._id), ddocId: m.ddocId ?? null }));
    return { documents, deletedDocumentIds, deletedDocuments };
  }

  // Publish-reconciler candidate set: unpublished durable docs that have a portal to
  // resolve on-chain. Rows without a portalAddress can't be checked, so they are skipped.
  async listUnpublishedMetaRefs(
    limit: number
  ): Promise<Array<{ documentId: string; portalAddress: string; ddocId: string | null }>> {
    const rows: any[] = await DocumentMetaModel.find({
      isPublished: { $ne: true },
      portalAddress: { $ne: null },
      $or: [{ _id: { $not: LINK_ID_RE } }, { ddocId: { $ne: null } }],
    })
      .select("portalAddress ddocId")
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();
    return rows.map((r) => ({
      documentId: r._id,
      portalAddress: r.portalAddress,
      ddocId: r.ddocId ?? null,
    }));
  }

  async markDocumentsPublished(
    docs: Array<{ documentId: string; fileId: string }>
  ): Promise<void> {
    if (docs.length === 0) return;
    // Per-doc onChainFileId, so a single updateMany won't do — one updateOne each.
    await DocumentMetaModel.bulkWrite(
      docs.map((d) => ({
        updateOne: {
          filter: { _id: d.documentId },
          update: { $set: { isPublished: true, onChainFileId: d.fileId } },
        },
      }))
    );
  }

  async hasEarlierSessionRow(documentId: string, sessionDid: string, seq: number): Promise<boolean> {
    const row = await DocumentUpdateModel.exists({ documentId, sessionDid, seq: { $lt: seq } });
    return row !== null;
  }

  async advanceEditedHour(documentId: string, bucket: number): Promise<boolean> {
    const result = await DocumentMetaModel.updateOne(
      { _id: documentId, $or: [{ editedHour: null }, { editedHour: { $lt: bucket } }] },
      { $set: { editedHour: bucket, editPushPending: true, editPushMisses: 0 } }
    );
    return result.matchedCount > 0;
  }

  async getEditedHour(documentId: string): Promise<number | null | undefined> {
    const row: any = await DocumentMetaModel.findById(documentId).select("editedHour").lean();
    if (!row) return undefined;
    return typeof row.editedHour === "number" ? row.editedHour : null;
  }

  async listPendingEditActivity(limit: number): Promise<PendingEditActivity[]> {
    const rows: any[] = await DocumentMetaModel.find({
      editPushPending: true,
      isPublished: true,
      portalAddress: { $ne: null },
      tombstonedAt: null,
      editedHour: { $type: "number" },
      $or: [{ _id: { $not: LINK_ID_RE } }, { ddocId: { $ne: null } }],
    })
      .select("portalAddress ddocId editedHour")
      .sort({ editPushMisses: 1 })
      .limit(limit)
      .lean();
    return rows.map((r) => ({
      documentId: String(r._id),
      portalAddress: r.portalAddress,
      appFileId: r.ddocId ?? String(r._id),
      editedHour: r.editedHour,
    }));
  }

  // Every write matches the bucket that was sent, so a newer bucket stays pending.
  async settleEditActivity(outcomes: EditActivityOutcome[], maxMisses: number): Promise<void> {
    const ops = outcomes.flatMap(({ documentId, editedHour, status }): object[] => {
      const filter = { _id: documentId, editedHour };
      if (status === "notFound") {
        return [
          { updateOne: { filter, update: { $inc: { editPushMisses: 1 } } } },
          {
            updateOne: {
              filter: { ...filter, editPushMisses: { $gte: maxMisses } },
              update: { $set: { editPushPending: false } },
            },
          },
        ];
      }
      return [{ updateOne: { filter, update: { $set: { editPushPending: false, editPushMisses: 0 } } } }];
    });
    if (ops.length > 0) await DocumentMetaModel.bulkWrite(ops as any);
  }

  /** Open existence probe: lets the client distinguish "created but not yet
   *  published" (meta row exists from the owner's session) from a real 404. */
  async getShareContext(
    documentId: string
  ): Promise<{ exists: boolean; isPublished: boolean }> {
    const meta: any = await DocumentMetaModel.findById(documentId)
      .select("isPublished")
      .lean();
    if (!meta) return { exists: false, isPublished: false };
    return {
      exists: true,
      isPublished: meta.isPublished === true,
    };
  }

  // Commit management
  async createCommit(commit: DocumentCommit): Promise<DocumentCommit> {
    try {
      const mongoCommit = new DocumentCommitModel({
        _id: commit.id,
        documentId: commit.documentId,

        cid: commit.cid,
        updates: commit.updates,
        createdAt: commit.createdAt,
        sessionDid: commit.sessionDid,
        appType: commit.appType,
      });

      await mongoCommit.save();

      // Mark associated updates as committed
      await this.markUpdatesAsCommitted(commit.updates, commit.cid, commit.documentId);

      return commit;
    } catch (error) {
      logger.error({ err: error }, "Error creating commit");
      throw error;
    }
  }

  async getCommit(commitId: string): Promise<DocumentCommit | undefined> {
    try {
      const commit = await DocumentCommitModel.findById(commitId);
      if (!commit) return undefined;

      return {
        id: commit._id,
        documentId: commit.documentId,
        cid: commit.cid,
        updates: commit.updates,
        createdAt: commit.createdAt,
        sessionDid: commit.sessionDid,
      };
    } catch (error) {
      logger.error({ err: error }, "Error getting commit");
      return undefined;
    }
  }

  async getCommitsByDocument(
    filters: { documentId: string; sessionDid: string },
    options: {
      limit?: number;
      offset?: number;
      sort?: "asc" | "desc";
    } = {}
  ): Promise<DocumentCommit[]> {
    try {
      let query = DocumentCommitModel.find(filters);

      // Sort by creation time
      const sortOrder = options.sort === "desc" ? -1 : 1;
      query = query.sort({ createdAt: sortOrder });

      // Apply pagination
      if (options.offset) {
        query = query.skip(options.offset);
      }
      if (options.limit) {
        query = query.limit(options.limit);
      }

      const commits = await query.exec();

      return commits.map((commit) => ({
        id: commit._id,
        documentId: commit.documentId,
        cid: commit.cid,
        updates: commit.updates,
        createdAt: commit.createdAt,
        sessionDid: commit.sessionDid,
      }));
    } catch (error) {
      logger.error({ err: error }, "Error getting commits by document");
      return [];
    }
  }

  async countUpdatesByDocument(
    filters: { documentId: string; sessionDid: string },
    options: { committed?: boolean } = {}
  ): Promise<number> {
    try {
      const query: Record<string, any> = { ...filters };
      if (options.committed !== undefined) {
        query.committed = options.committed;
      }
      return await DocumentUpdateModel.countDocuments(query);
    } catch (error) {
      logger.error({ err: error }, "Error counting updates");
      return 0;
    }
  }

  async countCommitsByDocument(
    filters: { documentId: string; sessionDid: string }
  ): Promise<number> {
    try {
      return await DocumentCommitModel.countDocuments(filters);
    } catch (error) {
      logger.error({ err: error }, "Error counting commits");
      return 0;
    }
  }

  // Statistics
  async getStats() {
    try {
      const [updates, commits] = await Promise.all([
        DocumentUpdateModel.countDocuments(),
        DocumentCommitModel.countDocuments(),
      ]);

      return {
        updates,
        commits,
      };
    } catch (error) {
      logger.error({ err: error }, "Error getting stats");
      return {
        updates: 0,
        commits: 0,
      };
    }
  }

  // Owner-only permanent delete: wipes every collection scoped to this document.
  async purgeDocument(documentId: string): Promise<void> {
    await Promise.all([
      DocumentUpdateModel.deleteMany({ documentId }),
      DocumentCommitModel.deleteMany({ documentId }),
      DocumentMetaModel.deleteOne({ _id: documentId }),
      SessionModel.deleteMany({ documentId }),
      CounterModel.deleteOne({ _id: documentId }),
      DocumentMirrorModel.deleteMany({ documentId }),
      DocumentEditEpochModel.deleteOne({ _id: documentId }),
      DocumentWireFormatModel.deleteOne({ _id: documentId }),
    ]);
  }

  // Reversible tombstone driven by the on-chain DeletedFile webhook (see
  // docs/architecture/edit-permission.md). Idempotent: a second call against an
  // already-tombstoned doc still returns true instead of erroring.
  async tombstoneDocument(documentId: string, reason: string): Promise<boolean> {
    const res = await DocumentMetaModel.updateOne(
      { _id: documentId, tombstonedAt: null },
      { $set: { tombstonedAt: Date.now(), tombstoneReason: reason } }
    );
    if (res.matchedCount > 0) return true;
    const existing: any = await DocumentMetaModel.findById(documentId).select("tombstonedAt").lean();
    return !!existing?.tombstonedAt;
  }

  async isTombstoned(documentId: string): Promise<boolean> {
    const m: any = await DocumentMetaModel.findById(documentId).select("tombstonedAt").lean();
    return !!m?.tombstonedAt;
  }

  // Grace-window irreversible purge. Reuses the existing collection deletes.
  async purgeTombstonedBefore(cutoffMs: number, batchSize: number): Promise<string[]> {
    const rows: any[] = await DocumentMetaModel.find({ tombstonedAt: { $ne: null, $lte: cutoffMs } })
      .select("_id")
      .limit(batchSize)
      .lean();
    const ids = rows.map((r) => String(r._id));
    for (const id of ids) await this.purgeDocument(id);
    return ids;
  }

  // Conservative orphan GC: terminated update streams (both apps) with no live sibling
  // session, no editLock, and no snapshot row. The purge is documentId-scoped, so a live
  // sibling must be ruled out first — a real draft always has an editLock or a snapshot,
  // so it is never swept; a terminated legacy dsheet stream's durability is its IPFS commit.
  async collectOrphans(graceMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - graceMs);
    const terminated: any[] = await SessionModel.find({
      state: "terminated", createdAt: { $lt: cutoff },
    }).lean();

    let purged = 0;
    for (const s of terminated) {
      // Pre-durable sessions (insert-only portalAddress key absent) predate the
      // editLock/snapshot invariant this sweep relies on — never sweep them.
      if (!Object.prototype.hasOwnProperty.call(s, "portalAddress")) continue;
      // A live sibling session owns this document's stream — never purge under it.
      const live = await SessionModel.findOne({ documentId: s.documentId, state: { $ne: "terminated" } })
        .select("_id")
        .lean();
      if (live) continue;
      const meta: any = await DocumentMetaModel.findById(s.documentId).lean();
      if (meta?.editLock) continue; // real draft — never sweep
      const snap: any = await DocumentUpdateModel.findOne({ documentId: s.documentId, updateType: "snapshot" }).sort({ seq: -1 }).lean();
      if (snap) continue; // has a hydration base — never sweep
      const legacy: any = await DocumentUpdateModel.findOne({ documentId: s.documentId, seq: { $exists: false } }).select("_id").lean();
      if (legacy) continue; // pre-durable rows awaiting seq backfill — never sweep
      await DocumentUpdateModel.deleteMany({ documentId: s.documentId });
      await DocumentCommitModel.deleteMany({ documentId: s.documentId });
      await SessionModel.deleteMany({ documentId: s.documentId });
      await CounterModel.deleteOne({ _id: s.documentId });
      await DocumentWireFormatModel.deleteOne({ _id: s.documentId });
      purged++;
    }
    return purged;
  }

  // Clear all data (useful for testing)
  async clear() {
    try {
      await Promise.all([DocumentUpdateModel.deleteMany({}), DocumentCommitModel.deleteMany({})]);
    } catch (error) {
      logger.error({ err: error }, "Error clearing data");
      throw error;
    }
  }
}

export const mongodbStore = new MongoDBStore();
