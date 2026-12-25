/**
 * tool_bibliography_acquisition — pastes a public journal/OAI-PMH URL, harvests its metadata, and
 * lets the operator review every publication before committing: preview_url returns the parsed
 * series + publications (nothing written yet); commit_publications creates one rsc205 record per
 * kept publication, resolves/links its Series and Authors, and imports the PDF when one is found.
 */

import { NO_LANG } from '../../../src/config/data_langs.ts';
import { sanitizeClientSqo } from '../../../src/core/concepts/sqo.ts';
import { sql, withTransaction } from '../../../src/core/db/postgres.ts';
import { DedaloError, isDedaloError } from '../../../src/core/errors/dedalo_error.ts';
import { ok } from '../../../src/core/errors/index.ts';
import type { ReportIssue } from '../../../src/core/errors/report_issue.ts';
import { HARVEST_DEFAULT_MAX_BYTES, harvestFetch } from '../../../src/core/harvest/harvest.ts';
import { ingestAndPersist } from '../../../src/core/media/ingest/ingest_and_persist.ts';
import { requireMediaSpec } from '../../../src/core/media/ingest/process_uploaded_file.ts';
import { deleteStagedFile } from '../../../src/core/media/ingest/staged_files.ts';
import { receiveUpload } from '../../../src/core/media/ingest/upload.ts';
import { resolveMediaToolContext } from '../../../src/core/media/tool_support.ts';
import { nameKeysForQuality } from '../../../src/core/media/tools/files_info_persist.ts';
import { getColumnNameByModel, getModelByTipo } from '../../../src/core/ontology/resolver.ts';
import { currentDataLang } from '../../../src/core/resolve/request_lang.ts';
import { runSearch } from '../../../src/core/search/search_statement.ts';
import { buildSearchSql } from '../../../src/core/search/sql_assembler.ts';
import { createSectionRecord } from '../../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../../src/core/section/record/save_component.ts';
import { readStoredComponentItems } from '../../../src/core/section_record/component_items.ts';
import { authorizeRecordAccess } from '../../../src/core/security/write_door.ts';
import { withRunMintedOnFirstWrite } from '../../../src/core/tools/bulk_run_registry.ts';
import { dataLangTags } from '../../../src/core/tools/data_lang_tags.ts';
import { textAsParagraph } from '../../../src/core/tools/import_code_lookup.ts';
import { createBulkProcessRecord } from '../../../src/core/tools/import_execute.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
	whileCallerWaits,
} from '../../../src/core/tools/module.ts';
import {
	type AbstractLangs,
	type AbstractPlan,
	type AbstractSkip,
	type AbstractVariant,
	planAbstractLangs,
} from './lib/domain/abstract_langs.ts';
import type { ExtractedPublication } from './lib/domain/publication.ts';
import { claimPublicationCode, claimSeriesName } from './lib/domain/publication_claim.ts';
import { bibliographyHarvestDeps, bibliographyTargets as T } from './lib/domain/targets.ts';
import { errorBody, MAX_BATCH_PDF_BYTES, MAX_BATCH_PDFS, REASON_KEYS } from './lib/error_body.ts';
import { type ParsedDcDate, parseDcDate, splitAuthorName } from './lib/extraction/parser-utils.ts';
import { isOaiPmhDocument } from './lib/sources/ojs_oai/acquisition.ts';
import { ojsOaiAdapter } from './lib/sources/ojs_oai/adapter.ts';
import { parseResumptionToken } from './lib/sources/ojs_oai/parser.ts';
import type { RawSource } from './lib/sources/types.ts';

// Every section/component tipo lives in ONE object (lib/domain/targets.ts — a gate rebinds it to a
// zz situation); the code/series-name claims read the same object (publication_claim.ts).
//
// Match-only thesaurus terms (component_select -> dd810 / dd292), unlike every other field here -
// same spirit as the coin tool's Type linking. dd810 section_id=8 confirmed real:
// tool_import_zotero's own production config maps CSL "article"/"article-journal" to it, and its
// dd812 label reads "Artículo en revista científica" / "Scientific journal article" - exactly what
// dc:type's "info:eu-repo/semantics/article" means. dd292 section_id=2 confirmed the same way:
// tool_import_zotero's config maps CSL "ISSN" to it, whose dd296 label reads "ISSN".
const ARTICLE_TYPOLOGY_SECTION_ID = 8;
const ISSN_TYPE_SECTION_ID = 2;

const IMPORT_KEY_DIR = 'bibliography_acquisition';

const ADAPTERS = [ojsOaiAdapter];

// Mirrors ojs_oai/acquisition.ts's MAX_ARTICLES (review item G): preview already caps what it
// fetches, so a normal client never sends more than this; this is defense in depth against a
// malformed/adversarial commit_publications payload, same reasoning as commit_lots's own cap in
// tool_numisdata_acquisition.
export const MAX_PUBLICATIONS = 200;

/** Per-publication caps (SEC7-144). */
export const MAX_AUTHORS_PER_PUBLICATION = 100;
export const MAX_ABSTRACT_VARIANTS = 20;

function isOjsArticlePdfUrl(rawUrl: string): boolean {
	if (!URL.canParse(rawUrl)) return false;
	const parsed = new URL(rawUrl);
	if (parsed.protocol !== 'https:') return false;
	const path = parsed.pathname.toLowerCase();
	return path.includes('/article/download/') || path.includes('/article/view/');
}

/**
 * Largest pasted page preview_html parses (RCY-015, the twin of tool_numisdata_acquisition's
 * RCX-007 bound): the live path's own page ceiling (HARVEST_DEFAULT_MAX_BYTES, what preview_url's
 * harvesting door would fetch at most), so pasting admits no more than fetching would. The parse
 * runs on the serving loop (preview_html is not backgroundRunnable); what a page under this costs
 * to parse is bounded by its weight at load (src/core/harvest/html_selection.ts: nodes, depth,
 * work).
 */
export const MAX_PREVIEW_HTML_BYTES = HARVEST_DEFAULT_MAX_BYTES;

/** Refuse a pasted page over MAX_PREVIEW_HTML_BYTES (UTF-8) before any parsing. */
function assertPreviewHtmlSize(html: string): void {
	// A UTF-16 length over the cap is over it in UTF-8 too (no unit encodes to fewer bytes), so
	// the byte count is only taken for a string that might fit.
	const tooLarge =
		html.length > MAX_PREVIEW_HTML_BYTES ||
		Buffer.byteLength(html, 'utf8') > MAX_PREVIEW_HTML_BYTES;
	if (tooLarge) {
		throw new DedaloError('request.invalid_options', {
			message: `preview_html: "html" exceeds ${MAX_PREVIEW_HTML_BYTES} bytes.`,
			publicMessage: 'The pasted page is too large to preview; save a single journal page.',
		});
	}
}

/**
 * The publications a preview SHOWS: at most MAX_PUBLICATIONS (what commit_publications accepts in
 * one batch), the rest only counted. A pasted page — or one hostile GetRecord answer — may hold
 * any number of records; the review screen never receives more than one batch can commit.
 */
function previewSlice(
	found: ExtractedPublication[],
	alreadyTruncated: number,
): { publications: ExtractedPublication[]; truncatedBy: number } {
	const publications = found.slice(0, MAX_PUBLICATIONS);
	return { publications, truncatedBy: alreadyTruncated + found.length - publications.length };
}

/** How many look-alike candidates a find-by-name reads back for the byte-exact compare
 * (import_code_lookup.ts's reasoning: a real look-alike cluster must fit inside the window, or the
 * byte-exact row could be evicted before it is even read). */
const LOOKALIKE_WINDOW = 10;

function assertUrlOption(options: Record<string, unknown>): string {
	const url = options.url;
	if (typeof url !== 'string' || url.trim() === '') {
		throw new DedaloError('request.invalid_options', {
			message: 'preview_url requires a non-empty "url" string option.',
			publicMessage: 'Paste a journal URL first.',
		});
	}
	return url;
}

function findAdapterOrThrow(url: string) {
	const adapter = ADAPTERS.find((candidate) => candidate.matchesUrl(url));
	if (!adapter) {
		throw new DedaloError('request.invalid_options', {
			message: `No supported source adapter matches this URL: ${url}`,
			publicMessage: 'Only OAI-PMH journal/repository URLs are supported right now.',
		});
	}
	return adapter;
}

/**
 * Fetches and parses one bounded set of articles - a single article, or every article linked from
 * the pasted listing page (a journal homepage's current issue, an issue page, ...) - never a whole
 * journal's history. Also runs a read-only Series existence check so the review screen can show
 * "will link" vs "will create". Runs as a background job - one GetRecord fetch per article.
 */
async function previewUrl(context: CommitContext): Promise<ToolResponse> {
	const url = assertUrlOption(context.options);
	const adapter = findAdapterOrThrow(url);

	const acquisition = await whileCallerWaits(context, () =>
		adapter.acquire(url, (current, total) => {
			context.publishProgress?.({
				msg: `Fetching article ${current} of ${total}`,
				counter: current,
				total,
			});
		}),
	);
	const firstPage = acquisition.pages[0];
	if (firstPage === undefined) {
		throw new DedaloError('tool.action_failed', {
			message: `Adapter '${adapter.id}' returned zero pages for ${url}.`,
		});
	}

	const series = adapter.parseSeries(firstPage, url);
	const { publications, truncatedBy } = previewSlice(
		acquisition.pages.flatMap((page) => adapter.parsePublications(page, url)),
		acquisition.truncatedBy ?? 0,
	);

	const seriesName = series.name?.trim() ?? '';
	const existingSeriesSectionId =
		seriesName !== '' ? await findExistingSeries(seriesName, context) : null;

	return ok(
		{
			series,
			publications,
			series_status: {
				exists: existingSeriesSectionId !== null,
				section_id: existingSeriesSectionId,
			},
			// One {article_id, error} per article whose metadata could not be fetched; `error` is the
			// whole error wire body (the client renders its label/message).
			article_failures: acquisition.failures ?? [],
			publications_truncated_by: truncatedBy,
		},
		{ requestId: toolRequestId(context) },
	);
}

/** Refuse a page this tool reads no record from: said, never an empty list (RDA-767). */
function assertOaiDocument(html: string): void {
	if (!isOaiPmhDocument(html, null)) {
		throw new DedaloError('request.invalid_options', {
			message: 'preview_html: the document is not an OAI-PMH response.',
			publicMessage:
				"This file is not an OAI-PMH response. Save the XML answer of the journal's OAI-PMH address (…/oai?verb=GetRecord&metadataPrefix=oai_dc&identifier=…, or verb=ListRecords), not an HTML page.",
		});
	}
}

/** `next_page_token` when the document is one page of a longer list: how to ask for the next one. */
function nextPageOf(html: string): { next_page_token?: string } {
	const token = parseResumptionToken(html);
	return token === null ? {} : { next_page_token: token };
}

/**
 * Parses a page the OPERATOR's own browser already fetched, instead of this tool fetching it live -
 * the fallback for a source that blocks automated retrieval (confirmed live for OJS journal landing
 * pages: a Cloudflare challenge, HTTP 200, not a 403 our code can detect by status code alone).
 * Single-page only - no live fetch here to drive resumptionToken pagination: a page that is not the
 * last one answers `next_page_token`, and the review screen says how to save the next (RDA-1095).
 */
async function previewHtml(context: CommitContext): Promise<ToolResponse> {
	const url = assertUrlOption(context.options);
	const html = context.options.html;
	if (typeof html !== 'string' || html.trim() === '') {
		throw new DedaloError('request.invalid_options', {
			message: 'preview_html requires a non-empty "html" string option.',
			publicMessage: "Paste or upload the saved page's content first.",
		});
	}
	assertPreviewHtmlSize(html);

	const adapter = findAdapterOrThrow(url);
	// No live fetch happens on this path (the operator supplies the HTML), so there is nothing here
	// for the harvesting door to guard - just the same https-only shape check previewUrl's real
	// fetch would also enforce.
	if (new URL(url).protocol !== 'https:') {
		throw new DedaloError('request.invalid_options', {
			message: `preview_html: only https:// URLs are supported, got ${url}.`,
			publicMessage: 'Only https:// URLs are supported.',
		});
	}

	assertOaiDocument(html);
	const page: RawSource = { html, finalUrl: url, httpStatus: 200, contentType: 'text/xml' };
	const series = adapter.parseSeries(page, url);
	const { publications, truncatedBy } = previewSlice(adapter.parsePublications(page, url), 0);

	const seriesName = series.name?.trim() ?? '';
	const existingSeriesSectionId =
		seriesName !== '' ? await findExistingSeries(seriesName, context) : null;

	return ok(
		{
			series,
			publications,
			series_status: {
				exists: existingSeriesSectionId !== null,
				section_id: existingSeriesSectionId,
			},
			publications_truncated_by: truncatedBy,
			...nextPageOf(html),
		},
		{ requestId: toolRequestId(context) },
	);
}

/** The install's data languages for abstract planning: every installed data lang with the tag its
 * texts carry (data_lang_tags.ts), plus the request data lang - the same `{data, current}`
 * tool_import_rdf's engineRdfPlanLangs builds (rdf_import_plan.ts). Never a private code table: a
 * write in a language the install does not declare is refused by save_component.ts, which would
 * roll the whole publication's transaction back. */
function abstractLangs(): AbstractLangs {
	return { data: dataLangTags(), current: currentDataLang() };
}

/** The parsed `abstractVariants` from one previewed publication (plain JSON off the wire, so every
 * shape is checked at runtime) - each pairs an `xml:lang` with its own abstract text. */
function readAbstractVariants(p: Record<string, unknown>): AbstractVariant[] {
	if (!Array.isArray(p.abstractVariants)) return [];
	const out: AbstractVariant[] = [];
	for (const entry of p.abstractVariants) {
		if (entry === null || typeof entry !== 'object') continue;
		const e = entry as Record<string, unknown>;
		if (typeof e.text !== 'string' || e.text.trim() === '') continue;
		out.push({ lang: typeof e.lang === 'string' ? e.lang : null, text: e.text });
	}
	return out;
}

/** The abstract writes of one publication: at most MAX_ABSTRACT_VARIANTS are planned, and each
 * variant past them is reported in `skipped` like any other one left out (RDA-389). */
function abstractPlanOf(p: Record<string, unknown>): AbstractPlan {
	let variants = readAbstractVariants(p);
	if (variants.length === 0 && typeof p.abstract === 'string' && p.abstract.trim() !== '') {
		variants = [{ lang: null, text: p.abstract }];
	}
	const plan = planAbstractLangs(variants.slice(0, MAX_ABSTRACT_VARIANTS), abstractLangs());
	const overLimit = variants
		.slice(MAX_ABSTRACT_VARIANTS)
		.map(({ lang }) => ({ lang, reason: 'over_limit' as const }));
	return { writes: plan.writes, skipped: [...plan.skipped, ...overLimit] };
}

/** Who a commit write is attributed to: the actor, and the run's dd800 id (RCX-146). */
interface Writer {
	userId: number;
	bulkProcessId: number | null;
}

/** A tool context inside a commit run: the run's dd800 id rides it (null outside one). */
/**
 * The commit's context: the batch's run id once minted (every write stamps it), and the
 * mint-at-first-write hook — an item calls it before its first write, so a batch whose every
 * publication is already imported leaves no dd800 behind (W5 review #13).
 */
type CommitContext = ToolActionContext & {
	bulkProcessId?: number | null;
	ensureRun?: () => Promise<void>;
	pdfBudget?: { count: number; bytes: number };
};

function writerOf(context: CommitContext): Writer {
	return { userId: context.userId, bulkProcessId: context.bulkProcessId ?? null };
}

/** The run-attributed birth: actor, now, an allocated id, and the run's dd800 id on the birth marker (RCX-146). */
function runBirth(
	context: CommitContext,
): [number, Date, undefined, { bulkProcessId: number | null }] {
	return [context.userId, new Date(), undefined, { bulkProcessId: context.bulkProcessId ?? null }];
}

/** Writes one field as a fresh 'set_data' (a bare {id, value} item). saveComponentData does not
 * throw on a refused write - it returns {ok: false, message} - so a discarded result here would let
 * a field the engine refused still get reported to the cataloguer as written. Never narrow scope
 * silently: a write that did not happen must be visible. */
async function writeField(
	sectionId: number,
	sectionTipo: string,
	componentTipo: string,
	value: string | number,
	writer: Writer,
	// Defaults to NO_LANG for the (majority) non-translatable call sites; the
	// one translatable field here (rsc221, Abstract - review item C5) passes
	// the installed data lang planAbstractLangs chose for each variant, or the
	// write lands in a slot the edit form never shows.
	lang: string = NO_LANG,
): Promise<void> {
	const save = await saveComponentData({
		componentTipo,
		sectionTipo,
		sectionId,
		lang,
		userId: writer.userId,
		bulkProcessId: writer.bulkProcessId,
		changedData: [{ action: 'set_data', value: [{ id: 1, value }] }],
	});
	if (!save.ok) {
		// The refusal reason rides `cause` (log-only, never the wire), and WHICH write failed rides
		// `coordinates` (also log-only) — never a template string: a tool holding an outbound door
		// (harvestFetch) must never carry a literal property read off an error/result object in its
		// own source (ssrf_one_guard_tripwire). The console's own Error-printing walks `cause`
		// automatically, so the refusal reason still reaches the log.
		throw new DedaloError('record.save_failed', {
			coordinates: {
				component_tipo: componentTipo,
				section_tipo: sectionTipo,
				section_id: sectionId,
			},
			cause: save,
		});
	}
}

/** component_iri stores {id, iri, title} - NOT the generic {id, value} writeField uses. A bare
 * value-only entry silently fails to render (the edit UI reads .iri, finds undefined, shows blank)
 * even though it's really stored. */
async function writeIriField(
	sectionId: number,
	sectionTipo: string,
	componentTipo: string,
	iri: string,
	title: string | null,
	writer: Writer,
): Promise<void> {
	const save = await saveComponentData({
		componentTipo,
		sectionTipo,
		sectionId,
		lang: NO_LANG,
		userId: writer.userId,
		bulkProcessId: writer.bulkProcessId,
		changedData: [{ action: 'set_data', value: [{ id: 1, iri, title: title ?? '' }] }],
	});
	if (!save.ok) {
		throw new DedaloError('record.save_failed', {
			coordinates: {
				component_tipo: componentTipo,
				section_tipo: sectionTipo,
				section_id: sectionId,
			},
			cause: save,
		});
	}
}

/** Writes a component_date field's `start` only, matching how real records represent a single
 * point-in-time date - the field's own date_mode is "range", but leaving `end` unset (rather than
 * duplicating the same date into it) is what the real production records do. save_component.ts's
 * component_date override computes the sort-key `time` on `start` regardless. */
async function writeDateField(
	sectionId: number,
	sectionTipo: string,
	componentTipo: string,
	date: ParsedDcDate,
	writer: Writer,
): Promise<void> {
	const save = await saveComponentData({
		componentTipo,
		sectionTipo,
		sectionId,
		lang: NO_LANG,
		userId: writer.userId,
		bulkProcessId: writer.bulkProcessId,
		changedData: [
			{
				action: 'set_data',
				value: [{ id: 1, start: { ...date } }],
			},
		],
	});
	if (!save.ok) {
		throw new DedaloError('record.save_failed', {
			coordinates: {
				component_tipo: componentTipo,
				section_tipo: sectionTipo,
				section_id: sectionId,
			},
			cause: save,
		});
	}
}

/** Exact Code match - lets a re-import reuse the existing rsc205 record instead of duplicating it.
 * An SQO run WITH the caller's principal (buildSearchSql), not a hand-written SQL WHERE: the raw
 * SQL bypassed the projects filter, so a non-admin could get back the section_id of a publication
 * outside their projects, or see "skipped: true" for a record they cannot actually open (review
 * item B3). */
async function findExistingPublication(
	identifier: string,
	context: CommitContext,
): Promise<number | null> {
	const sqo = sanitizeClientSqo({
		section_tipo: [T().publication],
		limit: 1,
		filter: {
			$and: [
				{
					q: `==${identifier}`,
					path: [{ section_tipo: T().publication, component_tipo: T().code }],
				},
			],
		},
	});
	const built = await buildSearchSql(sqo, { principal: context.principal });
	const rows = (await runSearch(built)) as {
		section_id: number;
	}[];
	return rows[0]?.section_id ?? null;
}

/** Exact name match - used by previewUrl (check only) and findOrCreateSeries. An SQO run WITH the
 * caller's principal, not a hand-written SQL WHERE (review item B3, same reasoning as
 * findExistingPublication above). Same search-then-exact-compare as findExistingPerson: the `==`
 * operator only NARROWS (accent/case-insensitive, f_unaccent), so "Saguntum" and "SAGUNTUM" would
 * otherwise be one series; each candidate's own stored name is compared byte-exact (trimmed). */
async function findExistingSeries(name: string, context: CommitContext): Promise<number | null> {
	const sqo = sanitizeClientSqo({
		section_tipo: [T().seriesSection],
		limit: LOOKALIKE_WINDOW,
		filter: {
			$and: [
				{
					q: `==${name}`,
					path: [{ section_tipo: T().seriesSection, component_tipo: T().seriesName }],
				},
			],
		},
	});
	const built = await buildSearchSql(sqo, { principal: context.principal });
	const rows = (await runSearch(built)) as ({
		section_id: number;
	} & Record<string, unknown>)[];

	const column = await dataColumnOf(T().seriesName);
	if (column === null) return null;
	const wanted = name.trim();
	for (const row of rows) {
		if (storedTextMatches(row, column, T().seriesName, wanted)) return row.section_id;
	}
	return null;
}

/** A transaction-scoped advisory lock on an arbitrary dedup key - same primitive as
 * acquireNodeLock (src/core/db/postgres.ts) for an existing node, just keyed on a find-or-create
 * dedup key instead of a section_id, since the record doesn't exist yet when the race happens.
 * Serializes two concurrent commits that would otherwise both miss the lookup and both create
 * (review item C4). Must be called inside withTransaction - the lock releases at commit/rollback. */
async function acquireDedupLock(key: string): Promise<void> {
	await sql.unsafe('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
}

/** Folds a free-text name into the SAME equivalence class the engine's own `==` search operator
 * uses (Postgres `f_unaccent`, confirmed in import_code_lookup.ts): lowercased AND stripped of
 * diacritics. A dedup lock keyed on case alone let "Martín" and "Martin" take DIFFERENT locks
 * while the search still matches them to the SAME record - two concurrent commits of either
 * spelling could both miss the lookup and both create (review item: "Entity lock key vs search",
 * same bug class as numisdata's Entity lock). JS's NFD decomposition is not byte-identical to
 * Postgres's unaccent dictionary for every exotic script, but the lock only needs the two calls
 * to COLLIDE on the SAME key - the real correctness guarantee is still the re-check under the
 * lock, through the actual (accent-insensitive) search. */
function foldNameForLock(name: string): string {
	const decomposed = name.trim().toLowerCase().normalize('NFD');
	// Drop the Unicode "Combining Diacritical Marks" block (U+0300-U+036F) that NFD split the
	// accented letters into, by code point rather than a literal-character regex (keeps this file's
	// source free of non-ASCII combining marks, which render invisibly and are easy to corrupt).
	let out = '';
	for (const ch of decomposed) {
		const code = ch.codePointAt(0) ?? 0;
		if (code < 0x0300 || code > 0x036f) out += ch;
	}
	return out;
}

/** Finds an existing rsc212 Series record, or creates one when none matches. Locked and
 * RE-CHECKED under the lock before creating, inside one transaction: the first check ran before
 * any lock was held, so two concurrent commits for the same new series name used to both miss it
 * and both create one, and a failed name write left an unnamed orphan behind (review items C1, C4). */
async function findOrCreateSeries(
	context: CommitContext,
	name: string,
): Promise<{ sectionId: number; created: boolean }> {
	const found = await findExistingSeries(name, context);
	if (found !== null) return { sectionId: found, created: false };

	return withTransaction(async () => {
		// The importers' name lock (import_link.ts), not a private key: a concurrent Zotero import
		// whose container-title names this series queues on the same lock (publication_claim.ts).
		await claimSeriesName(name);
		const existing = await findExistingSeries(name, context);
		if (existing !== null) return { sectionId: existing, created: false };
		const sectionId = await createSectionRecord(T().seriesSection, ...runBirth(context));
		await writeField(sectionId, T().seriesSection, T().seriesName, name, writerOf(context));
		return { sectionId, created: true };
	});
}

/** Links the Publication's Series field to an EXISTING rsc212 record. */
async function linkSeries(
	context: CommitContext,
	publicationSectionId: number,
	seriesSectionId: number,
): Promise<void> {
	const save = await saveComponentData({
		componentTipo: T().seriesRelation,
		sectionTipo: T().publication,
		sectionId: publicationSectionId,
		lang: NO_LANG,
		userId: context.userId,
		bulkProcessId: context.bulkProcessId ?? null,
		changedData: [
			{
				action: 'set_data',
				value: [
					{
						id: 1,
						section_id: seriesSectionId,
						section_tipo: T().seriesSection,
						from_component_tipo: T().seriesRelation,
					},
				],
			},
		],
	});
	if (!save.ok) {
		throw new DedaloError('record.save_failed', {
			coordinates: { component_tipo: T().seriesRelation, section_id: publicationSectionId },
			cause: save,
		});
	}
}

/** Links a Publication field to one fixed, known-in-advance thesaurus term - used for both
 * Bibliographic typology (always "journal article") and Type of standard number (always "ISSN"),
 * neither of which needs a dynamic lookup since we only ever recognize one term for each. */
async function linkFixedTerm(
	context: CommitContext,
	publicationSectionId: number,
	componentTipo: string,
	targetSectionTipo: string,
	targetSectionId: number,
): Promise<void> {
	const save = await saveComponentData({
		componentTipo,
		sectionTipo: T().publication,
		sectionId: publicationSectionId,
		lang: NO_LANG,
		userId: context.userId,
		bulkProcessId: context.bulkProcessId ?? null,
		changedData: [
			{
				action: 'set_data',
				value: [
					{
						id: 1,
						section_id: targetSectionId,
						section_tipo: targetSectionTipo,
						from_component_tipo: componentTipo,
					},
				],
			},
		],
	});
	if (!save.ok) {
		throw new DedaloError('record.save_failed', {
			coordinates: { component_tipo: componentTipo, section_id: publicationSectionId },
			cause: save,
		});
	}
}

/** The search row's data column holding `tipo`, or null when the model/column cannot be resolved -
 * the caller then treats the lookup as NO match, never trusts an uncompared row. */
async function dataColumnOf(tipo: string): Promise<string | null> {
	const model = await getModelByTipo(tipo);
	return model !== null ? getColumnNameByModel(model) : null;
}

/** Every stored item's text value (trimmed) for one component, read straight off a search result
 * row's own data column (same extraction tool_import_files' matchFreeName uses) - no separate
 * per-row read. Every item, not only the first: a multi-item/multi-lang value can carry the
 * matching text in any of them. */
function storedItemTexts(row: Record<string, unknown>, column: string, tipo: string): string[] {
	const payload = row[column] as Record<string, unknown> | null | undefined;
	const rawItems = payload?.[tipo];
	const items = Array.isArray(rawItems) ? rawItems : rawItems == null ? [] : [rawItems];
	const texts: string[] = [];
	for (const item of items) {
		if (item === null || item === '') continue;
		const text =
			typeof item === 'object' ? String((item as { value?: unknown }).value ?? '') : String(item);
		texts.push(text.trim());
	}
	return texts;
}

/** Byte-exact (trimmed) compare against EVERY stored item. An empty `wanted` matches a component
 * with no stored text at all. */
function storedTextMatches(
	row: Record<string, unknown>,
	column: string,
	tipo: string,
	wanted: string,
): boolean {
	const texts = storedItemTexts(row, column, tipo).filter((text) => text !== '');
	return wanted === '' ? texts.length === 0 : texts.includes(wanted);
}

/** Exact (Surname, Given name) match - used by findOrCreatePerson. An SQO run WITH the caller's
 * principal, not a hand-written SQL WHERE (review item B3, same reasoning as
 * findExistingPublication above). A null givenName matches an EMPTY given name ('!*'), the SQO
 * equivalent of the original SQL's `IS NOT DISTINCT FROM NULL`.
 *
 * The `==` operator NARROWS through Postgres's `f_unaccent`, so "Martín, J." and "Martin, J."
 * are one candidate set (confirmed in import_code_lookup.ts) - trusting the first row blindly
 * would silently merge two possibly-DIFFERENT real people (review item: "accent-insensitive
 * author dedup"). `limit` is raised past 1 (import_code_lookup.ts's own reasoning: a real
 * look-alike cluster must fit inside the window, or the byte-exact row could be evicted before
 * it is even read) and each candidate's OWN stored text is read back and compared BYTE-EXACT
 * (trimmed); only that - never the loose search alone - decides "this is the same person". */
async function findExistingPerson(
	surname: string,
	givenName: string | null,
	context: CommitContext,
): Promise<number | null> {
	const sqo = sanitizeClientSqo({
		section_tipo: [T().peopleSection],
		limit: LOOKALIKE_WINDOW,
		filter: {
			$and: [
				{
					q: `==${surname}`,
					path: [{ section_tipo: T().peopleSection, component_tipo: T().personSurname }],
				},
				{
					q: givenName === null ? '!*' : `==${givenName}`,
					path: [{ section_tipo: T().peopleSection, component_tipo: T().personGivenName }],
				},
			],
		},
	});
	const built = await buildSearchSql(sqo, { principal: context.principal });
	const rows = (await runSearch(built)) as ({
		section_id: number;
	} & Record<string, unknown>)[];

	const surnameColumn = await dataColumnOf(T().personSurname);
	const givenNameColumn = await dataColumnOf(T().personGivenName);
	if (surnameColumn === null || givenNameColumn === null) return null;

	const wantedSurname = surname.trim();
	const wantedGivenName = (givenName ?? '').trim();
	for (const row of rows) {
		if (
			storedTextMatches(row, surnameColumn, T().personSurname, wantedSurname) &&
			storedTextMatches(row, givenNameColumn, T().personGivenName, wantedGivenName)
		) {
			return row.section_id;
		}
	}
	return null;
}

/** Finds an existing rsc197 Person record, or creates one when none matches. Locked and
 * RE-CHECKED under the lock before creating, inside one transaction: the first check ran before
 * any lock was held, so two concurrent commits for the same new person used to both miss it and
 * both create one, and a failed name write left an unnamed orphan behind (review items C1, C4). */
async function findOrCreatePerson(
	context: CommitContext,
	surname: string,
	givenName: string | null,
): Promise<{ sectionId: number; created: boolean }> {
	const found = await findExistingPerson(surname, givenName, context);
	if (found !== null) return { sectionId: found, created: false };

	return withTransaction(async () => {
		await acquireDedupLock(
			`rsc197:name:${foldNameForLock(surname)}|${foldNameForLock(givenName ?? '')}`,
		);
		const existing = await findExistingPerson(surname, givenName, context);
		if (existing !== null) return { sectionId: existing, created: false };
		const sectionId = await createSectionRecord(T().peopleSection, ...runBirth(context));
		await writeField(sectionId, T().peopleSection, T().personSurname, surname, writerOf(context));
		if (givenName !== null) {
			await writeField(
				sectionId,
				T().peopleSection,
				T().personGivenName,
				givenName,
				writerOf(context),
			);
		}
		return { sectionId, created: true };
	});
}

/** Links the Publication's Authorship field to every resolved rsc197 record in one bulk replace -
 * component_portal is multi-valued (not in save_component.ts's MONOVALUE_MODELS), so a single
 * set_data with N items is the correct way to write N authors, not N separate calls. */
async function linkAuthors(
	context: CommitContext,
	publicationSectionId: number,
	personSectionIds: number[],
): Promise<void> {
	const save = await saveComponentData({
		componentTipo: T().authorship,
		sectionTipo: T().publication,
		sectionId: publicationSectionId,
		lang: NO_LANG,
		userId: context.userId,
		bulkProcessId: context.bulkProcessId ?? null,
		changedData: [
			{
				action: 'set_data',
				value: personSectionIds.map((personSectionId, index) => ({
					id: index + 1,
					section_id: personSectionId,
					section_tipo: T().peopleSection,
					from_component_tipo: T().authorship,
				})),
			},
		],
	});
	if (!save.ok) {
		throw new DedaloError('record.save_failed', {
			coordinates: { component_tipo: T().authorship, section_id: publicationSectionId },
			cause: save,
		});
	}
}

/**
 * Resolves a real downloadable PDF URL when the publication doesn't already carry one - OAI-PMH's
 * oai_dc never does, so this is the normal case for our only source. Best-effort: returns null
 * (never throws) when the landing page can't be reached (e.g. a Cloudflare-blocked journal) or has
 * no PDF galley link.
 */
async function resolvePublicationPdfUrl(
	publication: Record<string, unknown>,
): Promise<{ url: string | null; error: ReportIssue | null }> {
	const landingPageUrl = publication.landingPageUrl;
	if (typeof landingPageUrl !== 'string' || landingPageUrl === '')
		return { url: null, error: null };

	const adapter = ADAPTERS.find((candidate) => candidate.matchesUrl(landingPageUrl));
	if (!adapter?.resolvePdfUrl) return { url: null, error: null };

	try {
		return { url: await adapter.resolvePdfUrl(landingPageUrl), error: null };
	} catch (error) {
		// Previously `catch { return null }` - a robots/SSRF/blocked refusal looked IDENTICAL to
		// "this publication simply has no PDF link" (review item: "swallowed PDF refusals"), so the
		// cataloguer could never tell the two apart. Reported structurally now, same as every other
		// per-item error in this file.
		return { url: null, error: errorBody(error, { step: 'pdf_url', landingPageUrl }) };
	}
}

/**
 * The publication's PDF URL: its own `pdfUrl` when the source carried one, else resolved from the
 * landing page (best-effort, see resolvePublicationPdfUrl). Runs BEFORE the publication's birth
 * transaction - it may fetch over the network, which must never hold a transaction open - so the
 * URL is known by the time the record is born and rsc668 (PDF URI) is written INSIDE that same
 * transaction, never in a post-commit window where it could replace a curator's value.
 */
function tryUrlOrigin(raw: string): string | null {
	try {
		return new URL(raw).origin;
	} catch {
		// swallow:probe malformed URL has no origin
		return null;
	}
}

async function pdfUrlForPublication(
	publication: Record<string, unknown>,
): Promise<{ url: string | null; error: ReportIssue | null }> {
	const existingPdfUrl = publication.pdfUrl;
	if (typeof existingPdfUrl === 'string' && existingPdfUrl !== '') {
		// SEC7-145: require client-supplied pdfUrl to pass isOjsArticlePdfUrl AND match landingPageUrl origin.
		const landing = publication.landingPageUrl;
		if (!isOjsArticlePdfUrl(existingPdfUrl)) {
			return {
				url: null,
				error: errorBody(
					new DedaloError('request.invalid_options', {
						publicMessage: 'Rejected pdfUrl: not a valid HTTPS OJS article PDF URL',
					}),
				),
			};
		}
		if (typeof landing === 'string' && landing !== '') {
			const landingOrigin = tryUrlOrigin(landing);
			const pdfOrigin = tryUrlOrigin(existingPdfUrl);
			if (landingOrigin === null) {
				return {
					url: null,
					error: errorBody(
						new DedaloError('request.invalid_options', {
							publicMessage: 'Rejected pdfUrl: malformed landingPageUrl',
						}),
					),
				};
			}
			if (pdfOrigin === null || pdfOrigin !== landingOrigin) {
				return {
					url: null,
					error: errorBody(
						new DedaloError('request.invalid_options', {
							publicMessage: 'Rejected pdfUrl: origin does not match landingPageUrl',
						}),
					),
				};
			}
		}
		return { url: existingPdfUrl, error: null };
	}
	return resolvePublicationPdfUrl(publication);
}

/** The refusal of a PDF past the batch's budget, or null while it lasts. A re-run fetches it
 * (missingDocument), and the sentence says so. */
function pdfBudgetError(context: CommitContext): ReportIssue | null {
	const budget = context.pdfBudget;
	if (budget === undefined) return null;
	if (budget.count < MAX_BATCH_PDFS && budget.bytes < MAX_BATCH_PDF_BYTES) return null;
	return errorBody(
		new DedaloError('tool.unsupported_target', {
			message: `commit_publications PDF batch budget exhausted (${budget.count}/${MAX_BATCH_PDFS} files, ${budget.bytes}/${MAX_BATCH_PDF_BYTES} bytes)`,
			details: { reason_key: 'pdf_budget_spent' },
			coordinates: { pdf_count: budget.count, pdf_bytes: budget.bytes },
		}),
	);
}

function pdfNotReachedError(): ReportIssue {
	return errorBody(
		new DedaloError('tool.unsupported_target', { details: { reason_key: 'pdf_not_reached' } }),
	);
}

/** What one publication's PDF step came to, as its result line carries it. */
type DocumentOutcome = Pick<CommitOnePublicationResult, 'document_imported' | 'document_error'>;

/** Import the PDF at an already-resolved URL; a failure is the line's, never the publication's. */
async function documentOutcome(
	context: CommitContext,
	pdf: { url: string | null; error: ReportIssue | null },
	sectionId: number,
): Promise<DocumentOutcome> {
	if (pdf.url === null) return { document_imported: false, document_error: pdf.error };
	try {
		const outcome = await importDocumentForPublication(context, pdf.url, sectionId);
		return { document_imported: outcome.documentImported, document_error: outcome.documentError };
	} catch (error) {
		return {
			document_imported: false,
			document_error: errorBody(error, { step: 'document', section_id: sectionId }),
		};
	}
}

/**
 * The PDF of a publication imported BEFORE without it (past the batch's budget, or its site did
 * not answer — RDA-237): a re-run picks up what is left. Only while the record's document is
 * empty, and through the write door: the record is not this batch's own. `ended` = the batch was
 * stopped: nothing is asked for, and the line says the PDF is still missing.
 */
async function missingDocument(
	context: CommitContext,
	publication: Record<string, unknown>,
	sectionId: number,
	ended: boolean,
): Promise<DocumentOutcome> {
	const address = {
		sectionTipo: T().publication,
		sectionId,
		componentTipo: T().document,
	};
	const stored = await readStoredComponentItems(address);
	if (stored === null || stored.length > 0) {
		return { document_imported: false, document_error: null };
	}
	// before the landing page is asked for anything
	const exhausted = ended ? pdfNotReachedError() : pdfBudgetError(context);
	if (exhausted !== null) return { document_imported: false, document_error: exhausted };
	try {
		await authorizeRecordAccess(
			context.principal,
			{ section_tipo: T().publication, component_tipo: T().document, section_id: sectionId },
			{
				mode: 'write',
				level: 2,
				sectionFloor: 1,
				door: 'tool_bibliography_acquisition.commit_publications',
			},
		);
	} catch (error) {
		return {
			document_imported: false,
			document_error: errorBody(error, { step: 'document', section_id: sectionId }),
		};
	}
	return documentOutcome(context, await pdfUrlForPublication(publication), sectionId);
}

/** Refuse when the record holds a document: a curator may have added one during the download (RDA-684). */
async function assertNoDocument(sectionId: number): Promise<void> {
	const stored = await readStoredComponentItems({
		sectionTipo: T().publication,
		sectionId,
		componentTipo: T().document,
	});
	if (stored === null || stored.length === 0) return;
	throw new DedaloError('resource.conflict', {
		publicMessage: 'The publication already has a document: the downloaded PDF was not used.',
		coordinates: { component_tipo: T().document, section_id: sectionId },
	});
}

/** The staged PDF, stored as the record's document unless it holds one by now. */
async function ingestDocument(
	context: CommitContext,
	sectionId: number,
	fileName: string,
	tmpName: string,
): Promise<void> {
	const spec = requireMediaSpec('component_pdf');
	const { identity, pathOpts } = await resolveMediaToolContext({
		component_tipo: T().document,
		section_tipo: T().publication,
		section_id: sectionId,
	});
	// THE ingest door: ingest, persist, then the deferred jobs (ingest_and_persist.ts).
	const ingest = ingestAndPersist(
		{
			spec,
			identity,
			pathOpts,
			userId: context.userId,
			keyDir: IMPORT_KEY_DIR,
			tmpName,
			extension: 'pdf',
			beforeMove: () => assertNoDocument(sectionId),
		},
		{
			originalFileName: fileName,
			nameKeys: nameKeysForQuality(spec, undefined),
			// the commit's run: its revert undoes the document's write-back too
			bulkProcessId: context.bulkProcessId ?? null,
		},
	);
	// a refused copy is of no use to anybody: a re-run downloads it again
	await ingest.catch((error) => {
		deleteStagedFile(context.userId, IMPORT_KEY_DIR, tmpName);
		throw error;
	});
}

/** Largest PDF one publication may bring. */
const MAX_PDF_BYTES = 50 * 1024 * 1024;

/**
 * Fetch one PDF, never past what the batch has left. A PDF larger than that — but not than one
 * PDF may be — spends the budget: null, so its line says to import it again (RDA-1626); it used to
 * say that the file is too large, and so did every later one.
 */
async function fetchBatchPdf(url: string, budget: CommitContext['pdfBudget']) {
	const left = MAX_BATCH_PDF_BYTES - (budget?.bytes ?? 0);
	const maxBytes = Math.min(MAX_PDF_BYTES, left);
	const clamped = maxBytes < MAX_PDF_BYTES;
	try {
		return await harvestFetch(
			{
				url,
				hosts: 'public',
				requireHttps: true,
				expectContentType: ['application/pdf'],
				maxBytes,
			},
			bibliographyHarvestDeps(),
		);
	} catch (error) {
		const tooLarge = isDedaloError(error) && error.code === 'harvest.too_large';
		if (!clamped || !tooLarge) throw error;
		// swallow:probe identified: the batch has no room for it, and the caller's line says so
		return null;
	}
}

/**
 * Downloads the publication's PDF from the already-resolved `pdfUrl` and stores it directly on the
 * Publication record's own rsc209 field - no separate resource record or crop step needed, unlike
 * the numismatic tool's obverse/reverse image split. The ONLY step that runs after the birth
 * transaction commits: the media ingest writes files, which a rollback could not undo.
 */
async function importDocumentForPublication(
	context: CommitContext,
	pdfUrl: string,
	sectionId: number,
): Promise<{
	documentImported: boolean;
	documentError: ReportIssue | null;
}> {
	const adapter = ADAPTERS.find((candidate) => candidate.matchesUrl(pdfUrl));
	if (!adapter || !isOjsArticlePdfUrl(pdfUrl)) {
		return {
			documentImported: false,
			documentError: errorBody(
				new DedaloError('external.not_registered', { coordinates: { pdfUrl } }),
			),
		};
	}

	const budget = context.pdfBudget;
	const exhausted = pdfBudgetError(context);
	if (exhausted !== null) return { documentImported: false, documentError: exhausted };

	const pdfResponse = await fetchBatchPdf(pdfUrl, budget);
	if (pdfResponse === null) {
		if (budget !== undefined) budget.bytes = MAX_BATCH_PDF_BYTES;
		return { documentImported: false, documentError: pdfBudgetError(context) };
	}
	if (!pdfResponse.ok) {
		return {
			documentImported: false,
			documentError: errorBody(
				new DedaloError('external.http_status', {
					coordinates: { source: 'pdf', url: pdfUrl, status: pdfResponse.status },
				}),
			),
		};
	}
	const bytes = pdfResponse.bytes;
	// From here the record is written: a batch that only skipped so far mints its run now.
	await context.ensureRun?.();
	if (budget !== undefined) {
		budget.count += 1;
		budget.bytes += bytes.byteLength;
	}
	const fileName = `${T().publication}_${sectionId}.pdf`;

	const staged = await receiveUpload(
		{
			keyDir: IMPORT_KEY_DIR,
			fileName,
			chunked: false,
			chunkIndex: 0,
			totalChunks: 1,
			blob: bytes,
			uploadId: null,
			csrfToken: null,
		},
		context.userId,
	);
	if (staged.tmpName === undefined) {
		return {
			documentImported: false,
			documentError: errorBody(
				new DedaloError('tool.action_failed', { message: 'PDF upload did not stage a file.' }),
			),
		};
	}

	await ingestDocument(context, sectionId, fileName, staged.tmpName);
	return { documentImported: true, documentError: null };
}

/** One resolved Series, cached within a commit batch. */
interface ResolvedSeries {
	sectionId: number;
	created: boolean;
}

/** One resolved Person, cached within a commit batch. */
interface ResolvedPerson {
	sectionId: number;
	created: boolean;
}

async function resolveSeriesCached(
	context: CommitContext,
	cache: Map<string, ResolvedSeries>,
	name: string,
): Promise<ResolvedSeries> {
	const cached = cache.get(name);
	if (cached !== undefined) return cached;
	const resolved = await findOrCreateSeries(context, name);
	cache.set(name, resolved);
	return resolved;
}

/**
 * The batch person cache's KEY for (surname, given name) — an unambiguous
 * encoding of the TUPLE (RCZ-145): 'A|B' + 'C' and 'A' + 'B|C' were one key and
 * resolved to one Person. A null and an empty given name stay distinct keys (a
 * miss resolves again through findOrCreatePerson, never a wrong merge).
 */
export function personCacheKey(surname: string, givenName: string | null): string {
	return JSON.stringify([surname, givenName]);
}

async function resolvePersonCached(
	context: CommitContext,
	cache: Map<string, ResolvedPerson>,
	surname: string,
	givenName: string | null,
): Promise<ResolvedPerson> {
	const key = personCacheKey(surname, givenName);
	const cached = cache.get(key);
	if (cached !== undefined) return cached;
	const resolved = await findOrCreatePerson(context, surname, givenName);
	cache.set(key, resolved);
	return resolved;
}

/**
 * OAI identifiers are "scheme:repository-id:local-id" (colon-delimited by protocol convention) -
 * the local-id alone reads far cleaner in the Code column than the full string, BUT the repository
 * id is not actually unique: many independent OJS installs share the PKP default
 * ("ojs.pkp.sfu.ca"), so two different journals' article 123 both reduced to the identical
 * "article/123" and looked like the same publication (review item C2). The landing page's own
 * hostname IS unique per journal, so prefixing the local-id with it disambiguates while staying
 * just as short - "revistas.usal.es/article/123", not the full OAI URN.
 */
function shortPublicationCode(identifier: string, landingPageUrl: string | null): string {
	const lastColon = identifier.lastIndexOf(':');
	const localId = lastColon === -1 ? identifier : identifier.slice(lastColon + 1);
	if (landingPageUrl === null || !URL.canParse(landingPageUrl)) return identifier;
	return `${new URL(landingPageUrl).hostname}/${localId}`;
}

/** One publication's outcome from commitPublications. Every `*_error` is a report
 * issue (errorBody(...): the registered body plus the id its log line carries), never a raw exception's own text property - review item
 * E2: that raw text can carry tipos, ids and SQL driver text to the client. */
interface CommitOnePublicationResult {
	publication_identifier: unknown;
	section_tipo: string;
	// null only when the item failed entirely (the transactional record+fields
	// write rolled back before creating anything) - `error` names why. A
	// partial record is never left behind: review item C1.
	section_id: number | null;
	error: ReportIssue | null;
	/** True when an rsc205 record with this Code already existed - nothing else in this result was
	 * attempted but its PDF, when it had none (missingDocument); section_id names the pre-existing
	 * record. */
	skipped: boolean;
	fields_written: string[];
	/** Abstract variants NOT written, each with its source `xml:lang` and why: the install does not
	 * declare that language (`language_not_installed`), an earlier variant already took the slot
	 * (`duplicate_language`), or it is past MAX_ABSTRACT_VARIANTS (`over_limit`). The publication itself is still committed. */
	abstract_skipped: AbstractSkip[];
	series_section_id: number | null;
	series_created: boolean | null;
	series_error: ReportIssue | null;
	author_section_ids: number[];
	author_errors: ReportIssue[];
	document_imported: boolean;
	document_error: ReportIssue | null;
}

/** Which publication, and which step of it, a failure's log line is of (log-only). */
function itemOf(publication: Record<string, unknown>, step: string): Record<string, string> {
	return { step, publication: String(publication.publicationIdentifier ?? '?') };
}

/** The publication's Series, found or created BEFORE its birth transaction (its own locked
 * transaction, findOrCreateSeries). Best-effort: a failure is reported, and the publication is
 * born without the link. */
async function resolveSeriesForPublication(
	context: CommitContext,
	publication: Record<string, unknown>,
	seriesCache: Map<string, ResolvedSeries>,
): Promise<{ series: ResolvedSeries | null; error: ReportIssue | null }> {
	const name = publication.seriesName;
	if (typeof name !== 'string' || name.trim() === '') return { series: null, error: null };
	try {
		return { series: await resolveSeriesCached(context, seriesCache, name.trim()), error: null };
	} catch (error) {
		return { series: null, error: errorBody(error, itemOf(publication, 'series')) };
	}
}

/** The publication's author names, trimmed-and-lowercased duplicates dropped, in source order
 * (SEC7-144: a repeated name is one Person lookup and one link). */
function uniqueAuthorNames(raw: unknown): string[] {
	const names = Array.isArray(raw) ? raw.filter((a): a is string => typeof a === 'string') : [];
	const unique = new Map<string, string>();
	for (const name of names) {
		const norm = name.trim().toLowerCase().replace(/\s+/g, ' ');
		if (norm !== '' && !unique.has(norm)) unique.set(norm, name);
	}
	return [...unique.values()];
}

/** The report of the authors past the Person-lookup cap: they stay in the record's name text and
 * are NOT linked - said in `author_errors`, never a silent cut (G2-R1-import-2). */
function unlinkedAuthorsError(count: number): ReportIssue[] {
	if (count <= MAX_AUTHORS_PER_PUBLICATION) return [];
	const details = { count, limit: MAX_AUTHORS_PER_PUBLICATION };
	return [errorBody(new DedaloError('tool.too_many_items', { details }))];
}

/** Each author's Person, found or created BEFORE the publication's birth transaction (each in its
 * own locked transaction, findOrCreatePerson). Best-effort per author: a failure is reported and
 * that author is left out of the link. At most MAX_AUTHORS_PER_PUBLICATION are looked up.
 * NULL = the operator pressed Stop before the last author was resolved: the list is not the
 * publication's, so the caller must not write the record at all (G2-R1-import-2). */
async function resolveAuthorsForPublication(
	context: CommitContext,
	authors: string[],
	personCache: Map<string, ResolvedPerson>,
): Promise<{ sectionIds: number[]; errors: ReportIssue[] } | null> {
	const sectionIds: number[] = [];
	const errors = unlinkedAuthorsError(authors.length);
	for (const author of authors.slice(0, MAX_AUTHORS_PER_PUBLICATION)) {
		// SEC7-144: honor cancellation inside per-publication author loop.
		if (context.signal?.aborted) return null;
		try {
			const { surname, givenName } = splitAuthorName(author);
			if (surname === '') continue;
			const resolved = await resolvePersonCached(context, personCache, surname, givenName);
			sectionIds.push(resolved.sectionId);
		} catch (error) {
			errors.push(errorBody(error, { step: 'author' }));
		}
	}
	return { sectionIds, errors };
}

/** A publication that already exists; its missing PDF is asked for once the batch is written. */
function skippedPublicationResult(
	publicationIdentifier: unknown,
	sectionId: number,
): CommitOnePublicationResult {
	return {
		publication_identifier: publicationIdentifier,
		section_tipo: T().publication,
		section_id: sectionId,
		error: null,
		skipped: true,
		fields_written: [],
		abstract_skipped: [],
		series_section_id: null,
		series_created: null,
		series_error: null,
		author_section_ids: [],
		author_errors: [],
		document_imported: false,
		document_error: null,
	};
}

/**
 * Creates an rsc205 record from one previewed publication, writes its fields, links its Series,
 * Authors and PDF URL, and imports the PDF document. Every write to the new record happens in ONE
 * birth transaction - nothing is written to it after that commits except the PDF media ingest -
 * so no curator edit can land in between and be replaced. The Series/Person find-or-create and the
 * PDF URL resolution (network) run BEFORE that transaction and are best-effort: a failure there is
 * reported in the result and the record is born without that link. Skips entirely (no create, no
 * field writes) when a record with the same Code was already imported, rather than risk
 * clobbering a cataloger's later edits.
 *
 * NULL = stopped before the birth transaction: no publication record exists and its Code is not
 * taken, so the next import commits it whole. (A Series/Person already resolved stays, as it does
 * when the birth rolls back.)
 */
async function commitOnePublication(
	context: CommitContext,
	publication: Record<string, unknown>,
	seriesCache: Map<string, ResolvedSeries>,
	personCache: Map<string, ResolvedPerson>,
): Promise<CommitOnePublicationResult | null> {
	const p = publication;
	const identifier =
		typeof p.publicationIdentifier === 'string' && p.publicationIdentifier !== ''
			? shortPublicationCode(
					p.publicationIdentifier,
					typeof p.landingPageUrl === 'string' ? p.landingPageUrl : null,
				)
			: null;

	if (identifier !== null) {
		const existingSectionId = await findExistingPublication(identifier, context);
		if (existingSectionId !== null) {
			return skippedPublicationResult(p.publicationIdentifier, existingSectionId);
		}
	}

	// The item WILL write (its Series/Person find-or-create, its birth): the batch's run is minted
	// now, outside any transaction, if no earlier item minted it.
	await context.ensureRun?.();

	const publicationTitle = typeof p.title === 'string' ? p.title : null;
	const authors = uniqueAuthorNames(p.authors);

	// Everything the links need is resolved BEFORE the birth transaction: the Series and Person
	// find-or-create run in their own locked transactions and return ids, and the PDF URL may need
	// a network fetch, which must never hold a transaction open. The links themselves are then
	// written INSIDE the birth transaction. They used to be written after it committed, a window in
	// which a curator's edit to the series / authorship / PDF URI links on
	// the fresh record would have been replaced. HONEST LIMIT: a Series/Person created here stays
	// when the birth transaction then rolls back or finds a concurrent duplicate - a well-formed
	// find-or-create record the next import reuses, never a half-written one.
	const seriesResolution = await resolveSeriesForPublication(context, p, seriesCache);
	const authorResolution = await resolveAuthorsForPublication(context, authors, personCache);
	if (authorResolution === null) return null;
	const pdfResolution = await pdfUrlForPublication(p);

	// One transaction for the record + its own fields and relations: a
	// writeField throw used to escape uncaught, and since the Code (the dedup
	// key) was written FIRST, the orphan it left behind made every later
	// re-import see "already imported" and skip a record with no title
	// forever (review item C1). A failed link write throws and rolls the
	// whole publication back (reported as the item's `error`), never a
	// half-linked record. Locked and RE-CHECKED under
	// the lock before creating: the FIRST check (above) ran before any lock was
	// held, so two concurrent commits of the same publication used to both
	// miss it and both create one (review item C4).
	const coreResult = await withTransaction(async () => {
		if (identifier !== null) {
			// The importers' claim (RCD-22), not a private key: a concurrent MARC21/Zotero
			// import of this identifier queues on the same lock (publication_claim.ts).
			await claimPublicationCode(identifier);
			const existing = await findExistingPublication(identifier, context);
			if (existing !== null) {
				return { created: false as const, sectionId: existing };
			}
		}

		const newSectionId = await createSectionRecord(T().publication, ...runBirth(context));
		const written: string[] = [];

		if (identifier !== null) {
			await writeField(newSectionId, T().publication, T().code, identifier, writerOf(context));
			written.push(T().code);
		}
		if (typeof p.title === 'string' && p.title.trim() !== '') {
			await writeField(newSectionId, T().publication, T().title, p.title, writerOf(context));
			written.push(T().title);
		}
		if (typeof p.pages === 'string' && p.pages.trim() !== '') {
			await writeField(newSectionId, T().publication, T().pages, p.pages, writerOf(context));
			written.push(T().pages);
		}
		// rsc221 is a component_text_area (stores HTML) - Cheerio's own .text() decodes entities, so
		// writing the plain text straight in makes e.g. "p < 0.05 &" invalid markup the moment the
		// record is opened (review item: "Abstract written as plain text into an HTML component").
		// textAsParagraph is the same escape+wrap every other HTML-component writer in this codebase
		// uses (import_code_lookup.ts), so a later lookup narrows against identical bytes.
		//
		// Each language variant goes into ITS OWN data-lang slot (review item: "Abstract language"),
		// planned against the install's declared data languages (planAbstractLangs): a variant in a
		// language the install lacks, or a second variant for an already-taken slot, is SKIPPED and
		// reported in `abstract_skipped` - never written (save_component would refuse it and roll
		// this whole publication back), never a silent last-wins overwrite.
		const abstractPlan = abstractPlanOf(p);
		let abstractWritten = false;
		for (const variant of abstractPlan.writes) {
			await writeField(
				newSectionId,
				T().publication,
				T().abstract,
				textAsParagraph(variant.text),
				writerOf(context),
				variant.lang,
			);
			abstractWritten = true;
		}
		if (abstractWritten) written.push(T().abstract);
		for (const [tipo, value] of [
			[T().publisher, p.publisher],
			[T().seriesNumber, p.seriesNumber],
			[T().issueNumber, p.issueNumber],
		] as const) {
			if (typeof value !== 'string' || value.trim() === '') continue;
			await writeField(newSectionId, T().publication, tipo, value, writerOf(context));
			written.push(tipo);
		}
		if (typeof p.landingPageUrl === 'string' && p.landingPageUrl.trim() !== '') {
			await writeIriField(
				newSectionId,
				T().publication,
				T().url,
				p.landingPageUrl,
				publicationTitle,
				writerOf(context),
			);
			written.push(T().url);
		}
		if (authors.length > 0) {
			await writeField(
				newSectionId,
				T().publication,
				T().personalName,
				authors.join('; '),
				writerOf(context),
			);
			written.push(T().personalName);
		}
		const parsedDate =
			typeof p.publicationDate === 'string' ? parseDcDate(p.publicationDate) : null;
		if (parsedDate !== null) {
			await writeDateField(
				newSectionId,
				T().publication,
				T().publicationDate,
				parsedDate,
				writerOf(context),
			);
			written.push(T().publicationDate);
		}
		const types = Array.isArray(p.types)
			? p.types.filter((t): t is string => typeof t === 'string')
			: [];
		if (types.includes('info:eu-repo/semantics/article')) {
			await linkFixedTerm(
				context,
				newSectionId,
				T().typologyRelation,
				T().typologySection,
				ARTICLE_TYPOLOGY_SECTION_ID,
			);
			written.push(T().typologyRelation);
		}
		if (typeof p.issn === 'string' && p.issn.trim() !== '') {
			await writeField(
				newSectionId,
				T().publication,
				T().standardNumber,
				p.issn,
				writerOf(context),
			);
			written.push(T().standardNumber);
			await linkFixedTerm(
				context,
				newSectionId,
				T().standardNumberTypeRelation,
				T().standardNumberTypeSection,
				ISSN_TYPE_SECTION_ID,
			);
			written.push(T().standardNumberTypeRelation);
		}
		if (seriesResolution.series !== null) {
			await linkSeries(context, newSectionId, seriesResolution.series.sectionId);
			written.push(T().seriesRelation);
		}
		if (authorResolution.sectionIds.length > 0) {
			await linkAuthors(context, newSectionId, authorResolution.sectionIds);
			written.push(T().authorship);
		}
		if (pdfResolution.url !== null) {
			// Written even when the byte download later fails: the URL is what the source states.
			await writeIriField(
				newSectionId,
				T().publication,
				T().pdfUri,
				pdfResolution.url,
				publicationTitle,
				writerOf(context),
			);
			written.push(T().pdfUri);
		}
		return {
			created: true as const,
			sectionId: newSectionId,
			fieldsWritten: written,
			abstractSkipped: abstractPlan.skipped,
		};
	});

	if (!coreResult.created) {
		return skippedPublicationResult(p.publicationIdentifier, coreResult.sectionId);
	}
	const { sectionId, fieldsWritten, abstractSkipped } = coreResult;

	// The ONLY post-commit step: the PDF media ingest writes files a rollback could not undo.
	const document = await documentOutcome(context, pdfResolution, sectionId);

	return {
		publication_identifier: p.publicationIdentifier,
		section_tipo: T().publication,
		section_id: sectionId,
		error: null,
		skipped: false,
		fields_written: fieldsWritten,
		abstract_skipped: [...abstractSkipped],
		series_section_id: seriesResolution.series?.sectionId ?? null,
		series_created: seriesResolution.series?.created ?? null,
		series_error: seriesResolution.error,
		author_section_ids: authorResolution.sectionIds,
		author_errors: authorResolution.errors,
		...document,
	};
}

/**
 * Commits a curated batch of publications from the review screen. Runs as a background job - a
 * full-journal batch (hundreds of records, each a create + several field writes + author/series
 * resolution) is easily minutes. Progress is published per publication.
 */
async function commitPublications(context: CommitContext): Promise<ToolResponse> {
	const publications = context.options.publications;
	if (!Array.isArray(publications) || publications.length === 0) {
		throw new DedaloError('request.invalid_options', {
			message:
				'commit_publications requires a non-empty "publications" array (from preview_url, minus any excluded).',
			publicMessage: 'No publications to import — run Preview first, then keep at least one.',
		});
	}
	if (publications.length > MAX_PUBLICATIONS) {
		throw new DedaloError('request.invalid_options', {
			message: `commit_publications received ${publications.length} publications, over the ${MAX_PUBLICATIONS} cap.`,
			publicMessage: `Too many publications in one batch (${publications.length} > ${MAX_PUBLICATIONS}). Split the import into smaller batches.`,
		});
	}

	const seriesCache = new Map<string, ResolvedSeries>();
	const personCache = new Map<string, ResolvedPerson>();
	const results: CommitOnePublicationResult[] = [];
	const existing: { publication: Record<string, unknown>; result: CommitOnePublicationResult }[] =
		[];
	let counter = 0;
	let stopped = false;
	// RCX-146: the batch is ONE bulk run — every create / save of every publication (and its
	// series / authors) carries its id, so the run can be listed and reverted as a whole. Minted at
	// the batch's FIRST write (W5 review #13): a re-commit of publications already imported
	// writes nothing and leaves no empty dd800 behind (bulk_process_id null).
	const run: CommitContext = {
		...context,
		bulkProcessId: null,
		pdfBudget: { count: 0, bytes: 0 },
	};
	await withRunMintedOnFirstWrite(
		() =>
			createBulkProcessRecord(T().publication, context.userId, {
				bulkLabel: `Bibliography acquisition: ${publications.length} publication(s)`,
			}),
		async (firstWrite) => {
			run.ensureRun = async () => {
				run.bulkProcessId = await firstWrite.ensure();
			};
			for (const publication of publications) {
				// Checked at the loop boundary, same idiom as tool_import_files: a publication is committed
				// whole or not at all (C1's own transaction already guarantees that per record), so stopping
				// HERE never leaves a half-written record - it just leaves the REST of the batch uncommitted,
				// reported back as a partial summary rather than running to completion regardless of Stop.
				// No time limit of its own (owner decision 2026-12-23, reversing SEC7-145): a whole batch
				// of MAX_PUBLICATIONS runs to its end, at the pace its journal asks for.
				stopped = context.signal?.aborted === true;
				if (stopped) break;
				if (publication === null || typeof publication !== 'object') continue;
				counter += 1;
				const p = publication as Record<string, unknown>;
				context.publishProgress?.({
					msg: `Creating record for "${typeof p.title === 'string' ? p.title : `publication ${counter}`}"`,
					counter,
					total: publications.length,
				});
				// Never narrow scope silently: a commitOnePublication throw (e.g. its own
				// transaction rolling back) must not abort the rest of the batch, or
				// every publication already committed goes unreported and gets
				// duplicated on retry (review item C1).
				try {
					const result = await commitOnePublication(run, p, seriesCache, personCache);
					if (result === null) {
						// Stopped inside this publication, before it was written.
						stopped = true;
						break;
					}
					results.push(result);
					if (result.skipped) existing.push({ publication: p, result });
				} catch (error) {
					results.push({
						publication_identifier: p.publicationIdentifier,
						section_tipo: T().publication,
						section_id: null,
						error: errorBody(error, itemOf(p, 'publication')),
						skipped: false,
						fields_written: [],
						abstract_skipped: [],
						series_section_id: null,
						series_created: null,
						series_error: null,
						author_section_ids: [],
						author_errors: [],
						document_imported: false,
						document_error: null,
					});
				}
			}
			// The PDFs still missing from publications imported earlier: LAST, so that asking their
			// sites again never spends the time the not yet imported ones need.
			for (const { publication, result } of existing) {
				const ended = stopped || context.signal?.aborted === true;
				Object.assign(
					result,
					await missingDocument(run, publication, result.section_id as number, ended),
				);
			}
		},
	);

	return ok(
		{
			results,
			stopped,
			publications_total: publications.length,
			bulk_process_id: run.bulkProcessId ?? null,
		},
		{ requestId: toolRequestId(context) },
	);
}

export const tool: ToolServerModule = {
	name: 'tool_bibliography_acquisition',
	reasonKeys: REASON_KEYS,
	apiActions: {
		// 'targets' (not 'section'): previewUrl's own `options.section_tipo`, if the client sends
		// one at all, is NEVER what actually gets touched - the handler always fetches/parses
		// against rsc205. A 'section' gate reading the client's OWN field let any user who can read
		// ANY section start a live outbound fetch (review item: "preview actions are gated on any
		// section"), since nothing stopped them sending an unrelated but readable section_tipo.
		preview_url: {
			permission: 'targets',
			minLevel: 1,
			targets: () => [{ section_tipo: T().publication }],
			handler: previewUrl,
		},
		// Same gate - no network request (parses HTML/XML the operator already fetched), but still
		// never gated on a client-sent section_tipo for the same reason as preview_url.
		preview_html: {
			permission: 'targets',
			minLevel: 1,
			targets: () => [{ section_tipo: T().publication }],
			handler: previewHtml,
		},
		// 'targets' (not 'section'): the handler always writes rsc205/rsc197/
		// rsc212 regardless of what options.section_tipo says, so the gate must
		// name those fixed targets rather than trust the client's value. Each
		// (section, component) PAIR is named too, not just the bare section - a
		// section grant is not authority over a component the profile denies
		// (review item B1), so e.g. a profile allowed to edit rsc205 but denied
		// rsc209 (the PDF) or rsc139 (Authorship) must not be able to have this
		// tool write them anyway.
		commit_publications: {
			permission: 'targets',
			minLevel: 2,
			targets: () => [
				{ section_tipo: T().publication },
				{ section_tipo: T().publication, tipo: T().code },
				{ section_tipo: T().publication, tipo: T().title },
				{ section_tipo: T().publication, tipo: T().pages },
				{ section_tipo: T().publication, tipo: T().abstract },
				{ section_tipo: T().publication, tipo: T().publisher },
				{ section_tipo: T().publication, tipo: T().seriesNumber },
				{ section_tipo: T().publication, tipo: T().issueNumber },
				{ section_tipo: T().publication, tipo: T().url },
				{ section_tipo: T().publication, tipo: T().personalName },
				{ section_tipo: T().publication, tipo: T().publicationDate },
				{ section_tipo: T().publication, tipo: T().typologyRelation },
				{ section_tipo: T().publication, tipo: T().standardNumber },
				{ section_tipo: T().publication, tipo: T().standardNumberTypeRelation },
				{ section_tipo: T().publication, tipo: T().seriesRelation },
				{ section_tipo: T().publication, tipo: T().authorship },
				{ section_tipo: T().publication, tipo: T().pdfUri },
				{ section_tipo: T().publication, tipo: T().document },
				{ section_tipo: T().peopleSection },
				{ section_tipo: T().peopleSection, tipo: T().personSurname },
				{ section_tipo: T().peopleSection, tipo: T().personGivenName },
				{ section_tipo: T().seriesSection },
				{ section_tipo: T().seriesSection, tipo: T().seriesName },
			],
			handler: commitPublications,
		},
	},
	backgroundRunnable: ['preview_url', 'commit_publications'],
	// preview_url scrapes the journal's OAI-PMH endpoint; commit_publications
	// stores PDFs, so it spends the media budget (PERF-11 lane declaration).
	backgroundLanes: { preview_url: 'maintenance', commit_publications: 'media' },
	// rsc3 covered too in case the resolved/real tipo is what reaches isAvailable instead of rsc205.
	isAvailable: (availabilityContext) =>
		availabilityContext.sectionTipo === T().publication ||
		availabilityContext.sectionTipo === 'rsc3',
};
