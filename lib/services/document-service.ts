import { logger } from '@/lib/logger';
import { TtlMap } from '@/lib/caches/ttl-map';
import { getEvoSdk } from './evo-sdk-service';
import { stateTransitionService } from './state-transition-service';
import { createOutcomeOf, type CreateOutcome } from './create-outcome';
import { contractIdIsConfigured, YAPPR_CONTRACT_ID } from '../constants';
import { postListingWherePrefix, postOwnerIndexOrderPrefix, postOwnerIndexPrefix, postsHaveLanguage } from '@/lib/contract-topology';
import { documentToPlainObject, queryDocuments, type QueryDocumentsOptions, type DocumentWhereClause, type DocumentOrderByClause } from './sdk-helpers';
import { chunk, mapLimit, MAX_IN_CLAUSE_VALUES, paginateFetchAll, type PaginateFetchResult } from './pagination-utils';

export interface QueryOptions {
  where?: DocumentWhereClause[];
  orderBy?: DocumentOrderByClause[];
  limit?: number;
  startAfter?: string;
  startAt?: string;
}

export interface DocumentResult<T> {
  documents: T[];
  nextCursor?: string;
  prevCursor?: string;
}

/**
 * Query raw documents through the shared document-service path.
 * This keeps the raw `sdk.documents.query(...)` behavior centralized in one layer.
 */
export async function queryRawDocuments(options: QueryDocumentsOptions): Promise<Record<string, unknown>[]> {
  if (!contractIdIsConfigured(options.dataContractId)) return [];
  const sdk = await getEvoSdk();
  return queryDocuments(sdk, options);
}

/**
 * How many posts one batch of owners may contribute to a new-posts check.
 * The check covers seconds to minutes, so reaching this is unusual; when it
 * happens the walk is logged and the newest posts read so far are kept.
 */
const NEW_POSTS_BATCH_CAP = 1000;

/** `docs` de-duplicated by `$id`, newest `$createdAt` first, at most `limit`. */
export function newestDistinctDocuments(
  docs: Record<string, unknown>[],
  limit: number
): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const doc of docs) {
    const id = doc.$id as string | undefined;
    if (id && !byId.has(id)) byId.set(id, doc);
  }
  return Array.from(byId.values())
    .sort((a, b) => Number(b.$createdAt ?? 0) - Number(a.$createdAt ?? 0))
    .slice(0, limit);
}

/**
 * The newest `limit` posts by any of `ownerIds` created after
 * `sinceTimestamp`. Platform caps `in` at 100 values and the
 * `[$ownerId, $createdAt]` index returns owner by owner, so one capped query
 * would be refused past 100 owners and would drop the newest posts of
 * high-id owners. Instead each batch of at most 100 owners is read to the
 * end, and the limit applies after merging.
 *
 * `complete` is false when a batch stopped early (a continuation page
 * failed, or it reached NEW_POSTS_BATCH_CAP) and kept only the posts read
 * before that: owners later in that batch may have newer posts than some
 * returned, so a caller must not treat the scan as covering everything up
 * to the newest post it got. `failure` distinguishes a failed continuation
 * from the intentional batch cap, so callers can back off without losing posts.
 */
export async function queryPostsByOwnersSince(
  ownerIds: string[],
  sinceTimestamp: number,
  limit = 50,
  contractId = YAPPR_CONTRACT_ID
): Promise<{ posts: Record<string, unknown>[]; complete: boolean; failure?: Error }> {
  const owners = Array.from(new Set(ownerIds.filter(Boolean)));
  if (owners.length === 0) return { posts: [], complete: true };
  let complete = true;
  let failure: Error | undefined;

  const sdk = await getEvoSdk();
  const batches = await mapLimit(chunk(owners, MAX_IN_CLAUSE_VALUES), 3, async (batch) => {
    const query = {
      dataContractId: contractId,
      documentTypeName: 'post',
      // v13's `ownerAndTime` starts at `live`: pin it first (tombstones are not new posts).
      where: [
        ...postOwnerIndexPrefix(),
        ['$ownerId', 'in', batch],
        ['$createdAt', '>', sinceTimestamp],
      ] as DocumentWhereClause[],
      orderBy: [...postOwnerIndexOrderPrefix(), ['$ownerId', 'asc'], ['$createdAt', 'asc']] as DocumentOrderByClause[],
    };
    // Read to the end, collecting as it goes: a continuation that fails keeps
    // the pages already read, so the check never comes back empty for that.
    const read: Record<string, unknown>[] = [];
    try {
      const { reachedLimit } = await paginateFetchAll(sdk, () => ({ ...query }), (doc) => {
        read.push(doc);
        return doc;
      }, { maxResults: NEW_POSTS_BATCH_CAP, inClause: true });
      // Owner-ordered: a capped batch may have left newer posts of later owners unread.
      if (reachedLimit) complete = false;
    } catch (error) {
      if (read.length === 0) throw error;
      complete = false;
      failure ??= error instanceof Error ? error : new Error('Following-feed continuation failed');
      logger.warn('queryPostsByOwnersSince: a continuation page failed; keeping the posts read so far', error);
    }
    return read;
  });

  return { posts: newestDistinctDocuments(batches.flat(), limit), complete, ...(failure ? { failure } : {}) };
}

/**
 * The newest-first post timeline after `sinceTimestamp`: the per-language
 * `languageTimeline [language, $createdAt]` where posts carry a language (v2,
 * v9), the one global `timeline [$createdAt]` where they do not (v10, which
 * ignores `language`), keyed on the live marker on v17 (`[live, $createdAt]`,
 * pinned `live == true`: tombstones are not on it). An empty `language` drops
 * the language pin.
 */
export function postTimelineClauses(
  language: string,
  sinceTimestamp = 0
): { where: DocumentWhereClause[]; orderBy: DocumentOrderByClause[] } {
  const where: DocumentWhereClause[] = [...postListingWherePrefix(), ['$createdAt', '>', sinceTimestamp]];
  const orderBy: DocumentOrderByClause[] = [['$createdAt', 'desc']];

  if (language && postsHaveLanguage()) {
    where.unshift(['language', '==', language]);
    orderBy.unshift(['language', 'asc']);
  }
  return { where, orderBy };
}

/**
 * Query all posts newer than a timestamp.
 */
export async function queryPostsSince(
  sinceTimestamp: number,
  limit = 50,
  language = 'en',
  contractId = YAPPR_CONTRACT_ID
): Promise<Record<string, unknown>[]> {
  const { where, orderBy } = postTimelineClauses(language, sinceTimestamp);

  return queryRawDocuments({
    dataContractId: contractId,
    documentTypeName: 'post',
    where,
    orderBy,
    limit,
  });
}

/**
 * A created document as the service transforms it. Platform stamps
 * `$createdAt` with the block time, so the document a write returns without
 * reading it back (the one it built) has none, and `new Date(undefined)` is
 * an Invalid Date that renders as no time at all. Until a read returns the
 * real one, `startedAt` (when the write began) stands in for it: it is no
 * later than the block time, so a feed's newer-than cursor built from it
 * never skips another post that landed while the write was confirming.
 */
export function withCreationTime(doc: Record<string, unknown>, startedAt: number): Record<string, unknown> {
  return doc.$createdAt == null && doc.createdAt == null ? { ...doc, $createdAt: startedAt } : doc;
}

/** The document changed since the edit being saved was made from it. */
export class StaleRevisionError extends Error {
  constructor(message = 'This product was changed somewhere else since you opened it. Reload it and make your changes again.') {
    super(message)
    this.name = 'StaleRevisionError'
  }
}

/**
 * Documents by id, held for two minutes, with fills fenced against
 * invalidation. A read that was already waiting on Platform when its document
 * was deleted from the cache (or the cache cleared) answers its own caller
 * but does not cache its response: that response may predate the
 * invalidation, and caching it would hand the old document to the very read
 * that refreshed it, as a quote of a since-deleted reply did (RC16-I-04).
 */
class DocumentCache<T> extends TtlMap<string, T> {
  /** Every delete and clear so far, which numbers each one. */
  private invalidations = 0;
  /** The number of the last clear. */
  private clearedAt = 0;
  /** The number of each id's last delete, kept while reads are in flight. */
  private readonly deletedAt = new Map<string, number>();
  private readsInFlight = 0;

  override delete(id: string): boolean {
    this.invalidations += 1;
    if (this.readsInFlight > 0) this.deletedAt.set(id, this.invalidations);
    return super.delete(id);
  }

  override clear(): void {
    this.invalidations += 1;
    this.clearedAt = this.invalidations;
    this.deletedAt.clear();
    super.clear();
  }

  /**
   * Runs `read`, whose `fill` caches a document only if nothing invalidated
   * its id since `read` began.
   */
  async fencedRead<R>(read: (fill: (id: string, value: T) => void) => Promise<R>): Promise<R> {
    const startedAt = this.invalidations;
    let active = true;
    this.readsInFlight += 1;
    try {
      return await read((id, value) => {
        if (active && this.clearedAt <= startedAt && (this.deletedAt.get(id) ?? 0) <= startedAt) this.set(id, value);
      });
    } finally {
      active = false;
      this.readsInFlight -= 1;
      // No read left to fence, and later ones start past every number here.
      if (this.readsInFlight === 0) this.deletedAt.clear();
    }
  }
}

/** A caller waiting on a queued by-id read. */
interface ReadWaiter<T> {
  resolve: (value: T | null) => void;
  reject: (error: unknown) => void;
}

export abstract class BaseDocumentService<T> {
  protected readonly contractId: string;
  protected readonly documentType: string;
  /** Documents by id, held for two minutes ({@link DocumentCache}). */
  protected cache = new DocumentCache<T>(2 * 60 * 1000);
  /** Ids {@link getOrThrow} was asked for since the last read went out, with their callers. */
  private queuedReads: Map<string, ReadWaiter<T>[]> | null = null;

  constructor(documentType: string, contractId?: string) {
    this.contractId = contractId ?? YAPPR_CONTRACT_ID;
    this.documentType = documentType;
  }

  /** Optional product services use an empty contract id to mean unavailable. */
  isConfigured(): boolean {
    return contractIdIsConfigured(this.contractId);
  }

  /**
   * Query documents through the raw query path.
   * `where` operands must already use the correct query encoding for each field.
   */
  async query(options: QueryOptions = {}): Promise<DocumentResult<T>> {
    if (!this.isConfigured()) return { documents: [] };
    try {
      const sdk = await getEvoSdk();

      logger.debug(`Querying ${this.documentType} documents:`, {
        dataContractId: this.contractId,
        documentTypeName: this.documentType,
        ...options
      });

      const rawDocuments = await queryDocuments(sdk, {
        dataContractId: this.contractId,
        documentTypeName: this.documentType,
        where: options.where,
        orderBy: options.orderBy,
        limit: options.limit,
        startAfter: options.startAfter,
        startAt: options.startAt,
      });

      logger.debug(`${this.documentType} query returned ${rawDocuments.length} documents`);

      const documents = rawDocuments.map(doc => this.transformDocument(doc));

      return {
        documents,
        nextCursor: undefined,
        prevCursor: undefined
      };
    } catch (error) {
      logger.error(`Error querying ${this.documentType} documents:`, error);
      throw error;
    }
  }

  /**
   * One cursor page of `options`: the documents, and the next page's
   * `startAfter` (the last id) when the page came back full. A short page is
   * the end, so this is for queries without an `in` clause.
   */
  protected async cursorPage(options: QueryOptions & { limit: number }): Promise<{ documents: T[]; nextCursor?: string }> {
    const { documents } = await this.query(options);
    return { documents, nextCursor: documents.length === options.limit ? (documents[documents.length - 1] as { id?: string }).id : undefined };
  }

  /** One page of every document, newest first, on a `timeline [$createdAt]` index. */
  protected newestFirstPage(limit: number, startAfter?: string): Promise<{ documents: T[]; nextCursor?: string }> {
    return this.cursorPage({ where: [['$createdAt', '>', 0]], orderBy: [['$createdAt', 'desc']], limit, startAfter });
  }

  /**
   * Every document matching `options`, walked 100 at a time with `startAfter`
   * (`paginateFetchAll`). `maxResults` bounds the walk (default: none); a
   * walk it stops reports `reachedLimit`. `orderBy` must name an index.
   */
  protected async queryAll(
    options: Pick<QueryOptions, 'where' | 'orderBy'>,
    maxResults = Infinity
  ): Promise<PaginateFetchResult<T>> {
    if (!this.isConfigured()) return { documents: [], reachedLimit: false };
    const sdk = await getEvoSdk();
    return paginateFetchAll(
      sdk,
      () => ({
        dataContractId: this.contractId,
        documentTypeName: this.documentType,
        ...(options.where && { where: options.where }),
        ...(options.orderBy && { orderBy: options.orderBy }),
      }),
      (doc) => this.transformDocument(doc),
      { maxResults }
    );
  }

  /**
   * Get a single document by ID
   */
  async get(documentId: string): Promise<T | null> {
    try {
      return await this.getOrThrow(documentId);
    } catch (error) {
      logger.error(`Error getting ${this.documentType} document:`, error);
      return null;
    }
  }

  /**
   * {@link get} without the catch: null only when Platform says the document
   * does not exist, and a failed read throws.
   */
  async getOrThrow(documentId: string): Promise<T | null> {
    if (!this.isConfigured()) return null;
    const cached = this.cache.get(documentId);
    if (cached !== undefined) return cached;

    // Reads asked for in the same task (a feed's poll cards mounting together,
    // say) go out together: one `$id in` query instead of one each. The read
    // waits for one macrotask (a few ms; timers in hidden tabs run late), and
    // tests on fake timers must advance them for it to go out.
    return new Promise<T | null>((resolve, reject) => {
      let queued = this.queuedReads;
      if (!queued) {
        const batch = new Map<string, ReadWaiter<T>[]>();
        this.queuedReads = queued = batch;
        setTimeout(() => {
          this.queuedReads = null;
          this.readQueued(batch);
        }, 0);
      }
      const waiters = queued.get(documentId) ?? [];
      waiters.push({ resolve, reject });
      queued.set(documentId, waiters);
    });
  }

  /**
   * One read for every queued id. A lone id is a plain by-id fetch; several
   * are one proved `$id in` query per 100 ids, where an id missing from the
   * result is Platform proving the document absent, as a by-id fetch would.
   * Should a query fail, only the ids it covered fall back to their own
   * fetches (a few at a time, never the whole batch at once), so every caller
   * still gets its own answer or its own error, and chunks that were read are
   * not read again.
   */
  private readQueued(queued: Map<string, ReadWaiter<T>[]>): void {
    const answer = (id: string, value: T | null) => queued.get(id)?.forEach((waiter) => waiter.resolve(value));
    const settle = (id: string, read: Promise<T | null>): Promise<void> => read.then(
      (value) => answer(id, value),
      (error: unknown) => queued.get(id)?.forEach((waiter) => waiter.reject(error))
    );
    const ids = Array.from(queued.keys());
    if (ids.length === 1) {
      settle(ids[0], this.fetchOne(ids[0])).catch((error: unknown) => logger.error('getOrThrow: failed to answer a read:', error));
      return;
    }
    const batch = this.cache.fencedRead(async (fill) => {
      const sdk = await getEvoSdk();
      const found = new Map<string, T>();
      // The ids of the chunks whose query failed: they, and only they, are read one by one.
      const unread: string[] = [];
      await mapLimit(chunk(ids, MAX_IN_CLAUSE_VALUES), 2, async (part) => {
        try {
          const rawDocuments = await queryDocuments(sdk, {
            dataContractId: this.contractId,
            documentTypeName: this.documentType,
            where: [['$id', 'in', part]],
            limit: part.length,
          });
          for (const doc of rawDocuments) {
            const id = doc.$id as string | undefined;
            if (!id) continue;
            const transformed = this.transformDocument(doc);
            fill(id, transformed);
            found.set(id, transformed);
          }
        } catch (error) {
          logger.warn(`getOrThrow: batched $id-in ${this.documentType} read of ${part.length} ids failed, falling back to per-id fetches:`, error);
          unread.push(...part);
        }
      });
      return { found, unread };
    });
    batch
      .catch((error: unknown) => {
        logger.warn(`getOrThrow: batched $id-in ${this.documentType} read failed, falling back to per-id fetches:`, error);
        return { found: new Map<string, T>(), unread: ids };
      })
      .then(({ found, unread }) => {
        const unreadIds = new Set(unread);
        for (const id of ids) {
          // A read chunk's missing id is Platform proving the document absent.
          if (!unreadIds.has(id)) answer(id, found.get(id) ?? null);
        }
        // The same bound as getMany's fallback, so a failing gateway is not also asked for every id at once.
        return mapLimit(unread, 5, (id) => settle(id, this.fetchOne(id)));
      })
      .catch((error: unknown) => logger.error(`getOrThrow: failed to answer ${this.documentType} reads:`, error));
  }

  /** One document by id, cached unless invalidated while the read was out. */
  private fetchOne(documentId: string): Promise<T | null> {
    return this.cache.fencedRead(async (fill) => {
      const sdk = await getEvoSdk();
      const response = await sdk.documents.get(this.contractId, this.documentType, documentId);
      if (!response) return null;

      // Normalize zero-arg toObject() output back to the JSON-like shape Yappr expects.
      const transformed = this.transformDocument(documentToPlainObject(response));
      fill(documentId, transformed);
      return transformed;
    });
  }

  /**
   * Get several documents by ID in one `$id in [...]` query per 100 ids,
   * instead of a `get()` round trip each. Fresh cache entries are served
   * without a query; fetched documents are cached like `get()` caches them.
   * Missing ids are simply absent from the result (order not guaranteed).
   * `throwOnError` propagates failed reads instead of returning partial results.
   */
  async getMany(documentIds: string[], { throwOnError = false } = {}): Promise<T[]> {
    if (!this.isConfigured()) return [];
    const uniqueIds = Array.from(new Set(documentIds.filter(Boolean)));
    if (uniqueIds.length === 0) return [];

    const results: T[] = [];
    const uncachedIds: string[] = [];
    for (const id of uniqueIds) {
      const cached = this.cache.get(id);
      if (cached !== undefined) {
        results.push(cached);
      } else {
        uncachedIds.push(id);
      }
    }
    if (uncachedIds.length === 0) return results;

    return this.cache.fencedRead((fill) => this.fetchMany(uncachedIds, results, fill, throwOnError));
  }

  /** {@link getMany}'s reads of the ids it had no fresh cache entry for, added to `results`. */
  private async fetchMany(uncachedIds: string[], results: T[], fill: (id: string, value: T) => void, throwOnError: boolean): Promise<T[]> {
    try {
      const sdk = await getEvoSdk();

      await mapLimit(chunk(uncachedIds, MAX_IN_CLAUSE_VALUES), 2, async (batch) => {
        try {
          // Primary-key in-query: returns exactly the existing documents among
          // `batch` (results arrive in $id byte order; orderBy is optional and
          // omitted). Goes through the same transformDocument path as query().
          const rawDocuments = await queryDocuments(sdk, {
            dataContractId: this.contractId,
            documentTypeName: this.documentType,
            where: [['$id', 'in', batch]],
            limit: batch.length,
          });

          for (const doc of rawDocuments) {
            const transformed = this.transformDocument(doc);
            const id = doc.$id as string | undefined;
            if (id) {
              fill(id, transformed);
            }
            results.push(transformed);
          }
        } catch (error) {
          // Transport blip: degrade to per-id fetches for just this chunk (same
          // shape as getPostsByIds' fallback) rather than dropping up to 100
          // documents from the result on one failed query.
          logger.warn(`getMany: batched $id-in ${this.documentType} query failed, falling back to per-id fetches:`, error);
          // Straight to by-id fetches: queueing them for another `$id in` read would repeat the one that just failed.
          const fetched = await mapLimit(batch, 5, (id) => throwOnError
            ? this.fetchOne(id)
            : this.fetchOne(id).catch((fetchError: unknown) => {
                logger.error(`Error getting ${this.documentType} document:`, fetchError);
                return null;
              }));
          for (const doc of fetched) {
            if (doc !== null) results.push(doc);
          }
        }
      });

      return results;
    } catch (error) {
      if (throwOnError) throw error;
      logger.error(`Error batch getting ${this.documentType} documents:`, error);
      return results;
    }
  }

  /**
   * Create a new document through the typed `Document` path.
   * Binary fields should already be `Uint8Array` when they reach this layer.
   */
  async create(ownerId: string, data: Record<string, unknown>): Promise<T> {
    return this.createWithOptions(ownerId, data)
  }

  /**
   * `data` may be a function of the new document's id, for content that must
   * commit to the id before the document exists (see
   * `stateTransitionService.createDocument`). From protocol 14 the id is only
   * known once the create transition's nonce is, so this is the ONLY way to
   * learn it ahead of the write.
   */
  async createWithOptions(
    ownerId: string,
    data: Parameters<typeof stateTransitionService.createDocument>[3],
    options?: Parameters<typeof stateTransitionService.createDocument>[4]
  ): Promise<T> {
    try {
      const outcome = await this.createOutcome(ownerId, data, options);
      if (outcome.status === 'failed') throw new Error(outcome.error);
      const transformed = outcome.document;

      // Preserve creation confirmation status for callers that need UX handling.
      if (transformed && typeof transformed === 'object') {
        (transformed as Record<string, unknown>).__createConfirmed = outcome.status === 'confirmed';
      }

      return transformed;
    } catch (error) {
      logger.error(`Error creating ${this.documentType} document:`, error);
      throw error;
    }
  }

  /**
   * {@link createWithOptions} as a typed {@link CreateOutcome}: confirmed,
   * pending with the receipt that settles it, or failed (a verdict: it will
   * not land). It rejects only on an unexpected error, which is no verdict:
   * the create may have been sent.
   */
  async createOutcome(
    ownerId: string,
    data: Parameters<typeof stateTransitionService.createDocument>[3],
    options?: Parameters<typeof stateTransitionService.createDocument>[4]
  ): Promise<CreateOutcome<T>> {
    if (!this.isConfigured()) return { status: 'failed', error: `${this.documentType} is not available` };
    logger.debug(`Creating ${this.documentType} document`);
    const startedAt = Date.now();
    const result = await stateTransitionService.createDocument(this.contractId, this.documentType, ownerId, data, options);
    const outcome = createOutcomeOf(result, (document) => this.transformDocument(withCreationTime(document, startedAt)));
    if (outcome.status !== 'failed') this.clearCache();
    return outcome;
  }

  /** Transform a plain document object (e.g. a composite sub-result) into `T`. */
  fromDocument(doc: Record<string, unknown>): T {
    return this.transformDocument(doc);
  }

  /**
   * Extract content fields from a transformed document, stripping system metadata.
   * Used to build the full document data for replacements (updates).
   * Subclasses can override for custom extraction logic.
   */
  protected extractContentFields(doc: T): Record<string, unknown> {
    const systemFields = new Set(['id', 'ownerId', 'createdAt', 'updatedAt', 'revision']);
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
      // Every platform system field is `$`-prefixed ($id, $revision, $formatVersion, …) and
      // no contract declares a `$` property, so the prefix is enough to filter them all.
      if (!key.startsWith('$') && !systemFields.has(key) && value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  }

  /**
   * Update a document through the typed `Document` replace path.
   * Binary fields should already be `Uint8Array` when they reach this layer.
   *
   * `expectedRevision`, when given, is the revision the edit was made from:
   * the replace is refused (`StaleRevisionError`) unless the document is still
   * at it, and it is sent as that revision's successor, so a write landing
   * after this read makes Platform refuse it too.
   */
  async update(documentId: string, ownerId: string, data: Record<string, unknown>, expectedRevision?: number): Promise<T> {
    if (!this.isConfigured()) throw new Error(`${this.documentType} is not available`);
    try {
      logger.debug(`Updating ${this.documentType} document ${documentId}:`, data);

      // Clear cache to ensure we get fresh revision from network
      this.cache.delete(documentId);

      // Get current document to find revision and existing data
      const currentDoc = await this.get(documentId);
      if (!currentDoc) {
        throw new Error('Document not found');
      }
      const revision = (currentDoc as Record<string, unknown>).$revision as number || 0;
      logger.debug(`Current revision for ${this.documentType} document ${documentId}: ${revision}`);
      if (expectedRevision !== undefined && revision !== expectedRevision) throw new StaleRevisionError();

      // Merge existing document data with partial update.
      // Document replacement requires ALL fields, not just the changed ones.
      const existingData = this.extractContentFields(currentDoc);
      const mergedData = { ...existingData, ...data };
      // Strip undefined values — they represent intentionally cleared optional fields
      for (const key of Object.keys(mergedData)) {
        if (mergedData[key] === undefined) delete mergedData[key];
      }

      const result = await stateTransitionService.updateDocument(
        this.contractId,
        this.documentType,
        documentId,
        ownerId,
        mergedData,
        revision
      );

      if (!result.success || !result.document) {
        throw new Error(result.error || 'Failed to update document');
      }

      // Clear cache for this document
      this.cache.delete(documentId);

      return this.transformDocument(result.document);
    } catch (error) {
      logger.error(`Error updating ${this.documentType} document:`, error);
      throw error;
    }
  }

  /**
   * Delete a document
   */
  async delete(documentId: string, ownerId: string): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      logger.debug(`Deleting ${this.documentType} document ${documentId}`);

      const result = await stateTransitionService.deleteDocument(
        this.contractId,
        this.documentType,
        documentId,
        ownerId
      );

      if (!result.success) {
        throw new Error(result.error || 'Failed to delete document');
      }

      // Clear cache
      this.cache.delete(documentId);

      return true;
    } catch (error) {
      logger.error(`Error deleting ${this.documentType} document:`, error);
      return false;
    }
  }

  /**
   * Transform raw document to typed object
   * Override in subclasses for custom transformation
   */
  protected abstract transformDocument(doc: Record<string, unknown>, options?: Record<string, unknown>): T;

  /**
   * Clear cache
   */
  clearCache(documentId?: string): void {
    if (documentId) {
      this.cache.delete(documentId);
    } else {
      this.cache.clear();
    }
  }
}
