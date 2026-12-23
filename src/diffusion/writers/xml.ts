/**
 * XML writer — the 'xml' DiffusionWriter (DIFFUSION_SPEC §4.3 "rdf / xml:
 * one deterministic file per record; close() does type-aware merge + ZIP,
 * all temp+rename"). PHP oracle: diffusion/class.diffusion_xml.php
 * (DOMDocument render_dom + write_file); merge grammar: old engine
 * diffusion/api/v1/lib/rdf_file_utils.ts merge_xml_parts (:96-121).
 *
 * Layout — IDENTICAL to the delete-side grammar so publish and unpublish
 * stay in lockstep (diffusion_delete.ts resolvePublishedFilePath :367-369;
 * PHP get_record_file_path class.diffusion_xml.php:565-566):
 *
 *   <root>/xml/<serviceName>/<section_tipo>_<section_id>.xml
 *
 * Document shape (PHP render_dom: DOMDocument('1.0','UTF-8') with
 * formatOutput pretty-print = 2-space indent; root node = the diffusion
 * root's ontology label, fields = child elements named by their labels,
 * translatable values = per-lang alpha2 child elements — class.diffusion_xml
 * .php resolve_langs :1164-1226 "<title><en>My title</en><es>Mi título</es>
 * </title>"; real v6-published fixture media_mib/xml/numisdata5_5777_*.xml
 * shows the same declaration + 2-space nesting):
 *
 *   <?xml version="1.0" encoding="UTF-8"?>
 *   <publication_bulletin>
 *     <title>
 *       <en>My title</en>
 *       <es>Mi título</es>
 *     </title>
 *   </publication_bulletin>
 *
 * Element names pass through sanitizeXmlNodeName — the VERBATIM port of PHP
 * sanitize_xml_node_name (:1245-1268; invalid chars → '_', digit/period
 * start → '_' prefix, reserved 'xml' prefix → 'x' prefix). The tabular ride:
 * this writer consumes ProjectedRows like csv/json/markdown — lang-null rows
 * render the value inline in the field element (PHP single-nolan-lang
 * inline case :1176-1179); lang-coded rows render per-lang children. Null
 * columns are omitted entirely; empty strings render empty elements (PHP
 * createElement without a text child).
 *
 * Ledgered divergences (deliberate, determinism):
 * - NO wall-clock: consolidated artifacts are `diffusion_xml_merged.xml` /
 *   `diffusion_xml.zip` (old engine stamped `_<date>` tags — dropped like
 *   the markdown writer's zip; who/when live in the dd1758 activity log).
 * - removeRecords unlinks the canonical file only — the TS delete-side
 *   grammar (diffusion_delete.ts has no xml legacy-variant branch; PHP
 *   delete_record_file additionally globbed pre-v7 timestamped names).
 *   Publish/delete stay in lockstep with diffusion_delete.ts, the single
 *   source of truth on this side.
 */

import { existsSync, statSync } from 'node:fs';
import { isRegexWhitespace } from '../../config/linear_text.ts';
import { XML_MERGED_NAME, XML_ZIP_NAME } from '../../core/diffusion_bridge/published_files.ts';
import { ownAlpha2FromCode } from '../../core/resolve/lang_names.ts';
import type { PublicationPlan, SectionPlan } from '../plan/types.ts';
import type { ProjectedRow } from '../project/lang_ladder.ts';
import {
	atomicWriteFile,
	createZip,
	ensurePublishedDir,
	formatTargetDir,
	manifestPaths,
	planColumnNames,
	readManifestPart,
	recordFileName,
	removePerRecordFiles,
	sweepStaleTemps,
	WriterRunLog,
	withTrailingPath,
} from './files.ts';
import {
	CONSOLIDATED_MERGED_PREFIX,
	CONSOLIDATED_ZIP_PREFIX,
	escapeXmlText,
	requireFilesTarget,
	StreamedMergeOutput,
	withdrawConsolidated,
} from './rdf.ts';
import type {
	ArtifactEvent,
	DiffusionWriter,
	ManifestEntry,
	WriteBatchResult,
	WriterCloseContext,
	WriterContinuity,
	WriterOpenContext,
	WriterRunSummary,
	WriterSession,
} from './types.ts';

/**
 * Ensure a label is a legal XML element name — VERBATIM port of PHP
 * sanitize_xml_node_name (class.diffusion_xml.php:1245-1268): strip invalid
 * chars to '_', force a letter/underscore start, guard the reserved 'xml'
 * prefix. Empty input sanitizes to '_' (PHP would skip the node; the tabular
 * plan never emits empty labels — compile validates them).
 */
export function sanitizeXmlNodeName(name: string): string {
	// 1. keep letters, digits, hyphens, underscores and periods only
	let sanitized = name.replace(/[^a-zA-Z0-9_\-.]/g, '_');
	// 2. XML names must start with a letter or underscore
	if (!/^[a-zA-Z_]/.test(sanitized)) {
		sanitized = `_${sanitized}`;
	}
	// 3. reserved 'xml' prefix (case-insensitive) → prepend 'x'
	if (/^xml/i.test(sanitized)) {
		sanitized = `x${sanitized}`;
	}
	return sanitized;
}

/**
 * Render one record (all langs of one section_id) as a standalone XML
 * document — see the module doc-comment for the PHP-anchored shape.
 */
export function renderXmlRecord(section: SectionPlan, rows: ProjectedRow[]): string {
	const rootName = sanitizeXmlNodeName(section.tableName);
	const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', `<${rootName}>`];

	for (const columnName of planColumnNames(section)) {
		const fieldName = sanitizeXmlNodeName(columnName);
		// null columns omitted: skip the element when NO row carries a value
		const valuedRows = rows.filter((row) => (row.columns[columnName] ?? null) !== null);
		if (valuedRows.length === 0) continue;

		const inline = valuedRows.length === 1 && valuedRows[0]?.lang === null;
		if (inline) {
			// nolan single value → inline text (PHP resolve_langs :1176-1179)
			const value = valuedRows[0]?.columns[columnName] ?? '';
			lines.push(
				value === ''
					? `  <${fieldName}/>`
					: `  <${fieldName}>${escapeXmlText(value)}</${fieldName}>`,
			);
			continue;
		}
		// translatable → one child per lang (PHP :1211-1222), named by langElementName
		lines.push(`  <${fieldName}>`);
		for (const row of valuedRows) {
			const value = row.columns[columnName] as string;
			const langName = sanitizeXmlNodeName(row.lang === null ? 'nolan' : langElementName(row.lang));
			lines.push(
				value === ''
					? `    <${langName}/>`
					: `    <${langName}>${escapeXmlText(value)}</${langName}>`,
			);
		}
		lines.push(`  </${fieldName}>`);
	}

	lines.push(`</${rootName}>`);
	return `${lines.join('\n')}\n`;
}

/**
 * The element name of a per-language child: the ISO 639-1 code from the engine's one map
 * (lang_names.ts), else the FULL Dédalo code. A code is never shortened by cutting it — `lg-arg`
 * became `ar` (Arabic), `lg-est` a second `es` (RDA-465) — and a two-letter name belongs to ONE
 * language: a variety sharing it (lg-vlca with lg-cat) keeps its full code, so no two languages of a
 * document ever answer to the same element.
 */
function langElementName(lang: string): string {
	return ownAlpha2FromCode(lang) ?? lang;
}

/** Can `char` start an element name (`[A-Za-z_]`)? */
function isNameStart(char: string): boolean {
	return char === '_' || (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z');
}

/** Can `char` continue an element name (`[\w:.-]`, ASCII `\w`)? */
function isNameChar(char: string): boolean {
	return (
		isNameStart(char) ||
		(char >= '0' && char <= '9') ||
		char === ':' ||
		char === '.' ||
		char === '-'
	);
}

/**
 * The element opening at `open` (a `<`): `<([A-Za-z_][\w:.-]*)([^>]*)>` there.
 * The name run is maximal — a shorter one only hands name characters to
 * `[^>]*`, which then needs the same `>` — and the attributes run to the first
 * `>`. One walk, no backtracking.
 */
function elementAt(text: string, open: number): { name: string; attrs: string } | null {
	if (text.charAt(open) !== '<' || !isNameStart(text.charAt(open + 1))) return null;
	let nameEnd = open + 2;
	while (nameEnd < text.length && isNameChar(text.charAt(nameEnd))) nameEnd += 1;
	const close = text.indexOf('>', nameEnd);
	if (close === -1) return null;
	return { name: text.slice(open + 1, nameEnd), attrs: text.slice(nameEnd, close) };
}

/** The element after whitespace from `from` (`\s*<name attrs>`), or null. */
function elementAfterWhitespace(
	text: string,
	from: number,
): { name: string; attrs: string } | null {
	let index = from;
	while (index < text.length && isRegexWhitespace(text.charAt(index))) index += 1;
	return elementAt(text, index);
}

/**
 * The root element of an xml part: the retired
 * `match(/<\?xml[^>]*\?>\s*<([A-Za-z_][\w:.-]*)([^>]*)>/) ?? match(/^\s*<([A-Za-z_][\w:.-]*)([^>]*)>/)`,
 * captures included, linear (W3 ReDoS lint, G2 class: the `[\w:.-]*([^>]*)`
 * overlap was quadratic on a long unclosed name). Leftmost semantics kept:
 * every `<?xml` is a candidate in order; its declaration ends at the FIRST
 * `>` after it, which must follow a `?`. Candidates sharing that `>` share the
 * element after it, so the walk after one `>` runs once.
 */
export function xmlRootElement(text: string): { name: string; attrs: string } | null {
	let lastDeclarationEnd = -1;
	for (let open = text.indexOf('<?xml'); open !== -1; open = text.indexOf('<?xml', open + 1)) {
		// The first `>` is shared by every candidate before it: never re-scanned.
		if (lastDeclarationEnd >= open + 5) continue;
		const declarationEnd = text.indexOf('>', open + 5);
		if (declarationEnd === -1) break;
		lastDeclarationEnd = declarationEnd;
		if (declarationEnd - 1 < open + 5 || text.charAt(declarationEnd - 1) !== '?') continue;
		const element = elementAfterWhitespace(text, declarationEnd + 1);
		if (element !== null) return element;
	}
	return elementAfterWhitespace(text, 0);
}

/**
 * The xml part's inner block under `rootName`; a part with no such root is
 * included WHOLE — trimmed and WITHOUT its XML declaration (RCX-198): a run
 * spanning two sections (objects + the persons they link) merges each
 * person document as an element under the first root, and its own
 * `<?xml …?>` there made the merged feed ill-formed (a declaration is legal
 * only at the very start of a document). Same bytes as the old engine for
 * every part without a declaration.
 *
 * "Such a root" is the part's DOCUMENT ELEMENT by NAME (RCZ-180): the old
 * substring search found `<coins` anywhere, so a later section's record
 * whose FIELD is named like the primary table (a type's `coins` column)
 * collapsed to that field's inner text — content silently lost from a feed
 * that stays well-formed. Now the part's own first element must be exactly
 * `rootName` (the name ends at whitespace, `>` or `/`) and the part must end
 * with its close tag; anything else nests whole.
 */
function xmlInnerBlock(part: string, rootName: string): string {
	const body = withoutXmlDeclaration(part.trim());
	if (!isDocumentElement(body, rootName)) return body;
	const openEnd = body.indexOf('>');
	const close = body.length - `</${rootName}>`.length;
	if (openEnd === -1 || close <= openEnd) return body;
	return body.slice(openEnd + 1, close).trim();
}

/** Whether `body` (no declaration, trimmed) is ONE `rootName` element: its opening name exact, its close last. */
function isDocumentElement(body: string, rootName: string): boolean {
	if (!body.startsWith(`<${rootName}`) || !body.endsWith(`</${rootName}>`)) return false;
	const after = body.charAt(rootName.length + 1);
	return after === '>' || after === '/' || isRegexWhitespace(after);
}

/** `text` minus a leading `<?xml …?>` declaration (and the whitespace after it). */
function withoutXmlDeclaration(text: string): string {
	if (!text.startsWith('<?xml')) return text;
	const end = text.indexOf('?>');
	return end === -1 ? text : text.slice(end + 2).trimStart();
}

/**
 * Generic XML consolidation, STREAMED (PERF-2/DIFF-4) — the old engine's
 * merge_xml_parts (rdf_file_utils.ts:96-121), byte for byte (the frozen
 * in-memory port is test/helpers/merge_oracle.ts; gate:
 * diffusion_rdfxml_writers "streamed merge == frozen oracle"): root element
 * (name + attrs) from the FIRST non-empty part, every part's root-children
 * joined by a blank line under it. When the first part has no root, the parts
 * are joined by a newline (old-engine behaviour); a later part without the
 * root is included trimmed, its own declaration dropped (RCX-198 — a second
 * section's record documents nest as elements; the old engine kept the
 * declaration and the feed was not well-formed). "The root" is the part's
 * document element by name (RCZ-180 — the old engine's substring search
 * unwrapped a later record at a FIELD named like the root, so the merge is no
 * longer the frozen oracle's bytes for such a part). A single part is written untouched. Parts are read
 * one at a time; memory is bounded by the two largest. Returns how many
 * non-empty parts were merged (zero ⇒ nothing written).
 */
export async function writeMergedXml(
	paths: AsyncIterable<string>,
	outPath: string,
	onMissing: (path: string) => void = () => {},
): Promise<{ parts: number }> {
	const output = new StreamedMergeOutput(outPath);
	let first: string | null = null;
	let root: { name: string; attrs: string } | null = null;
	let parts = 0;
	let blocks = 0;
	const writeBlock = async (block: string): Promise<void> => {
		if (block.length === 0) return;
		await output.write(blocks > 0 ? `\n\n${block}` : block);
		blocks++;
	};
	try {
		for await (const path of paths) {
			const part = readManifestPart(path);
			if (part === null) {
				onMissing(path); // gone since the manifest pass saw it: a line, not a crash
				continue;
			}
			if (part.trim().length === 0) continue;
			parts++;
			if (first === null) {
				first = part; // held back: alone, it is the result verbatim
				continue;
			}
			if (parts === 2) {
				const rootMatch = xmlRootElement(first);
				if (rootMatch) {
					root = rootMatch;
					await output.write(
						`<?xml version="1.0" encoding="utf-8"?>\n<${root.name}${root.attrs}>\n\n`,
					);
					await writeBlock(xmlInnerBlock(first, root.name));
				} else {
					await output.write(first);
				}
			}
			if (root === null) await output.write(`\n${part}`);
			else await writeBlock(xmlInnerBlock(part, root.name));
		}
		if (parts === 1) await output.write(first as string);
		else if (root !== null) await output.write(`\n\n</${root.name}>\n`);
		await output.commit();
		return { parts };
	} catch (error) {
		await output.discard();
		throw error;
	}
}

class XmlWriterSession implements WriterSession {
	private readonly serviceName: string;
	private readonly targetDir: string;
	private readonly sections: Map<string, SectionPlan>;
	private readonly log: WriterRunLog;
	private schemaEnsured = false;

	constructor(plan: PublicationPlan, context?: WriterOpenContext) {
		this.serviceName = requireFilesTarget('xml', plan);
		this.targetDir = formatTargetDir('xml', this.serviceName);
		this.sections = new Map(plan.sections.map((section) => [section.sectionTipo, section]));
		this.log = new WriterRunLog(
			plan.sections.map((section) => section.tableName),
			context,
		);
	}

	get continuity(): WriterContinuity {
		return this.log.continuity;
	}

	/**
	 * Per-record file path — the EXACT delete-side grammar
	 * (diffusion_delete.ts:367-369 `${sectionTipo}_${sectionId}.xml`; PHP
	 * class.diffusion_xml.php:565).
	 */
	private recordPath(section: SectionPlan, sectionId: number | string): string {
		return `${this.targetDir}/${recordFileName(section.sectionTipo, sectionId, 'xml')}`;
	}

	/** File-target "schema" = the run directory exists (no DDL). */
	async ensureSchema(): Promise<void> {
		ensurePublishedDir(this.targetDir);
		this.schemaEnsured = true;
	}

	/**
	 * Group the batch's rows per section_id (the projection emits every lang
	 * of a record together) and land ONE deterministic .xml per record, each
	 * via its own temp+rename.
	 */
	async writeRows(section: SectionPlan, rows: ProjectedRow[]): Promise<WriteBatchResult> {
		if (rows.length === 0) return { written: 0, deleted: 0 };
		if (!this.schemaEnsured) {
			throw new Error(
				`xml writer: writeRows('${section.tableName}') before ensureSchema() — the run directory is created there`,
			);
		}
		const grouped = new Map<string, { sectionId: number | string; rows: ProjectedRow[] }>();
		for (const row of rows) {
			const key = String(row.sectionId);
			let group = grouped.get(key);
			if (group === undefined) {
				group = { sectionId: row.sectionId, rows: [] };
				grouped.set(key, group);
			}
			group.rows.push(row);
		}
		for (const group of grouped.values()) {
			atomicWriteFile(
				this.recordPath(section, group.sectionId),
				renderXmlRecord(section, group.rows),
				this.log.barrier,
			);
			this.log.note('wrote', section.sectionTipo, group.sectionId);
		}
		const counters = this.log.countersFor(section.tableName);
		counters.records_affected += grouped.size;
		counters.records_count += rows.length;
		return { written: rows.length, deleted: 0 };
	}

	/**
	 * Withdraw the per-record files (files.ts removePerRecordFiles — the delete
	 * door's rule: consolidated set first; a failure answers `unconfirmed`).
	 * Missing file = idempotent success with zero deletions.
	 */
	async removeRecords(
		section: SectionPlan,
		sectionIds: (number | string)[],
	): Promise<WriteBatchResult> {
		return removePerRecordFiles(this.log, {
			type: 'xml',
			section,
			sectionIds,
			pathOf: (sectionId) => this.recordPath(section, sectionId),
		});
	}

	/** The records whose per-record FILE stands — a regular file, never whatever else holds the name (WriterSession.holds). */
	async holds(section: SectionPlan, sectionIds: (number | string)[]): Promise<(number | string)[]> {
		return sectionIds.filter(
			(sectionId) =>
				statSync(this.recordPath(section, sectionId), { throwIfNoEntry: false })?.isFile() === true,
		);
	}

	/** C49: the held-back records whose previous file still stands join the manifest (WriterSession.keepPublished). */
	async keepPublished(
		section: SectionPlan,
		sectionIds: (number | string)[],
	): Promise<(number | string)[]> {
		const kept: (number | string)[] = [];
		for (const sectionId of sectionIds) {
			if (!existsSync(this.recordPath(section, sectionId))) continue;
			this.log.note('wrote', section.sectionTipo, sectionId);
			kept.push(sectionId);
		}
		return kept;
	}

	takeArtifacts(): ArtifactEvent[] {
		return this.log.take();
	}

	/**
	 * THE DURABILITY BARRIER (WriterRunLog.checkpoint): every record file of the
	 * batch was fsynced before its rename (atomicWriteFile); the directory —
	 * the renames and unlinks — is fsynced here, before the runner commits the
	 * batch's events to the run ledger. The state is the counters.
	 */
	async checkpoint(): Promise<unknown> {
		return this.log.checkpoint();
	}

	runSummary(): WriterRunSummary {
		return this.log.summary();
	}

	/**
	 * Consolidate the RUN: merge every per-record document of the run's
	 * manifest under the first document's root (writeMergedXml, streamed), then
	 * ZIP the per-record files + the merged document (old engine
	 * index.ts:543-563) — two manifest passes, everything temp+rename, memory
	 * bounded. Consolidated paths ride the summary as prefixed zero-count table
	 * entries — see rdf.ts CONSOLIDATED_MERGED_PREFIX for the runner mapping.
	 */
	async close(context?: WriterCloseContext): Promise<WriterRunSummary> {
		const run = this.log.closeContext(context);
		await sweepStaleTemps(this.targetDir, run);
		const pathOf = (entry: ManifestEntry): string | null => {
			const section = this.sections.get(entry.sectionTipo);
			return section === undefined ? null : this.recordPath(section, entry.sectionId);
		};
		const consolidated: WriterRunSummary['tables'] = [];
		const mergedPath = `${this.targetDir}/${XML_MERGED_NAME}`;
		const missing = (path: string): void => {
			// SEC7-075: emit basename only — never leak absolute server filesystem paths.
			const name = path.split('/').pop() ?? path;
			this.log.errors.add(`xml close: published file missing, left out of the archive: ${name}`);
		};
		const { parts } = await writeMergedXml(
			manifestPaths(run, pathOf, missing),
			mergedPath,
			missing,
		);
		if (parts > 0) {
			// The zip pass reports what the merge pass could not see: a record
			// file removed between the two (the merged document then names a
			// record the archive omits — the line says so). The engine's
			// files-unlink door cannot do it (it takes this close's fence, WC R2
			// closed); a hand outside the engine can.
			await createZip(
				withTrailingPath(manifestPaths(run, pathOf, missing), mergedPath),
				`${this.targetDir}/${XML_ZIP_NAME}`,
				{ onMissing: missing },
			);
			const relativeDir = `/xml/${this.serviceName}`;
			consolidated.push(
				{
					table_name: `${CONSOLIDATED_MERGED_PREFIX}${relativeDir}/${XML_MERGED_NAME}`,
					records_affected: 0,
					records_count: 0,
				},
				{
					table_name: `${CONSOLIDATED_ZIP_PREFIX}${relativeDir}/${XML_ZIP_NAME}`,
					records_affected: 0,
					records_count: 0,
				},
			);
		} else {
			// Nothing to consolidate: the previous run's merged document and zip
			// still hold the records this run withdrew — gone, never reported.
			withdrawConsolidated(this.targetDir, [XML_MERGED_NAME, XML_ZIP_NAME]);
		}
		return this.log.summary(consolidated);
	}

	/**
	 * Per-record files land via their own temp+rename (atomicWriteFile cleans
	 * its temp on failure) and stay finalized — the PHP per-record save
	 * posture; consolidation temps clean themselves (writeMergedXml,
	 * createZip). NOTHING is swept here: abort may run unfenced, and a `.tmp-*`
	 * in the shared directory may be another session's in-flight write (DIFF-2).
	 * A crashed holder's leftovers are swept by the next FENCED close
	 * (sweepStaleTemps).
	 */
	async abort(): Promise<void> {
		// no-op by design
	}
}

/** The 'xml' format writer (registry entry). */
export const xmlWriter: DiffusionWriter = {
	format: 'xml',
	async open(plan: PublicationPlan, context?: WriterOpenContext): Promise<WriterSession> {
		return new XmlWriterSession(plan, context);
	},
};

/** Reached by the gates only (engineering/CONVENTIONS.md §3). */
export const __test = { langElementName };
