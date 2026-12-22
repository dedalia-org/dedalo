/**
 * THE MEDIA ADDRESS OF AN IMAGE_ID STEM (RCD-37,
 * WC-2026-11-12-image-id-media-file-stem, addendum 2026-11-28).
 *
 * C20 (c) refuses a stem another record of the SAME SECTION holds. But the file
 * a stem names is `folder + initial_media_path + /<quality> + bucket +
 * /<stem>.<ext>` (path.ts buildMediaLocation) — no section in it. So a real
 * section and its virtual (one component_image, one sibling, one folder), or two
 * unrelated sections whose images share a folder, could each hold `inv001` in
 * bucket 0, and an upload to one moved the other's master to `deleted/` and
 * replaced it. This module answers the address half: which OTHER record's image
 * names a file in a directory the owner's stem would name.
 *
 * THE ADDRESS is the quality-free directory `folder + initial_media_path +
 * bucket` (every quality and extension of one stem shares it, so one
 * comparison covers the whole ladder); the bucket is the record's (the named
 * `additional_path` folder, else the numeric one) — exactly buildMediaLocation's
 * rule, so two records collide here iff their files do.
 *
 * THE PEERS are every (section, sibling, image) of the installation whose image
 * declares `image_id`: the homes of the `image_id` nodes and every section whose
 * real section is one of them, each through the stem rules' own census
 * (imageIdSiblingsOf). Built once per ontology generation (createOntologyCache).
 * The owner's own (section, sibling) is the section rule's (bucket-agnostic, as
 * ruled) and is skipped here; the owner's OWN record under ANOTHER sibling is a
 * holder like any other (two images of one record would share one file).
 *
 * THE LOCK: one claim lock per address the stem would name, in sorted order, so
 * two claimants of one address in two sections serialise like two claimants in
 * one section do.
 *
 * THE OWNER'S BUCKET is the one the write leaves (RCD-37 review): a write that
 * also changes the record's `additional_path` sibling passes it as
 * `pendingBuckets`, so the owner's address is the one its files will have after
 * the UPDATE, never the stored row's.
 *
 * EVERY HOLDER is read (keyset pages), never a capped first page: a PHP-era
 * placeholder stem shared by thousands of records of one peer may hold the
 * owner's bucket on any page.
 */

import { mediaTypeOf } from '../concepts/media.ts';
import { readMatrixRecordBatch, readOtherSectionIdsHoldingValue } from '../db/matrix.ts';
import { acquireValueClaimLock } from '../db/postgres.ts';
import { isDedaloError } from '../errors/dedalo_error.ts';
import { createOntologyCache } from '../ontology/cache_factory.ts';
import { currentOntologyGeneration, memoizeAtGeneration } from '../ontology/cache_invalidation.ts';
import {
	findRecordTable,
	getAncestorSectionTipo,
	getModelByTipo,
	getNodesWithProperty,
	getSectionRealTipo,
	listSectionNodes,
} from '../ontology/resolver.ts';
import {
	declaredAdditionalPathOf,
	type ImageIdSibling,
	imageIdSiblingsOf,
} from './image_id_siblings.ts';
import {
	flatItemsValue,
	normalizeAdditionalPath,
	resolveAdditionalPathOverride,
	resolveMediaPathOptions,
} from './ontology_path.ts';
import { additionalPath, foldStem } from './path.ts';

/** The record whose stem is judged (stem_rules.ts StemRuleOwner's shape). */
export interface StemAddressOwner {
	table: string;
	sectionTipo: string;
	sectionId: number;
	/**
	 * The `additional_path` sibling values THIS write stores (bucket tipo → items,
	 * as stored): the owner's address is the post-write one. Absent: the stored row's.
	 */
	pendingBuckets?: ReadonlyMap<string, unknown>;
}

/** Another record whose image names a file at one of the owner's addresses. */
export interface StemAddressHolder {
	sectionTipo: string;
	sectionId: number;
	/** The shared quality-free directory (log coordinates). */
	directory: string;
}

/** One image of one section that names its files by a sibling. */
interface AddressPeer {
	table: string;
	sectionTipo: string;
	sibling: ImageIdSibling;
	imageTipo: string;
}

/**
 * One keyset page of holders of one stem in one peer section. EVERY page is read
 * (peerHolderIds): the section rule keeps an engine-written section at one holder
 * per stem, but a PHP-era residue can share one stem across any number.
 */
export const HOLDER_PAGE_SIZE = 1000;

/** The claim-lock namespace of an address (never a tipo: a tipo carries digits). */
const ADDRESS_LOCK_SCOPE = 'media';

const PEER_REGISTRY = createOntologyCache<'peers', AddressPeer[]>();

async function pendingBucketTipo(
	imageTipo: string,
	pendingBuckets: ReadonlyMap<string, unknown> | undefined,
): Promise<string | null> {
	if (pendingBuckets === undefined || pendingBuckets.size === 0) return null;
	return declaredAdditionalPathOf(imageTipo);
}

function rawBucketFromRecord(record: Record<string, unknown>, ownTipo: string): unknown {
	return (
		(record.string as Record<string, unknown> | undefined)?.[ownTipo] ??
		(record.relation as Record<string, unknown> | undefined)?.[ownTipo] ??
		(record.misc as Record<string, unknown> | undefined)?.[ownTipo]
	);
}

async function readPreloadedBucket(
	imageTipo: string,
	sectionTipo: string,
	sectionId: number,
	preloadedRecord: Record<string, unknown> | null,
): Promise<string | null> {
	if (preloadedRecord === null) return null;
	const ownTipo = await declaredAdditionalPathOf(imageTipo);
	if (ownTipo === null) return null;
	const raw = rawBucketFromRecord(preloadedRecord, ownTipo);
	return raw === undefined
		? resolveAdditionalPathOverride(imageTipo, sectionTipo, sectionId)
		: normalizeAdditionalPath(flatItemsValue(raw));
}

/**
 * The named bucket of `imageTipo` on the record: the value the write stores when
 * `pendingBuckets` carries the image's `additional_path` sibling (the
 * resolver's own flat + normalise rule), else the stored one.
 */
async function namedBucketOf(
	imageTipo: string,
	sectionTipo: string,
	sectionId: number,
	pendingBuckets: ReadonlyMap<string, unknown> | undefined,
	preloadedRecord?: Record<string, unknown> | null,
): Promise<string | null> {
	const bucketTipo = await pendingBucketTipo(imageTipo, pendingBuckets);
	if (bucketTipo !== null && pendingBuckets?.has(bucketTipo) === true) {
		// The resolver's own rule on the written value (the owner is a live record: id > 0).
		return normalizeAdditionalPath(flatItemsValue(pendingBuckets.get(bucketTipo)));
	}
	if (preloadedRecord !== undefined) {
		return readPreloadedBucket(imageTipo, sectionTipo, sectionId, preloadedRecord);
	}
	return resolveAdditionalPathOverride(imageTipo, sectionTipo, sectionId);
}

/** The quality-free directory of `imageTipo`'s files of record `sectionTipo/sectionId`. */
async function addressOf(
	imageTipo: string,
	sectionTipo: string,
	sectionId: number,
	pendingBuckets?: ReadonlyMap<string, unknown>,
	preloadedRecord?: Record<string, unknown> | null,
): Promise<string> {
	const folder = mediaTypeOf('component_image')?.folder ?? '/image';
	const options = await resolveMediaPathOptions(imageTipo, sectionTipo);
	const named = await namedBucketOf(
		imageTipo,
		sectionTipo,
		sectionId,
		pendingBuckets,
		preloadedRecord,
	);
	const bucket =
		named !== null && named !== '' ? named : additionalPath(sectionId, options.maxItemsFolder);
	return `${folder}${options.initialMediaPath}${bucket}`;
}

/**
 * A holder's address, or null when its record names none: a stored
 * `additional_path` the path law refuses addresses no file (every media door
 * refuses it), so it cannot collide — and must not block another record's claim.
 * The path law's refusals are all typed `media.*` (ontology_path.ts
 * normalizeAdditionalPath, every arm — RCD-37 review); anything else is a real
 * failure and propagates.
 */
async function holderAddressOf(
	imageTipo: string,
	sectionTipo: string,
	sectionId: number,
	preloadedRecord?: Record<string, unknown> | null,
): Promise<string | null> {
	try {
		return await addressOf(imageTipo, sectionTipo, sectionId, undefined, preloadedRecord);
	} catch (error) {
		if (isDedaloError(error) && error.code.startsWith('media.')) return null;
		throw error;
	}
}

/** The owner's addresses for `stem`'s sibling: one per image the sibling names, sorted, distinct. */
async function ownerAddresses(owner: StemAddressOwner, sibling: ImageIdSibling): Promise<string[]> {
	const addresses = new Set<string>();
	for (const imageTipo of sibling.imageTipos) {
		addresses.add(
			await addressOf(imageTipo, owner.sectionTipo, owner.sectionId, owner.pendingBuckets),
		);
	}
	return [...addresses].sort();
}

/** The home section of every component_image declaring `image_id`. */
async function imageIdHomes(): Promise<Set<string>> {
	const homes = new Set<string>();
	for (const node of await getNodesWithProperty('image_id')) {
		if ((await getModelByTipo(node.tipo)) !== 'component_image') continue;
		const home = await getAncestorSectionTipo(node.tipo);
		if (home !== null) homes.add(home);
	}
	return homes;
}

/** The sections an `image_id` image is declared in: its home sections and every virtual of one. */
async function imageIdSections(): Promise<string[]> {
	const homes = await imageIdHomes();
	if (homes.size === 0) return [];
	const sections: string[] = [];
	for (const { tipo } of await listSectionNodes()) {
		if (homes.has(tipo) || homes.has(await getSectionRealTipo(tipo))) sections.push(tipo);
	}
	return sections;
}

/** Every (section, sibling, image) of the installation, through the stem rules' own census. */
async function addressPeers(): Promise<AddressPeer[]> {
	const cached = PEER_REGISTRY.get('peers');
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();
	const peers: AddressPeer[] = [];
	for (const sectionTipo of await imageIdSections()) {
		const table = await findRecordTable(sectionTipo);
		if (table === null) continue;
		for (const sibling of (await imageIdSiblingsOf(sectionTipo)).values()) {
			for (const imageTipo of sibling.imageTipos) {
				peers.push({ table, sectionTipo, sibling, imageTipo });
			}
		}
	}
	await memoizeAtGeneration(PEER_REGISTRY, 'peers', peers, generation, null);
	return peers;
}

/** The section rule's own ground: the owner's section on the owner's sibling. */
function isSectionRulePeer(
	peer: AddressPeer,
	owner: StemAddressOwner,
	sibling: ImageIdSibling,
): boolean {
	return peer.sectionTipo === owner.sectionTipo && peer.sibling.tipo === sibling.tipo;
}

/**
 * EVERY record of a peer's section holding `stem` on the peer's sibling,
 * ascending — keyset pages until a short one (one census per section+sibling).
 */
async function peerHolderIds(
	peer: AddressPeer,
	stem: string,
	probed: Map<string, number[]>,
): Promise<number[]> {
	const key = `${peer.table}\u0000${peer.sectionTipo}\u0000${peer.sibling.tipo}`;
	const known = probed.get(key);
	if (known !== undefined) return known;
	const ids: number[] = [];
	let after: number | null = null;
	for (;;) {
		const page = await readOtherSectionIdsHoldingValue(
			peer.table,
			peer.sectionTipo,
			peer.sibling.column,
			peer.sibling.tipo,
			stem,
			null,
			HOLDER_PAGE_SIZE,
			after,
			true, // RCZ-039: under the media volume's equality (foldStem)
		);
		ids.push(...page);
		if (page.length < HOLDER_PAGE_SIZE) break;
		after = page[page.length - 1] as number;
	}
	probed.set(key, ids);
	return ids;
}

function peerMemoKey(peer: AddressPeer, sectionId: number): string {
	return `${peer.table}\u0000${peer.sectionTipo}\u0000${peer.imageTipo}\u0000${sectionId}`;
}

async function readMissingPeerRecords(
	peer: AddressPeer,
	ids: readonly number[],
	addressMemo: Map<string, string | null>,
): Promise<Awaited<ReturnType<typeof readMatrixRecordBatch>>> {
	const missingIds = ids.filter((id) => !addressMemo.has(peerMemoKey(peer, id)));
	if (missingIds.length === 0) return new Map();
	return readMatrixRecordBatch(peer.table, peer.sectionTipo, missingIds);
}

async function resolvePeerDirectory(
	peer: AddressPeer,
	sectionId: number,
	batched: Awaited<ReturnType<typeof readMatrixRecordBatch>>,
	addressMemo: Map<string, string | null>,
): Promise<string | null> {
	const memoKey = peerMemoKey(peer, sectionId);
	if (addressMemo.has(memoKey)) return addressMemo.get(memoKey) ?? null;
	const directory = await holderAddressOf(
		peer.imageTipo,
		peer.sectionTipo,
		sectionId,
		(batched.get(sectionId) as Record<string, unknown> | undefined) ?? null,
	);
	addressMemo.set(memoKey, directory);
	return directory;
}

/** The first holder of `stem` in one peer whose image names a file at one of `addresses`. */
async function peerHolderAt(
	peer: AddressPeer,
	stem: string,
	addresses: readonly string[],
	probed: Map<string, number[]>,
	addressMemo: Map<string, string | null>,
): Promise<StemAddressHolder | null> {
	const ids = await peerHolderIds(peer, stem, probed);
	if (ids.length === 0) return null;
	// SEC7-140: batch-read peer records in one query instead of N+1 sequential readMatrixRecord calls.
	const batched = await readMissingPeerRecords(peer, ids, addressMemo);
	for (const sectionId of ids) {
		const directory = await resolvePeerDirectory(peer, sectionId, batched, addressMemo);
		if (directory !== null && addresses.includes(directory)) {
			return { sectionTipo: peer.sectionTipo, sectionId, directory };
		}
	}
	return null;
}

/**
 * The first record — of any section other than the section rule's own ground —
 * whose image names a file at an address the owner's `stem` would name, or null.
 * Read under the address locks (acquireStemAddressLocks) inside the claim's
 * transaction.
 */
export async function findStemAddressHolder(
	owner: StemAddressOwner,
	sibling: ImageIdSibling,
	stem: string,
): Promise<StemAddressHolder | null> {
	const addresses = await ownerAddresses(owner, sibling);
	const probed = new Map<string, number[]>();
	const addressMemo = new Map<string, string | null>();
	for (const peer of await addressPeers()) {
		if (isSectionRulePeer(peer, owner, sibling)) continue;
		const holder = await peerHolderAt(peer, stem, addresses, probed, addressMemo);
		if (holder !== null) return holder;
	}
	return null;
}

/**
 * The claim lock of every address the owner's `stem` would name, in sorted order
 * (one order for every claimant). Inside the claim's transaction.
 */
export async function acquireStemAddressLocks(
	owner: StemAddressOwner,
	sibling: ImageIdSibling,
	stem: string,
): Promise<void> {
	for (const address of await ownerAddresses(owner, sibling)) {
		await acquireValueClaimLock(ADDRESS_LOCK_SCOPE, address, foldStem(stem));
	}
}
