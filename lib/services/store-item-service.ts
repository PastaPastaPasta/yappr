/**
 * Store Item Service
 *
 * Manages product listings and their variants table (docs/archive/STOREFRONT_V7.md):
 * up to five option types, combinations named by a canonical variant id. v7
 * stores the table as typed lists (lib/storefront/variant-codec.ts); v1–v6 as
 * a JSON string (lib/storefront/legacy-variants.ts). Callers see one model.
 */

import { BaseDocumentService, StaleRevisionError } from './document-service';
import { stateTransitionService } from './state-transition-service';
import { YAPPR_STOREFRONT_CONTRACT_ID, STOREFRONT_DOCUMENT_TYPES, lanePinOrderBy, storefrontArraysAreTyped, storefrontIsV10, storefrontListingsCarryModLane, storefrontModPin, storefrontSupportsItemZones, storefrontVariantsAreTyped } from '../constants';
import { carryModerationIntoReplace, moderationFieldOf } from './moderation-carry';
import { LIST_LIMITS, ListLimitError, type ListLimits, assertListLimits, decodeIdentifierList, decodeStringList, encodeIdentifierList, encodeStringList, uniqueStrings } from '../typed-array-codecs';
import { identifierToBase58, identifierStringToDocumentBytes } from './sdk-helpers';
import { chunk, MAX_IN_CLAUSE_VALUES } from './pagination-utils';
import { ITEM_IMAGE_URL_PATTERN, ITEM_SHIPPING_ZONE_LIMIT, LEGACY_STRING_LIST_CAPS, itemImageLimit, itemSizeError, itemStockCap } from '../storefront/storefront-contract';
import { decodeVariants, encodeVariants, findCombination, isInStock, priceRange, variantLabel, variantOptionPairs, variantProblems, type VariantOptionPairs } from '../storefront/variant-codec';
import { decodeLegacyVariants, encodeLegacyVariants } from '../storefront/legacy-variants';
import type {
  StoreItem,
  StoreItemDocument,
  StoreItemStatus,
  ItemFulfillment,
  ItemVariants,
  VariantCombination
} from '../../types';

/**
 * A string list as the configured storefront cut stores it: a list on v4, a
 * JSON string before. On v4 the contract bounds each list (tags 32 × 64 chars;
 * image URLs 8 × 512, http(s):// or ipfs://) and refuses one past that after
 * signing, so it throws a {@link ListLimitError} with a user-facing message
 * first. v1–v3 keep their own string caps and are not re-checked here.
 */
const storedList = (values: readonly string[], limits: ListLimits) => {
  const typed = storefrontArraysAreTyped();
  if (typed) assertListLimits(uniqueStrings(values), limits);
  return encodeStringList(values, typed);
};
const TAG_LIMITS = LIST_LIMITS.storeTags;
/** v7 stores up to 12 images (a variant names one by index); v4–v6 up to 8. v10 takes https:// and ipfs:// only. */
const imageLimits = (): ListLimits => ({
  ...LIST_LIMITS.storeImageUrls,
  maxItems: Math.max(itemImageLimit(), LIST_LIMITS.storeImageUrls.maxItems),
  ...(storefrontIsV10() ? { pattern: ITEM_IMAGE_URL_PATTERN, patternHint: 'start with https:// or ipfs://' } : {}),
});
/** A stored list (either shape) as the app models it; undefined when empty or absent. */
const listOf = (stored: unknown): string[] | undefined => {
  const values = decodeStringList(stored);
  return values.length > 0 ? values : undefined;
};

/** A stored zone list as the app models it (base58); undefined when absent or empty. */
const zoneIdsOf = (stored: unknown): string[] | undefined => {
  const ids = decodeIdentifierList(stored);
  return ids.length > 0 ? ids : undefined;
};

/**
 * The shipping zones an item names, as v9 stores them: one 32-byte id each,
 * one of each. Undefined (absent: every zone of the store) for none, and on
 * every cut before v9, which refuses the property. More than the contract's
 * 16 throws a {@link ListLimitError}.
 */
const storedZoneIds = (ids: readonly string[] | undefined): Uint8Array[] | undefined => {
  if (!storefrontSupportsItemZones() || !ids) return undefined;
  const unique = uniqueStrings(ids);
  if (unique.length === 0) return undefined;
  if (unique.length > ITEM_SHIPPING_ZONE_LIMIT) {
    throw new ListLimitError(`A product can be limited to at most ${ITEM_SHIPPING_ZONE_LIMIT} shipping zones (this one names ${unique.length}). Choose fewer, or let it ship under all of the store's zones.`);
  }
  return encodeIdentifierList(unique);
};

/**
 * The variants table as the configured cut stores it: the typed lists on v7,
 * the JSON string before (whose combination images are URLs, so it needs the
 * listing's `imageUrls`).
 */
const storedVariants = (variants: ItemVariants, imageUrls: readonly string[] | undefined) =>
  storefrontVariantsAreTyped() ? encodeVariants(variants) : encodeLegacyVariants(variants, imageUrls);

/**
 * A stored gallery as every write stores it (trimmed, one of each: see
 * `encodeStringList`), with where each stored 1-based position landed. A
 * replace re-encodes the item as read, so reading the gallery in that shape
 * keeps the positions a v7 table names in step with what is written back.
 */
function readGallery(stored: unknown): { imageUrls?: string[]; positionOf: (stored: number) => number | undefined } {
  const raw = decodeStringList(stored);
  const imageUrls = uniqueStrings(raw);
  const positionOf = (position: number) => {
    const index = imageUrls.indexOf(raw[position - 1]?.trim() ?? '');
    return index < 0 ? undefined : index + 1;
  };
  return { imageUrls: imageUrls.length > 0 ? imageUrls : undefined, positionOf };
}

/** The table a stored item carries, read from whichever shape it was written in, its images named in the gallery as read. */
function readVariants(stored: unknown, gallery: ReturnType<typeof readGallery>): ItemVariants | undefined {
  if (typeof stored === 'string') return decodeLegacyVariants(stored, gallery.imageUrls);
  const variants = decodeVariants(stored);
  if (!variants) return undefined;
  const combinations = variants.combinations.map(({ image, ...combination }) => {
    const position = image === undefined ? undefined : gallery.positionOf(image);
    return position === undefined ? combination : { ...combination, image: position };
  });
  return { ...variants, combinations };
}

/**
 * Refuse, with a message for the seller, a listing the contract would refuse
 * after signing: a variants table it cannot store (`table`: the table being
 * written, or undefined when the write leaves the stored one as it is), an
 * item-level price or stock beside a v7 table, or a whole document past the
 * transition budget. `fields` is the document exactly as it will be sent.
 */
function assertStorable(fields: Record<string, unknown>, table: ItemVariants | undefined, imageUrls: readonly string[] | undefined): void {
  const typed = storefrontVariantsAreTyped();
  const imageCount = imageUrls?.length ?? 0;
  // The stored list keeps one of each URL, which would move every later image a
  // combination names by position.
  if (table?.combinations.some((combination) => combination.image !== undefined) && uniqueStrings(imageUrls ?? []).length !== imageCount) {
    throw new ListLimitError('The same image is in this listing twice. Remove the copy and save again.');
  }
  if (table) {
    const [problem] = variantProblems(table, { imageCount, legacy: !typed });
    if (problem) throw new ListLimitError(problem);
  }
  // v7 refuses an item-level price or stock beside the table (onePrice, oneStock).
  if (typed && fields.variants !== undefined && (fields.basePrice !== undefined || fields.stockQuantity !== undefined)) {
    throw new ListLimitError('A product with options is priced and stocked per combination. Clear its single price and stock first.');
  }
  if (typeof fields.stockQuantity === 'number' && fields.stockQuantity > itemStockCap()) {
    throw new ListLimitError(`Stock can be at most ${itemStockCap().toLocaleString()}.`);
  }
  // v1–v3 keep the image addresses and tags as JSON strings, each capped as a whole.
  if (typeof fields.imageUrls === 'string' && fields.imageUrls.length > LEGACY_STRING_LIST_CAPS.imageUrls) {
    throw new ListLimitError('The image addresses are too long to store together. Remove an image, or use shorter addresses.');
  }
  if (typeof fields.tags === 'string' && fields.tags.length > LEGACY_STRING_LIST_CAPS.tags) {
    throw new ListLimitError('The tags are too long to store together. Remove some tags.');
  }
  const sizeError = itemSizeError(fields);
  if (sizeError) throw new ListLimitError(sizeError);
}

/** The moderator lanes a seller's own view reads besides the listed one: hidden (1) and legal hold (2). */
const HIDDEN_LANES = [1, 2] as const;

class StoreItemService extends BaseDocumentService<StoreItem> {
  constructor() {
    super(STOREFRONT_DOCUMENT_TYPES.STORE_ITEM, YAPPR_STOREFRONT_CONTRACT_ID);
  }

  /**
   * `update()` rebuilds the full replace from the TRANSFORMED item, where
   * `tags`/`imageUrls` are arrays, `variants` the app's table and `storeId`
   * base58. Re-encode each the way the contract stores it, or a stock edit
   * that names none of them re-sends parsed values that no cut accepts (lists
   * on storefront v1–v3, the app's table on every cut).
   */
  protected extractContentFields(doc: StoreItem): Record<string, unknown> {
    const fields = super.extractContentFields(doc);
    if (typeof fields.storeId === 'string') fields.storeId = fields.storeId ? identifierStringToDocumentBytes(fields.storeId) : undefined;
    if (Array.isArray(fields.tags)) fields.tags = storedList(fields.tags as string[], TAG_LIMITS);
    if (Array.isArray(fields.imageUrls)) fields.imageUrls = storedList(fields.imageUrls as string[], imageLimits());
    // Zones that were read go back as read, whatever cut this build targets: the
    // contract has the property if a document carries it, so a below-v9 build
    // editing a v9 item must not drop them. A digital item never ships, so it carries none.
    fields.shippingZoneIds = doc.fulfillment === 'digital' || !doc.shippingZoneIds ? undefined : encodeIdentifierList(doc.shippingZoneIds);
    delete fields.unreadableVariants;
    delete fields.unreadableImageUrls;
    if (doc.variants) fields.variants = storedVariants(doc.variants, doc.imageUrls);
    // A table this client cannot read goes back exactly as it was stored, with
    // the gallery it may name by position.
    else if (doc.unreadableVariants !== undefined) {
      fields.variants = doc.unreadableVariants;
      fields.imageUrls = doc.unreadableImageUrls;
    }
    // A replace sends a moderator's `mod`/`modLabel` back unchanged (a dropped or changed one is refused, 41124).
    carryModerationIntoReplace(fields, doc);
    return fields;
  }

  protected transformDocument(doc: Record<string, unknown>): StoreItem {
    const data = (doc.data || doc) as StoreItemDocument;
    const gallery = readGallery(data.imageUrls);
    const imageUrls = gallery.imageUrls;
    const variants = readVariants(data.variants, gallery);

    return {
      id: (doc.$id || doc.id) as string,
      ownerId: (doc.$ownerId || doc.ownerId) as string,
      storeId: identifierToBase58(data.storeId) || '',
      createdAt: new Date((doc.$createdAt || doc.createdAt) as number),
      $revision: doc.$revision as number | undefined,
      title: data.title,
      description: data.description,
      section: data.section,
      category: data.category,
      subcategory: data.subcategory,
      tags: listOf(data.tags),
      imageUrls,
      basePrice: data.basePrice,
      currency: data.currency,
      status: data.status,
      weight: data.weight,
      stockQuantity: data.stockQuantity,
      sku: data.sku,
      variants,
      ...(data.variants !== undefined && data.variants !== null && !variants ? { unreadableVariants: data.variants, unreadableImageUrls: data.imageUrls } : {}),
      fulfillment: data.fulfillment === 'digital' ? 'digital' : undefined,
      shippingZoneIds: zoneIdsOf(data.shippingZoneIds),
      ...moderationFieldOf(doc)
    };
  }

  /**
   * Get item by ID
   */
  async getById(itemId: string): Promise<StoreItem | null> {
    return this.get(itemId);
  }

  /**
   * These items read from Platform, never from the cache: for a check that
   * authorizes a delivery, where a listing switched to shipped elsewhere a
   * minute ago must not still pass as digital.
   */
  async getManyFresh(itemIds: string[]): Promise<StoreItem[]> {
    for (const id of itemIds) this.cache.delete(id);
    return this.getMany(itemIds);
  }

  /**
   * These items read from Platform (no cache), throwing when a read fails:
   * for a check that must not pass on a transport error, as `getMany` would
   * (it drops what it could not read). An id with no document is just absent.
   */
  async getManyOrThrow(itemIds: string[]): Promise<StoreItem[]> {
    const batches = chunk([...new Set(itemIds.filter(Boolean))], MAX_IN_CLAUSE_VALUES);
    const pages = await Promise.all(batches.map((batch) => this.query({ where: [['$id', 'in', batch]], limit: batch.length })));
    return pages.flatMap((page) => page.documents);
  }

  /**
   * Whether a listing created without confirmation (`__createConfirmed ===
   * false`) is on chain yet, polled a few times. False is not proof it never
   * will be: the broadcast may still execute.
   */
  async isOnChain(itemId: string, attempts = 3): Promise<boolean> {
    if (!this.isConfigured()) return false;
    return stateTransitionService.waitForDocument(this.contractId, this.documentType, itemId, { attempts });
  }

  /**
   * Get items for a store, oldest first. By default every status, for the
   * owner's management views. `activeOnly` is for the buyer-facing listing: on
   * v10 it reads just the active items from `storeStatusAndTime`; below v10
   * there is no such index, so every status comes back and the caller filters.
   */
  async getByStore(storeId: string, options: { limit?: number; startAfter?: string; activeOnly?: boolean } = {}): Promise<{ items: StoreItem[]; nextCursor?: string }> {
    const activeOnly = options.activeOnly === true && storefrontIsV10();
    // v11 keys both indexes `[storeId, mod, ...]`: the listed lane, `mod == null`, follows the store.
    const lane = storefrontModPin();
    const laneOrder = lanePinOrderBy(lane);
    const { documents } = await this.query({
      where: activeOnly ? [['storeId', '==', storeId], ...lane, ['status', '==', 'active']] : [['storeId', '==', storeId], ...lane],
      orderBy: activeOnly ? [['storeId', 'asc'], ...laneOrder, ['status', 'asc'], ['$createdAt', 'asc']] : [['storeId', 'asc'], ...laneOrder, ['$createdAt', 'asc']],
      limit: options.limit || 20,
      startAfter: options.startAfter
    });

    return {
      items: documents,
      nextCursor: documents.length > 0 ? documents[documents.length - 1].id : undefined
    };
  }

  /**
   * Get the complete product list for store management.
   * Keep each query within Platform's 100-document page limit.
   */
  async getAllByStore(storeId: string, options: { includeHidden?: boolean } = {}): Promise<StoreItem[]> {
    const listed = await this.walkAll((startAfter) => this.getByStore(storeId, { limit: 100, startAfter }));
    // The seller's own view (v11): the listed lane above leaves out what a moderator hid, so the
    // `mod == 1` (hidden) and `mod == 2` (legal hold) lanes of `storeAndTime` are read too, by
    // plain equality (no fan-out needed), and merged by creation time with their marks.
    if (!options.includeHidden || !storefrontListingsCarryModLane()) return listed;
    const lanes = await Promise.all(HIDDEN_LANES.map((mod) =>
      this.walkAll((startAfter) => this.getByStoreLane(storeId, mod, { limit: 100, startAfter }))));
    return [...listed, ...lanes.flat()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
  }

  /** One page of a store's items in the moderator lane `mod` (1 hidden, 2 legal hold), oldest first. */
  private async getByStoreLane(storeId: string, mod: number, options: { limit: number; startAfter?: string }): Promise<{ items: StoreItem[]; nextCursor?: string }> {
    const { documents } = await this.query({
      where: [['storeId', '==', storeId], ['mod', '==', mod]],
      orderBy: [['storeId', 'asc'], ['mod', 'asc'], ['$createdAt', 'asc']],
      limit: options.limit,
      startAfter: options.startAfter,
    });
    return { items: documents, nextCursor: documents.length > 0 ? documents[documents.length - 1].id : undefined };
  }

  /** Every item of a paged read, 100 to a page, until a short page. */
  private async walkAll(readPage: (startAfter?: string) => Promise<{ items: StoreItem[]; nextCursor?: string }>): Promise<StoreItem[]> {
    const items = new Map<string, StoreItem>();
    const seenCursors = new Set<string>();
    let startAfter: string | undefined;

    while (true) {
      const page = await readPage(startAfter);
      for (const item of page.items) items.set(item.id, item);
      if (page.items.length < 100) return Array.from(items.values());

      if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
        throw new Error('Store product pagination did not advance');
      }
      seenCursors.add(page.nextCursor);
      startAfter = page.nextCursor;
    }
  }

  /**
   * Create a new item
   */
  async createItem(
    ownerId: string,
    storeId: string,
    data: {
      title: string;
      description?: string;
      section?: string;
      category?: string;
      subcategory?: string;
      tags?: string[];
      imageUrls?: string[];
      basePrice?: number;
      currency?: string;
      status?: StoreItemStatus;
      weight?: number;
      stockQuantity?: number;
      sku?: string;
      variants?: ItemVariants;
      fulfillment?: ItemFulfillment;
      /** v9: the store's zones it ships under; none (or undefined) = every zone. Ignored on a digital item and before v9. */
      shippingZoneIds?: string[];
    }
  ): Promise<StoreItem> {
    const documentData: Record<string, unknown> = {
      storeId: identifierStringToDocumentBytes(storeId),
      title: data.title,
      status: data.status || 'active'
    };

    if (data.description) documentData.description = data.description;
    if (data.section) documentData.section = data.section;
    if (data.category) documentData.category = data.category;
    if (data.subcategory) documentData.subcategory = data.subcategory;
    if (data.tags) documentData.tags = storedList(data.tags, TAG_LIMITS);
    if (data.imageUrls) documentData.imageUrls = storedList(data.imageUrls, imageLimits());
    if (data.basePrice !== undefined) documentData.basePrice = data.basePrice;
    if (data.currency) documentData.currency = data.currency;
    if (data.weight !== undefined) documentData.weight = data.weight;
    if (data.stockQuantity !== undefined) documentData.stockQuantity = data.stockQuantity;
    if (data.sku) documentData.sku = data.sku;
    if (data.variants) documentData.variants = storedVariants(data.variants, data.imageUrls);
    // Absent means shipped, so a physical product writes exactly what v5 accepts.
    // A digital item never ships, so it names no zones.
    const shippingZoneIds = data.fulfillment === 'digital' ? undefined : storedZoneIds(data.shippingZoneIds);
    if (data.fulfillment === 'digital') documentData.fulfillment = 'digital';
    if (shippingZoneIds) documentData.shippingZoneIds = shippingZoneIds;

    assertStorable(documentData, data.variants, data.imageUrls);
    return this.create(ownerId, documentData);
  }

  /**
   * Update an item
   */
  async updateItem(
    itemId: string,
    ownerId: string,
    storeId: string,
    data: Partial<{
      title: string;
      description: string;
      section: string;
      category: string;
      subcategory: string;
      tags: string[];
      imageUrls: string[];
      basePrice: number;
      currency: string;
      status: StoreItemStatus;
      weight: number;
      stockQuantity: number;
      sku: string;
      variants: ItemVariants;
      fulfillment: ItemFulfillment;
      shippingZoneIds: string[];
    }>,
    /**
     * The revision the edit started from. Required to write `variants`: a
     * table edited from an older revision could hand an option id another
     * editor already gave out (and carts and kits name) to a different option,
     * so it is refused rather than written over the newer one.
     */
    baseRevision?: number
  ): Promise<StoreItem> {
    if ('variants' in data && baseRevision === undefined) throw new Error('updateItem: writing variants needs the revision they were edited from');
    // The table is re-encoded whenever the images change too: on v1–v6 a
    // combination's image is stored as its URL, not an index.
    const writesTable = 'variants' in data || 'imageUrls' in data;
    // Fetch existing item to preserve required fields (fresh when the edit must match it,
    // or when it rewrites the table, which it then writes only over that same revision)
    if (baseRevision !== undefined || writesTable) this.cache.delete(itemId);
    const existing = await this.get(itemId);
    if (!existing) {
      throw new Error('Item not found');
    }
    if (baseRevision !== undefined && existing.$revision !== undefined && existing.$revision !== baseRevision) throw new StaleRevisionError();
    // Its options cannot be read, so nothing that touches them (or the images they may name) is written.
    if (existing.unreadableVariants !== undefined && ('variants' in data || 'imageUrls' in data)) throw new ListLimitError("This product's options could not be read, so they can't be changed here. List it again as a new product.");

    const documentData: Record<string, unknown> = {
      storeId: identifierStringToDocumentBytes(storeId),
      title: data.title ?? existing.title,
      status: data.status ?? existing.status
    };

    // A key given as undefined clears that optional field (e.g. unticking variants
    // or stock tracking); an omitted key preserves the stored value.
    if ('description' in data) documentData.description = data.description;
    if ('section' in data) documentData.section = data.section;
    if ('category' in data) documentData.category = data.category;
    if ('subcategory' in data) documentData.subcategory = data.subcategory;
    // An empty list clears the field too (the encoder answers undefined for none).
    if ('tags' in data) documentData.tags = data.tags && storedList(data.tags, TAG_LIMITS);
    if ('imageUrls' in data) documentData.imageUrls = data.imageUrls && storedList(data.imageUrls, imageLimits());
    if ('basePrice' in data) documentData.basePrice = data.basePrice;
    if ('currency' in data) documentData.currency = data.currency;
    if ('weight' in data) documentData.weight = data.weight;
    if ('stockQuantity' in data) documentData.stockQuantity = data.stockQuantity;
    if ('sku' in data) documentData.sku = data.sku;
    const imageUrls = 'imageUrls' in data ? data.imageUrls : existing.imageUrls;
    const variants = 'variants' in data ? data.variants : existing.variants;
    if (writesTable) documentData.variants = variants && storedVariants(variants, imageUrls);
    if ('fulfillment' in data) documentData.fulfillment = data.fulfillment === 'digital' ? 'digital' : undefined;
    // An empty list (or undefined) clears the field: the item ships under every zone again.
    // Below v9 the key is ignored, so it never clears zones a v9 build stored.
    if ('shippingZoneIds' in data && storefrontSupportsItemZones()) documentData.shippingZoneIds = storedZoneIds(data.shippingZoneIds);
    // A digital item never ships, so switching to digital drops its zones.
    if (('fulfillment' in data ? data.fulfillment : existing.fulfillment) === 'digital') documentData.shippingZoneIds = undefined;

    // What update() will send: the stored fields, with these changes over them.
    // The table is judged only when this edit writes it (or moves its images):
    // a status or stock edit must never be blocked by a stored v1-v6 table.
    const merged: Record<string, unknown> = { ...this.extractContentFields(existing), ...documentData };
    for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
    assertStorable(merged, writesTable ? variants : undefined, imageUrls);
    // A table rewritten from `existing` (an image-only edit) is bound to the
    // revision it was read at, as an explicit edit is to its base revision.
    return this.update(itemId, ownerId, documentData, baseRevision ?? (writesTable ? existing.$revision : undefined));
  }

  /**
   * "Delete" a product. `storeItem` is `canBeDeleted: false` (its reviews
   * reference it), so the listing is archived with the `deleted` status, which
   * every buyer-facing read already filters out.
   */
  async archiveItem(itemId: string, ownerId: string, storeId: string): Promise<StoreItem> {
    return this.updateItem(itemId, ownerId, storeId, { status: 'deleted' });
  }

  // =========================================================================
  // Variant Helper Methods (a combination is named by its canonical variant id)
  // =========================================================================

  /** The combination `variantId` names, if the item still offers it. */
  getCombination(item: StoreItem, variantId: string | undefined): VariantCombination | undefined {
    return findCombination(item.variants, variantId);
  }

  /** The variant's name for a cart line or order ("Red / Large"); the order's size check bounds it. */
  getVariantLabel(item: StoreItem, variantId: string | undefined): string | undefined {
    const combination = this.getCombination(item, variantId);
    return combination && item.variants ? variantLabel(item.variants, combination) : undefined;
  }

  /** What checkout charges: the variant's price, else the base price, else 0. */
  getPrice(item: StoreItem, variantId?: string): number {
    return this.getCombination(item, variantId)?.price ?? item.basePrice ?? 0;
  }

  /**
   * The combination a cart line names. On v7 its id is enough. v1–v6 number
   * options by position on every read, so once the seller reorders or removes
   * an option or option type an old id can name a different combination:
   * there the line's [option type, option] names (kept exactly when it was
   * added) must agree too, or the line names nothing.
   */
  getLineCombination(item: StoreItem, line: { variantId?: string; variantOptions?: VariantOptionPairs }): VariantCombination | undefined {
    const combination = this.getCombination(item, line.variantId);
    if (!combination || !item.variants || storefrontVariantsAreTyped()) return combination;
    return JSON.stringify(line.variantOptions ?? null) === JSON.stringify(variantOptionPairs(item.variants, combination)) ? combination : undefined;
  }

  /** The SKU of the variant a line names, else the item's own. */
  getSku(item: StoreItem, line: { variantId?: string; variantOptions?: VariantOptionPairs }): string | undefined {
    return this.getLineCombination(item, line)?.sku ?? item.sku;
  }

  /** The variant's weight in grams, else the item's (for shipping). */
  getWeight(item: StoreItem, variantId?: string): number | undefined {
    return this.getCombination(item, variantId)?.weight ?? item.weight;
  }

  /**
   * Whether the item (or the named variant) tracks inventory. A v7 variant
   * item tracks every combination or none.
   */
  hasInventoryTracking(item: StoreItem, variantId?: string): boolean {
    if (item.variants) {
      if (variantId) return this.getCombination(item, variantId)?.stock !== undefined;
      return item.variants.combinations.some((combination) => combination.stock !== undefined);
    }
    return item.stockQuantity !== undefined && item.stockQuantity !== null;
  }

  /**
   * Units available: the variant's stock on a variant item (0 for a variant
   * it no longer offers), else stockQuantity. Infinity when untracked.
   */
  getStock(item: StoreItem, variantId?: string): number {
    // A table that cannot be read offers nothing that can be bought.
    if (item.unreadableVariants !== undefined) return 0;
    if (item.variants) {
      const combination = this.getCombination(item, variantId);
      if (!combination) return 0;
      return combination.stock ?? Infinity;
    }
    return item.stockQuantity ?? Infinity;
  }

  /** Whether nothing can be bought: every combination at 0, or a tracked stockQuantity of 0. */
  isOutOfStock(item: StoreItem): boolean {
    if (item.unreadableVariants !== undefined) return true;
    if (item.variants) return !item.variants.combinations.some(isInStock);
    if (item.stockQuantity === undefined || item.stockQuantity === null) return false;
    return item.stockQuantity <= 0;
  }

  /** The lowest and highest prices: over the combinations, or the base price twice. */
  getPriceRange(item: StoreItem): { min: number; max: number } {
    if (item.variants) return priceRange(item.variants);
    const price = item.basePrice || 0;
    return { min: price, max: price };
  }
}

export const storeItemService = new StoreItemService();
