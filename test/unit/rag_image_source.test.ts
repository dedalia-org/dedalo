/**
 * The RAG image source — the two decisions that must never regress silently:
 * which derivative tier may be read, and what makes a stored image vector stale.
 *
 * `extractImageForEmbedding`'s happy path needs a real media tree, so the end-to-end
 * ingest test covers it; what lives here is the pure logic that guards the archival
 * masters and the cache key, and the two answers it gives when it returns no picture.
 *
 * RCZ-175 mutants (red here): assertTierIsThere removed, or asking the root alone → the
 * unmounted-volume leg; the rethrow removed from buildImageContextSummary → the
 * unread-role leg; a code or the `cause` rule dropped from isSettledRefusal → the table.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). The tipos
// here are OPAQUE IDENTIFIERS — this gate builds and inspects a descriptor, it never
// reads a record — so the migration is a rename.

import { describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	buildImageContextSummary,
	embeddingMediaIdentity,
	extractImageForEmbedding,
	IMAGE_HASH_VERSION,
	imageSourceHash,
	qualityIsEmbeddable,
	resolveExistingSource,
} from '../../src/ai/rag/image_source.ts';
import { classifyEndpoint, staysOnPremises } from '../../src/core/security/endpoint_class.ts';

/** The image egress gate's question, asked of the one judge (plan Q5.4). */
const endpointIsLocal = (endpoint: string): boolean => staysOnPremises(classifyEndpoint(endpoint));

import { isSettledRefusal } from '../../src/ai/rag/read_failure.ts';
import { config } from '../../src/config/config.ts';
import { mediaTypeOf } from '../../src/core/concepts/media.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { resolveMediaPathOptions } from '../../src/core/media/ontology_path.ts';
import {
	buildMediaLocation,
	mediaThumbLocation,
	mediaThumbUrl,
	requireMediaRoot,
} from '../../src/core/media/path.ts';
import { filterPublicQualities, masterQualities } from '../../src/core/media/protection.ts';
import { mediaTypeFolders } from '../../src/core/media/type_folders.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

describe('qualityIsEmbeddable', () => {
	const spec = mediaTypeOf('component_image') as NonNullable<ReturnType<typeof mediaTypeOf>>;

	test('refuses the archival master tiers', () => {
		// Shipping these to an embedder means reading a multi-hundred-MB TIFF
		// that must never leave the archive.
		expect(qualityIsEmbeddable(spec, 'original')).toBe(false);
		expect(qualityIsEmbeddable(spec, 'modified')).toBe(false);
		expect(qualityIsEmbeddable(spec, config.media.image.originalQuality)).toBe(false);
		expect(qualityIsEmbeddable(spec, config.media.imageQualityRetouched)).toBe(false);
	});

	test('accepts the derivative tier images are actually served from', () => {
		expect(qualityIsEmbeddable(spec, spec.defaultQuality)).toBe(true);
		expect(qualityIsEmbeddable(spec, config.media.thumb.quality)).toBe(true);
	});

	test('refuses traversal, malformed and off-ladder tier names', () => {
		expect(qualityIsEmbeddable(spec, '../original')).toBe(false);
		expect(qualityIsEmbeddable(spec, '')).toBe(false);
		expect(qualityIsEmbeddable(spec, '1.5MB/../original')).toBe(false);
		expect(qualityIsEmbeddable(spec, 'not_a_tier')).toBe(false);
	});

	test('the master set is shared with the web-serving filter', () => {
		// The point of isMasterQuality(): one definition, so an install that
		// renames its original tier cannot protect one path and not the other.
		for (const master of masterQualities()) {
			expect(qualityIsEmbeddable(spec, master)).toBe(false);
			expect(filterPublicQualities([`image/${master}`])).toEqual([]);
		}
	});
});

describe('embeddingMediaIdentity (which media components are indexable at all)', () => {
	const input = { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 42 };

	test('a plain media component reads its file with no lang suffix', () => {
		expect(embeddingMediaIdentity({ ...input, translatable: false })).toEqual({
			componentTipo: 'test99',
			sectionTipo: 'test3',
			sectionId: 42,
			lang: null,
		});
	});

	test('a TRANSLATABLE media component is refused LOUDLY, naming the component', () => {
		// The bug this pins: lang was hardcoded null, so the identifier lost the
		// `_lg-xxx` suffix a translatable component's files actually carry
		// (path.ts buildMediaIdentifier). No file matched, extraction reported
		// "nothing to embed", and the indexer PRUNED the stored vector — a whole
		// class of media silently unindexed, with not one line of log.
		const errors: string[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			errors.push(args.map(String).join(' '));
		};
		try {
			expect(embeddingMediaIdentity({ ...input, translatable: true })).toBeNull();
		} finally {
			console.error = original;
		}
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain('test99');
		expect(errors[0]).toContain('TRANSLATABLE');
	});
});

/** A role held as text on the record itself. */
const literalContributor = (componentTipo: string) => ({
	componentTipo,
	sectionTipos: ['test2'],
	gated: [],
	targetRecords: [],
});

describe('imageSourceHash', () => {
	const bytes = 'a'.repeat(64);
	const ctx = (text: string, tipos: string[] = []) => ({
		text,
		contributors: tipos.map(literalContributor),
		dependsOn: [],
	});
	const NO_THUMB = { thumbPath: null, view: null };
	const WITH_THUMB = { thumbPath: '/image/thumb/0/x.jpg', view: null };

	test('is stable for the same bytes and summary', () => {
		expect(imageSourceHash(bytes, ctx('period: Roman'), NO_THUMB)).toBe(
			imageSourceHash(bytes, ctx('period: Roman'), NO_THUMB),
		);
		expect(imageSourceHash(bytes, ctx(''), NO_THUMB)).toHaveLength(64);
	});

	test('changes when the pixels change', () => {
		expect(imageSourceHash(bytes, ctx('x'), NO_THUMB)).not.toBe(
			imageSourceHash('b'.repeat(64), ctx('x'), NO_THUMB),
		);
	});

	test('changes when the context summary changes', () => {
		// The summary rides the row as source_text, so it is part of what the
		// vector asserts — an edited typology must re-embed.
		expect(imageSourceHash(bytes, ctx('period: Roman'), NO_THUMB)).not.toBe(
			imageSourceHash(bytes, ctx('period: Iberian'), NO_THUMB),
		);
	});

	test('is versioned, so the tag can force a corpus-wide re-embed', () => {
		const context = ctx('s', ['test40', 'test41']);
		const tagged = new Bun.CryptoHasher('sha256')
			.update(
				`${IMAGE_HASH_VERSION}|${JSON.stringify([bytes, context, WITH_THUMB.thumbPath, null])}`,
			)
			.digest('hex');
		expect(imageSourceHash(bytes, context, WITH_THUMB)).toBe(tagged);
	});

	test('changes when the stored thumb identity changes (T2-D03-c)', () => {
		// The row stores chunk_meta.thumb_path, so a thumb generated (or removed)
		// after indexing must refresh the row — and a v1 row (frozen thumb_url)
		// is rewritten by the version bump.
		expect(imageSourceHash(bytes, ctx('s'), NO_THUMB)).not.toBe(
			imageSourceHash(bytes, ctx('s'), WITH_THUMB),
		);
		expect(IMAGE_HASH_VERSION).not.toBe('img_v1');
	});

	test('changes when a role is remapped to another component (RCD-08)', () => {
		// Same text, other contributor: the row is gated on its contributors, so
		// a stale list would authorize the context on the wrong component — and
		// a v2 row (no contributors) is rewritten by the img_v3 bump.
		expect(imageSourceHash(bytes, ctx('period: Roman', ['test40']), NO_THUMB)).not.toBe(
			imageSourceHash(bytes, ctx('period: Roman', ['test41']), NO_THUMB),
		);
		expect(IMAGE_HASH_VERSION).not.toBe('img_v2');
	});

	test('changes when the declared view changes (RDA-532)', () => {
		// chunk_meta.view is what the per-view similarity filter compares: a corrected
		// declaration must rewrite the row although the pixels are the same.
		const as = (view: string | null) => imageSourceHash(bytes, ctx('s'), { thumbPath: null, view });
		expect(as('obverse')).not.toBe(as('reverse'));
		expect(as('obverse')).not.toBe(as(null));
	});
});

describe('the endpoint judge (the image egress gate)', () => {
	test('treats loopback and private networks as on-premises', () => {
		for (const endpoint of [
			'http://127.0.0.1:11434/api',
			'http://localhost:8000',
			'http://[::1]:9000',
			'http://10.0.0.5/embed',
			'http://192.168.1.20:8080',
			'http://172.16.4.4/v1',
		]) {
			expect(endpointIsLocal(endpoint)).toBe(true);
		}
		// No endpoint means nothing is transmitted at all.
		expect(endpointIsLocal('')).toBe(true);
	});

	test('treats a hosted vendor as external even when the provider label says local', () => {
		// The label is optional and defaults to 'local', so an operator who sets
		// only the endpoint would otherwise ship every photograph off-site under
		// a local_only policy.
		expect(endpointIsLocal('https://api.some-vendor.com/v1')).toBe(false);
		expect(endpointIsLocal('https://11434.example.net/api')).toBe(false);
	});

	test('fails closed on an unparseable endpoint', () => {
		expect(endpointIsLocal('not a url')).toBe(false);
		expect(endpointIsLocal('127.0.0.1:11434')).toBe(false); // no scheme ⇒ not parseable
	});

	test('is not fooled by a hostname that merely contains a private range', () => {
		expect(endpointIsLocal('https://10.0.0.5.evil.com/api')).toBe(false);
		expect(endpointIsLocal('https://localhost.attacker.net/api')).toBe(false);
	});
});

describe('mediaThumbUrl', () => {
	const identity = {
		componentTipo: 'test88',
		sectionTipo: 'test3',
		sectionId: 1,
		lang: null,
	};
	const options = { initialMediaPath: '', maxItemsFolder: null };

	test('builds from the configured web base and thumb tier, never a literal', () => {
		const spec = mediaTypeOf('component_image');
		const url = mediaThumbUrl(spec as NonNullable<typeof spec>, identity, options);
		expect(url).not.toBeNull();
		expect(url?.startsWith(config.media.webBase)).toBe(true);
		expect(url).toContain(`/${config.media.thumb.quality}/`);
		expect(url?.endsWith(`.${config.media.thumb.extension}`)).toBe(true);
		expect(url).toContain('test88_test3_1');
	});

	test('url and location agree on one resolved path', () => {
		const spec = mediaTypeOf('component_image') as NonNullable<ReturnType<typeof mediaTypeOf>>;
		const location = mediaThumbLocation(spec, identity, options);
		expect(location).not.toBeNull();
		expect(mediaThumbUrl(spec, identity, options)).toBe(
			`${config.media.webBase}${location?.relativePath}`,
		);
	});
});

describe('extractImageForEmbedding: no picture is null; a picture that could not be read throws (RCZ-175)', () => {
	const PICTURE = { componentTipo: 'test99', sectionTipo: 'test3', sectionId: 946799, maxPx: 512 };

	test('no derivative on disk: null — the caller may prune', async () => {
		// the tier stands, as provisioned: a fresh suite root may not hold it yet
		const { defaultQuality, folder } = mediaTypeOf('component_image') as NonNullable<
			ReturnType<typeof mediaTypeOf>
		>;
		mkdirSync(join(requireMediaRoot(), folder, defaultQuality), { recursive: true });
		expect(await extractImageForEmbedding(PICTURE)).toBeNull();
	});

	test('a derivative the disk cannot answer for throws — nobody prunes on it', async () => {
		// A symlink onto itself: every stat of it fails (ELOOP), the way an I/O error does.
		const spec = mediaTypeOf('component_image') as NonNullable<ReturnType<typeof mediaTypeOf>>;
		const { absolutePath } = buildMediaLocation(
			spec,
			{ ...PICTURE, lang: null },
			spec.defaultQuality,
			spec.managedExtensions[0] as string,
			await resolveMediaPathOptions(PICTURE.componentTipo, PICTURE.sectionTipo, PICTURE.sectionId),
		);
		mkdirSync(dirname(absolutePath), { recursive: true });
		symlinkSync(absolutePath, absolutePath);
		try {
			await expect(extractImageForEmbedding(PICTURE)).rejects.toThrow('ELOOP');
		} finally {
			rmSync(absolutePath, { force: true });
		}
	});

	test('a tree without the picture’s own tier (an unmounted volume) throws; a tier without the file is null', async () => {
		const spec = mediaTypeOf('component_image') as NonNullable<ReturnType<typeof mediaTypeOf>>;
		const mediaRoot = scratchMediaRoot('rcz175_bare');
		const find = () =>
			resolveExistingSource(spec, { ...PICTURE, lang: null }, spec.defaultQuality, {
				mediaRoot,
				initialMediaPath: '',
				maxItemsFolder: null,
			});
		try {
			expect(find).toThrow('holds none of the media type folders');
			// a tree whose image volume alone is missing, then its bare mount point: still no evidence
			for (const folder of mediaTypeFolders(mediaRoot)) {
				mkdirSync(folder, { recursive: true });
				expect(find).toThrow('holds none of its quality folders');
			}
			// the type folder is an installed one, the picture's own tier is not there
			mkdirSync(join(mediaRoot, spec.folder, 'thumb'), { recursive: true });
			expect(find).toThrow('does not exist: is it mounted?');
			mkdirSync(join(mediaRoot, spec.folder, spec.defaultQuality), { recursive: true });
			expect(find()).toBeNull();
		} finally {
			rmSync(mediaRoot, { recursive: true, force: true });
		}
	});
});

describe('buildImageContextSummary: a role that could not be read is not a role without text (RCZ-175)', () => {
	const summary = (failure: Error) =>
		buildImageContextSummary(
			{
				sectionTipo: 'test2',
				sectionId: 946798,
				metadata: { typology: 'test52', period: 'test162' },
				dataLang: 'lg-eng',
			},
			async ({ componentTipo }) => {
				if (componentTipo === 'test162') throw failure;
				return { text: 'amphora', contributor: literalContributor(componentTipo), dependsOn: [] };
			},
		);

	test('a failed read throws; a settled refusal costs only that role', async () => {
		const failure = new Error('Connection closed');
		const logged = spyOn(console, 'error').mockImplementation(() => {});
		await expect(summary(failure)).rejects.toMatchObject({
			message: "context role 'period' (test162) could not be read",
			cause: failure,
		});
		expect(logged).toHaveBeenCalledTimes(0); // the indexer logs it, once
		logged.mockRestore();
		expect(await summary(new DedaloError('engine.uncovered_scope'))).toEqual({
			text: 'typology: amphora',
			contributors: [literalContributor('test52')],
			dependsOn: [],
		});
	});

	test('isSettledRefusal: what the next pass is sure to meet again, and nothing else', () => {
		const cause = new Error('Connection closed');
		for (const [error, settled] of [
			[new DedaloError('request.invalid_model'), true],
			[new DedaloError('media.file_not_found'), true],
			[new DedaloError('engine.uncovered_scope'), true],
			[new DedaloError('ontology.invalid_node'), true],
			[new DedaloError('ontology.invalid_node', { cause }), false],
			[new DedaloError('media.not_configured'), false],
			[new DedaloError('rate.limited'), false],
			[cause, false],
		] as const) {
			expect([String(error), isSettledRefusal(error)]).toEqual([String(error), settled]);
		}
	});
});
