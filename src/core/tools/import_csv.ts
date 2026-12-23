/**
 * CSV import PLANNER (PHP tool_import_dedalo_csv::import_dedalo_csv_file, the
 * read half). Parses a CSV and, against a resolved column map, produces a
 * per-record PLAN of conformed component values.
 *
 * The plan is DB-free apart from the conform facets' own ontology lookups, so
 * the row→column→conform mapping is testable without a write, and the executor
 * (import_csv_execute.ts) is a pure "apply the plan" step.
 *
 * The import door never holds a whole file's plan (RCY-018): `csvPlanSource`
 * plans it one chunk of rows at a time (CSV_PLAN_CHUNK_CELLS), yielding the
 * event loop between chunks, and blank rows are never planned.
 */

import { config } from '../../config/config.ts';
import { INT4_MAX } from '../concepts/section_id.ts';
import { DedaloError } from '../errors/index.ts';
import {
	chargeImport,
	type ImportCeiling,
	type ImportCeilingLimits,
	importCeilingLimits,
	openImportCeiling,
	weighJsonArray,
} from './import_ceiling.ts';
import {
	type ConformResult,
	conformImportData,
	conformReplacement,
	unwrapDedaloData,
} from './import_data.ts';
import { cutText, REPORT_DATA_MAX_CHARS } from './run_report.ts';

/**
 * PHP's `trim()` charlist — " \t\n\r\0\x0B" — NOT JavaScript's String.trim().
 *
 * WHY THE DIFFERENCE MATTERS (DATA-04 class): JS trims every Unicode space, so a
 * heritage value stored as U+00A0 followed by "Alfonso" (NBSP, what a paste out of Word
 * produces) or one carrying a stray U+FEFF loses that character silently. The
 * frozen reader trimmed exactly these six ASCII characters and nothing else.
 *
 * SECOND IMPLEMENTATION OF ONE LAW, ON PURPOSE — and it cannot be shared today.
 * `src/diffusion/parsers/php_string.ts` exports the same function with the same
 * charlist, but importing it here would be a NEW non-facade core -> diffusion
 * edge, which `test/unit/boundary_seam_tripwire.test.ts` refuses (the direction
 * is diffusion -> core, and only the `src/diffusion/api/` facade may grow). The
 * durable fix is the `src/core/db/sql_identifier.ts` precedent: MOVE the leaf
 * module into core and let diffusion import it downhill — a change to four files
 * outside this one. Until then the two copies are pinned EQUAL by a differential
 * over the whole charlist plus a random corpus, in
 * `test/unit/csv_parser_conformance_native.test.ts` ("one law, two
 * implementations"), so they cannot drift unnoticed.
 */
export function phpTrim(value: string): string {
	const trimmable = (ch: string | undefined): boolean =>
		ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\0' || ch === '\v';
	let start = 0;
	let end = value.length;
	while (start < end && trimmable(value[start])) start++;
	while (end > start && trimmable(value[end - 1])) end--;
	return value.slice(start, end);
}

/** parseCsvDetailed's answer: the rows plus the ONE structural defect a reader can see. */
export interface CsvParseResult {
	rows: string[][];
	/**
	 * 1-based row number (the header is row 1) of a field that OPENED an enclosure
	 * and never closed it, so everything to EOF was absorbed into that one cell.
	 * The frozen fgetcsv absorbs it too — this records it so the ingest door can
	 * refuse instead of importing the file tail as a record value.
	 */
	unterminatedEnclosureRow: number | null;
	/** Rows read, kept AND dropped (CsvParseOptions.keepRows) — the header included. */
	rowCount?: number;
	/** The first DROPPED row whose width disagrees with the header (keepRows), or null. */
	droppedWidthMismatch?: CsvWidthMismatch | null;
	/**
	 * The UNITS the parse charged to the file's ceiling (cells + json-cell values)
	 * — the plan's ceiling starts from it ({@link CsvPlanCeiling}, RCZ-008).
	 */
	units?: number;
}

/** A row whose width disagrees with the header: its 1-based number and its width. */
export interface CsvWidthMismatch {
	row: number;
	width: number;
}

/**
 * Parse CSV text into rows of cells — a byte-faithful port of the frozen
 * `tool_common::read_csv_file_as_array` (fgetcsv($f, 0, ';', '"', '"') + the BOM
 * strip on row 1 + trim() on every cell), whose behaviour at the positions
 * RFC-4180 leaves undefined was MEASURED on PHP 8.5.4 and is pinned by
 * `test/unit/csv_parser_conformance_native.test.ts`.
 *
 * DATA-04 (2026-08-26 audit), the defect this replaces: the previous reader
 * entered enclosure mode on a `"` found ANYWHERE in a field. `12" disc` swallowed
 * the delimiter, the row terminator and the whole remainder of the file into one
 * cell; `Alfonso X "el Sabio"` parsed with the right row and column count and
 * simply DELETED the quote characters from the stored value. fgetcsv does
 * neither: an enclosure is only an enclosure at the START of a field.
 *
 * The rules, each one measured against fgetcsv and not inferred:
 *  - a field is ENCLOSED only when its first non-blank character is `"` (leading
 *    spaces/tabs before it are consumed, PHP's php_fgetcsv skips them);
 *  - inside an enclosure `""` is a literal `"`, and the delimiter, LF and CR are
 *    data — CR is kept verbatim, never folded into LF;
 *  - the first `"` that is not doubled CLOSES the enclosure, and whatever follows
 *    up to the delimiter/terminator is appended literally (`"q"tail` → `qtail`);
 *  - a `"` anywhere else is ordinary data (`12" disc`, `Alfonso X "el Sabio"`);
 *  - the row terminator is LF; a lone CR is DATA (the frozen reader read lines by
 *    LF, so an old-Mac file is one giant row — which the door then refuses);
 *  - an enclosure open at EOF absorbs the rest of the file (recorded, see above);
 *  - every cell is phpTrim'd, and a leading BOM is stripped from row 1's cells.
 */
/** php_fgetcsv skips isspace() before a possible enclosure — LF excepted: it reads by line. */
function isEnclosureBlank(ch: string | undefined): boolean {
	return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\v' || ch === '\f';
}

/** An ENCLOSED field's body, read from `start` (the index AFTER the opening quote). */
interface EnclosedField {
	value: string;
	/** Index just past the closing quote, or the end of the text when none closed it. */
	next: number;
	/** False = the enclosure ran to EOF, absorbing the rest of the file (fgetcsv does too). */
	closed: boolean;
}

/**
 * Read an enclosed field: `""` is a literal quote, the first single `"` closes.
 *
 * SLICED, never built (RCY-018 follow-up): the body is ONE substring of the
 * source, with its doubled quotes folded by one replaceAll when it has any. The
 * reader used to append character by character — a rope of one-character
 * fibers per field, ~34× the file's bytes retained (199 k rows × 10 cells of 31
 * chars: a 64 MB file held +2.1 GB).
 */
function readEnclosedField(text: string, start: number): EnclosedField {
	let quote = text.indexOf('"', start);
	// A doubled quote is DATA: step over the pair. The body between `start` and
	// the closing quote then holds only whole pairs, so replaceAll folds it exactly.
	while (quote !== -1 && text.charCodeAt(quote + 1) === QUOTE) quote = text.indexOf('"', quote + 2);
	const closed = quote !== -1;
	const end = closed ? quote : text.length;
	const raw = text.slice(start, end);
	const value = raw.includes('""') ? raw.replaceAll('""', '"') : raw;
	return { value, next: closed ? quote + 1 : end, closed };
}

const QUOTE = 0x22;
const LINE_FEED = 0x0a;

/** Index of the first delimiter or LF at/after `from` (text.length when none) — one char code at a time. */
function unenclosedEnd(text: string, from: number, delimiterCode: number): number {
	let at = from;
	while (at < text.length) {
		const code = text.charCodeAt(at);
		if (code === delimiterCode || code === LINE_FEED) return at;
		at += 1;
	}
	return at;
}

/**
 * The frozen reader's per-cell normalisation, in PHP's order: strip a leading BOM
 * from the cells of the FIRST row only (preg_replace("/^$bom/") when $i===0), then
 * trim every cell with PHP's charlist.
 */
function normalizeCsvCells(rows: string[][]): void {
	const first = rows[0];
	for (let c = 0; c < (first?.length ?? 0); c++) {
		const cell = (first as string[])[c] as string;
		if (cell.startsWith('\uFEFF')) (first as string[])[c] = cell.slice(1);
	}
	for (const row of rows) {
		for (let c = 0; c < row.length; c++) row[c] = phpTrim(row[c] as string);
	}
}

/** PHP's trim charlist, as char codes (phpTrim) — what the planner strips before it reads a cell. */
function isPhpTrimCode(code: number): boolean {
	return (
		code === 0x20 ||
		code === 0x09 ||
		code === 0x0a ||
		code === 0x0d ||
		code === 0x00 ||
		code === 0x0b
	);
}

/** Does the cell OPEN like json (`[` or `{` after PHP's trim)? The planner parses only those. */
function opensLikeJson(field: string): boolean {
	let at = 0;
	while (at < field.length && isPhpTrimCode(field.charCodeAt(at))) at += 1;
	const code = field.charCodeAt(at);
	return code === 0x5b || code === 0x7b;
}

/**
 * THE VALUES INSIDE ONE CELL (RCY-018 follow-up). A json cell is parsed by the
 * planner (and the preview's malformed-json scan) into one object per value: a
 * single 60 MB `[{},{},…]` cell is ONE cell to the row/cell tally and 20 M
 * values — ~1.6 GB per parse. So a cell that opens like json is WEIGHED here,
 * with the import ceiling's own linear, allocation-free scan (weighJsonArray —
 * every value of any root counts, records are not), and its values are charged
 * to the FILE's ceiling as units, before anything parses it. The tally stops at
 * the file's remaining room: the scan of an oversized cell ends where the file
 * would break the bound, and the refusal is the file's own sentence.
 */
function chargeJsonCell(field: string, ceiling: ImportCeiling, label: string): void {
	if (!opensLikeJson(field)) return;
	const tally = openImportCeiling({
		maxRecords: Number.POSITIVE_INFINITY,
		maxUnits: ceiling.limits.maxUnits - ceiling.units,
	});
	try {
		weighJsonArray(field, tally, label);
	} finally {
		// past the room, the tally threw: this charge throws the FILE's refusal instead
		chargeImport(ceiling, label, 0, tally.units);
	}
}

/** parseCsvDetailed's options. */
export interface CsvParseOptions {
	/**
	 * KEEP only the first `keepRows` rows (the header included). Every later row
	 * is still read, charged to the ceiling and width-checked against the header —
	 * so the file's verdicts are the whole file's — and then DROPPED: a preview
	 * that needs 20 rows holds 20 rows, not the file (validate_import).
	 */
	keepRows?: number;
}

/** The running state of one parse. */
interface CsvReadState {
	readonly text: string;
	readonly delimiterCode: number;
	readonly ceiling: ImportCeiling;
	readonly label: string;
	readonly keepRows: number;
	readonly rows: string[][];
	row: string[];
	/** Rows read so far (kept and dropped) — the 1-based number of the last one. */
	rowCount: number;
	/**
	 * A field was started and not yet terminated. `"` alone is a whole file to
	 * fgetcsv (one row, one empty cell), which "did we accumulate anything?"
	 * cannot see — measured by the PHP differential, 2026-08-27.
	 */
	pendingField: boolean;
	unterminatedEnclosureRow: number | null;
	droppedWidthMismatch: CsvWidthMismatch | null;
}

/** One field into the current row — charged (a cell, and the values a json cell holds) first. */
function pushCsvField(state: CsvReadState, field: string): void {
	chargeImport(state.ceiling, state.label, 0, 1);
	chargeJsonCell(field, state.ceiling, state.label);
	state.row.push(field);
}

/** The row's last field, then the row: charged, then kept (or checked and dropped). */
function pushCsvRow(state: CsvReadState, field: string): void {
	pushCsvField(state, field);
	chargeImport(state.ceiling, state.label, 1, 0);
	state.rowCount += 1;
	if (state.rows.length < state.keepRows) state.rows.push(state.row);
	else noteDroppedRow(state, state.row);
	state.row = [];
	state.pendingField = false;
}

/** A dropped row keeps the width law: the FIRST one that disagrees with the header is recorded. */
function noteDroppedRow(state: CsvReadState, row: readonly string[]): void {
	if (state.droppedWidthMismatch !== null) return;
	if (row.length === (state.rows[0]?.length ?? 0)) return;
	// a wholly empty row is a BLANK LINE (cells are phpTrim'd — the kept rows' normalisation)
	if (row.every((cell) => phpTrim(cell) === '')) return;
	state.droppedWidthMismatch = { row: state.rowCount, width: row.length };
}

/**
 * Read ONE field starting at `from`: its text and the index of what ended it (a
 * delimiter, an LF, or text.length). Enclosure detection happens ONLY here, at
 * the field's start (after the blanks fgetcsv skips) — that single rule is the
 * whole DATA-04 fix. Every piece is a slice of the source, never built a
 * character at a time.
 */
function readCsvField(state: CsvReadState, from: number): { field: string; end: number } {
	const { text } = state;
	let at = from;
	let field = '';
	let lookahead = at;
	while (isEnclosureBlank(text[lookahead])) lookahead++;
	if (text[lookahead] === '"') {
		const enclosed = readEnclosedField(text, lookahead + 1);
		field = enclosed.value;
		at = enclosed.next;
		if (!enclosed.closed) state.unterminatedEnclosureRow ??= state.rowCount + 1;
	}
	// The unenclosed body — also the tail after a closing quote: ONE slice.
	const end = unenclosedEnd(text, at, state.delimiterCode);
	if (end > at) field = field === '' ? text.slice(at, end) : field + text.slice(at, end);
	return { field, end };
}

/**
 * Parse CSV text. Every field and every row is CHARGED to `ceiling` as it is
 * produced (THE IMPORT CEILING, import_ceiling.ts — RCY-018/055: a 64 MB file of
 * blank lines is 64 M rows), so a file over the ceiling is refused having built
 * at most the ceiling's worth of cells; a json cell is weighed before anything
 * parses it (chargeJsonCell). `label` names the file in the refusal.
 */
export function parseCsvDetailed(
	text: string,
	delimiter = ';',
	ceiling: ImportCeiling = openImportCeiling(),
	label = 'CSV',
	options: CsvParseOptions = {},
): CsvParseResult {
	const state: CsvReadState = {
		text,
		delimiterCode: delimiter.charCodeAt(0),
		ceiling,
		label,
		keepRows: options.keepRows ?? Number.POSITIVE_INFINITY,
		rows: [],
		row: [],
		rowCount: 0,
		pendingField: false,
		unterminatedEnclosureRow: null,
		droppedWidthMismatch: null,
	};
	let at = 0;
	let last = '';
	while (at < text.length) {
		state.pendingField = true;
		const { field, end } = readCsvField(state, at);
		if (end >= text.length) {
			last = field; // EOF inside the last field
			break;
		}
		if (text.charCodeAt(end) === state.delimiterCode) pushCsvField(state, field);
		else pushCsvRow(state, field);
		at = end + 1;
	}
	// Flush the field the file ended inside (never after a bare row terminator).
	if (state.pendingField) pushCsvRow(state, last);
	normalizeCsvCells(state.rows);
	return {
		rows: state.rows,
		unterminatedEnclosureRow: state.unterminatedEnclosureRow,
		rowCount: state.rowCount,
		droppedWidthMismatch: state.droppedWidthMismatch,
		units: state.ceiling.units,
	};
}

/** parseCsvDetailed's rows (the shape every caller but the ingest door wants). */
export function parseCsv(
	text: string,
	delimiter = ';',
	ceiling: ImportCeiling = openImportCeiling(),
	label = 'CSV',
): string[][] {
	return parseCsvDetailed(text, delimiter, ceiling, label).rows;
}

/**
 * THE TABLE WIDTH LAW at the CSV door (RCY-053): a header wider than
 * DEDALO_TABLE_MAX_COLUMNS is refused before any column is looked up in the
 * ontology (one lookup per header cell). The same bound the export's table
 * width answers to, so what Dédalo exports, it can import.
 */
export function assertCsvHeaderWidth(
	header: readonly string[],
	fileName: string,
	maxColumns: number = config.ops.tableMaxColumns,
): void {
	if (header.length <= maxColumns) return;
	refuseCsv(
		`${fileName}: the header has ${header.length} columns, more than the ${maxColumns} this server reads (DEDALO_TABLE_MAX_COLUMNS). Nothing was imported.`,
	);
}

/** The door's refusal: the file name is the caller's own upload and the sentence is
 * the operator's repair instruction — nothing else of the file is disclosed. */
function refuseCsv(sentence: string): never {
	throw new DedaloError('request.invalid', {
		message: sentence,
		publicMessage: sentence,
	});
}

/**
 * REFUSE a structurally broken CSV at the ingest door — the deliberate divergence
 * from the frozen reader (WC-2026-08-27-csv-ingest-refusals).
 *
 * fgetcsv imported both of these silently: an unterminated enclosure collapsed
 * the file tail into one cell (and every record after it was simply never
 * imported), and a ragged row shifted every value one column to the left, so the
 * importer wrote each cell into the WRONG component. Both are indistinguishable
 * from a correct import in the report. A file whose shape we cannot trust is not
 * imported at all: the operator fixes the file, which is the only outcome that
 * cannot corrupt a record.
 *
 * A row that is entirely empty is a BLANK LINE, not a width violation: PHP
 * returned it as a one-empty-cell row and the executor skips it (no section_id)
 * with a per-row line in the report. Refusing a file for a trailing blank line
 * would refuse most real files.
 */
/** The first data row whose width disagrees with the header, or null. */
function findWidthMismatch(rows: readonly string[][]): CsvWidthMismatch | null {
	const headerWidth = rows[0]?.length ?? 0;
	for (let r = 1; r < rows.length; r++) {
		const current = rows[r] as string[];
		// A wholly empty row is a BLANK LINE, not a width violation.
		if (current.length !== headerWidth && !current.every(isEmptyCell)) {
			return { row: r + 1, width: current.length };
		}
	}
	return null;
}

function isEmptyCell(cell: string): boolean {
	return cell === '';
}

export function assertCsvStructure(result: CsvParseResult, fileName: string): void {
	if (result.unterminatedEnclosureRow !== null) {
		refuseCsv(
			`${fileName}: row ${result.unterminatedEnclosureRow} opens a quoted field that is never closed, so the rest of the file was read as ONE value. Nothing was imported — fix the quoting and upload it again.`,
		);
	}
	// the kept rows first (they come first in the file), then the dropped ones' verdict
	const mismatch = findWidthMismatch(result.rows) ?? result.droppedWidthMismatch ?? null;
	if (mismatch !== null) {
		refuseCsv(
			`${fileName}: row ${mismatch.row} has ${mismatch.width} columns but the header has ${result.rows[0]?.length ?? 0}. Every value after the mismatch would be imported into the wrong component, so nothing was imported.`,
		);
	}
}

/** Un-escape a literal ';' stored as U+003B (the CSV field-escape, PHP parity). */
export function unescapeCell(value: string): string {
	return value.replaceAll('U+003B', ';');
}

/** The per-file column analysis get_csv_files renders (minus the ontology column map). */
export interface CsvAnalysis {
	header: string[];
	n_records: number;
	n_columns: number;
	sample_data: string[][];
	sample_data_errors: string[][];
}

/**
 * The CSV ingest ceiling, in BYTES on disk (T1-S18; value from DOS-04, 2026-07-28).
 * ONE law for every CSV door — process_uploaded_file refuses a staged file over
 * it, and get_csv_files / validate_import / import_files read through
 * `readIngestTextFile(path, label, CSV_INGEST_MAX_BYTES)`, which refuses before
 * buffering — so a file that previews will import and one refused at import is
 * refused at preview. A byte is NOT a unit of memory: a 64 MB file of blank
 * lines is 64 M rows. What a file may HOLD is the import ceiling's
 * (import_ceiling.ts — rows and cells, charged by the parser as it builds them,
 * RCY-018/055); the import PLAN (~450 B per planned cell) is built one chunk at
 * a time (CSV_PLAN_CHUNK_CELLS), never whole; this number only bounds what is
 * buffered before the parse starts.
 */
export const CSV_INGEST_MAX_BYTES = 64 * 1024 * 1024;

/** The most characters of sample rows a get_csv_files preview returns (per sample). */
export const SAMPLE_MAX_CHARS = 1024 * 1024;

/** Characters of one row's cells. */
export function rowChars(row: readonly string[]): number {
	let chars = 0;
	for (const cell of row) chars += cell.length;
	return chars;
}

/** The mark that ends a sample cell cut to fit SAMPLE_MAX_CHARS (one character, counted in the cap). */
export const SAMPLE_CUT_MARK = '\u2026';

/**
 * `row` within `budget` characters, its WIDTH kept (the mapper reads a sample
 * cell by column): cells are kept whole while they fit; the first one that does
 * not is CUT — truncated to the room left, its last character SAMPLE_CUT_MARK —
 * and every later cell is emptied. A row that fits is returned as is.
 */
function rowWithin(row: readonly string[], budget: number): string[] {
	let left = budget;
	return row.map((cell) => {
		if (cell.length <= left) {
			left -= cell.length;
			return cell;
		}
		const cut = left > 0 ? `${cell.slice(0, left - 1)}${SAMPLE_CUT_MARK}` : '';
		left = 0;
		return cut;
	});
}

/**
 * Up to `count` rows from `from`, NEVER more than `room` characters in all
 * (RCY-018 follow-up: the check ran BEFORE a row was added, so one 20 Mi-char
 * row came back whole). The row that would pass the cap is CUT (rowWithin) and
 * ends the sample: a preview shows what a column holds, and a cut, marked cell
 * says "longer than this" without shipping the file.
 */
function sampleRows(
	rows: readonly string[][],
	from: number,
	count: number,
	room: number,
): string[][] {
	const sample: string[][] = [];
	let left = room;
	for (let r = from; r < rows.length && sample.length < count && left > 0; r++) {
		const kept = rowWithin(rows[r] as string[], left);
		sample.push(kept);
		left -= rowChars(kept);
	}
	return sample;
}

/** No header cell is shown shorter than this: a tipo plus its suffixes always fits whole. */
export const HEADER_CELL_MAX_CHARS = 64;

/**
 * A header AS A PREVIEW OR A REPORT SHOWS IT (RDA-609): never more than
 * SAMPLE_MAX_CHARS over the widest header a server reads by default. A header cell
 * is a column's name, so a cell is quoted within REPORT_DATA_MAX_CHARS, or within
 * its share of the total when the header is very wide. One 64 MB cell used to
 * travel whole. Every cell that names a component is shown as it is.
 *
 * The client sends a column's name back as it was shown (`ar_columns_map[i].tipo`),
 * so the import door matches the map against THIS, never against its own cut.
 */
export function shownHeader(header: readonly string[]): string[] {
	const share = Math.floor(SAMPLE_MAX_CHARS / Math.max(1, header.length));
	const cell = Math.min(REPORT_DATA_MAX_CHARS, Math.max(HEADER_CELL_MAX_CHARS, share));
	return header.map((name) => cutText(name, cell));
}

/** Does a cell of `line` look like JSON ('[' / '{') and fail to parse? */
function hasMalformedJsonCell(line: readonly string[]): boolean {
	for (const raw of line) {
		const value = unescapeCell(raw);
		if (value === '' || (!value.startsWith('[') && !value.startsWith('{'))) continue;
		try {
			JSON.parse(value);
		} catch (error) {
			// swallow:probe invalid JSON syntax marks row as malformed
			if (!(error instanceof SyntaxError)) throw error;
			return true;
		}
	}
	return false;
}

/**
 * Compute the get_csv_files summary from CSV text — pure and CPU-bound, so it runs
 * OFF the serving event loop in csv_worker.ts (audit S3-42). Returns only the header
 * + counts + a bounded preview + the malformed-JSON-cell rows, NOT the full row set,
 * so the worker→main structured clone stays tiny. Returns null for an
 * empty/headerless file (caller ledgers the read error). The text is already
 * bounded: the read door refused anything over CSV_INGEST_MAX_BYTES before a byte
 * was buffered (decoded code units never exceed the bytes they came from).
 *
 * `sample_data` and `sample_data_errors` cover DATA rows only — never the header
 * (row 0, which travels as `header`). The mapper's "Sample data" cell shows the
 * first non-empty value per column from `sample_data`, so a preview that began
 * with the header showed every column's own name as its sample (PHP skipped
 * row 0 too). A header cell is a column name, not a value: it is never
 * JSON-checked either.
 */
export function analyzeCsv(
	text: string,
	delimiter?: string,
	ceiling: ImportCeiling = openImportCeiling(),
	label = 'CSV',
	/** The most characters of each sample: this file's part of its answer's SAMPLE_MAX_CHARS. */
	sampleRoom: number = SAMPLE_MAX_CHARS,
): CsvAnalysis | null {
	const rows = parseCsv(text, delimiter, ceiling, label);
	const header = rows[0];
	if (header === undefined || header.length === 0) return null;
	// Up to 10 DATA rows (row 0 is the header — see the docblock), and at most
	// SAMPLE_MAX_CHARS of them (RCY-053: a preview of wide rows was as large as
	// the file) — a SAMPLE, so a shorter one is still a true one. No copy of the
	// row set: the rows are read in place from index 1.
	const sample_data = sampleRows(rows, 1, 10, sampleRoom).map((row) => row.map(unescapeCell));
	// The preview of malformed-JSON rows is a SAMPLE, not the full set — cap it
	// (the docblock promised "bounded" but it collected EVERY bad row, so a file
	// of all-malformed rows returned the whole file to the client, DOS-04).
	// The same character cap as the sample, never passed (the row that would pass
	// it is cut and ends the list — rowWithin).
	const SAMPLE_ERROR_CAP = 100;
	const sample_data_errors: string[][] = [];
	let errorRoom = sampleRoom;
	for (let r = 1; r < rows.length; r++) {
		const line = rows[r] as string[];
		if (sample_data_errors.length >= SAMPLE_ERROR_CAP || errorRoom <= 0) break;
		if (!hasMalformedJsonCell(line)) continue;
		const kept = rowWithin(line, errorRoom);
		sample_data_errors.push(kept);
		errorRoom -= rowChars(kept);
	}
	return {
		header: shownHeader(header),
		n_records: Math.max(0, rows.length - 1),
		n_columns: header.length,
		sample_data,
		sample_data_errors,
	};
}

/**
 * A column's CSV-import write mode (wire `ar_columns_map[i].import_mode`):
 * 'replace' (the default — the cell REPLACES the component's data, an empty
 * cell clears it) or 'append' (the cell's items are ADDED to the stored ones
 * per the model's registry `importAppend` policy; an empty cell is a no-op).
 * The tool server refuses append for refuse-policy models, the section_id key
 * and the audit tipos BEFORE any write; this layer only carries the choice.
 */
export type ImportMode = 'replace' | 'append';

/** A resolved CSV column → its target component (null = header not matched, skip). */
export interface CsvColumn {
	tipo: string;
	model: string;
	/**
	 * The tipo whose slot holds the DATA, when it differs from `tipo`: the
	 * alias TARGET of a component_alias (ontology/alias.ts resolveDataTipo).
	 * Absent = `tipo`. `tipo` stays the alias (conform + save read its merged
	 * properties; the save hops itself), but stored items, the item-id
	 * counter and frame `main_component_tipo` all name the data tipo.
	 */
	dataTipo?: string;
	/** The raw header string (may carry a suffix like tipo_dmy / tipo_sectiontipo). */
	columnName: string;
	/** The component's save lang, resolved from the ontology `translatable` flag. */
	lang: string;
	/** The column map's decimal separator (component_number). */
	decimal?: string;
	/** The column's write mode; absent = 'replace'. */
	mode?: ImportMode;
}

export interface PlannedColumn {
	tipo: string;
	/** CsvColumn.dataTipo, carried (absent = `tipo`). */
	dataTipo?: string;
	model: string;
	/** The component's save lang ('lg-nolan' when not translatable). */
	lang: string;
	conform: ConformResult;
	/** Frames from a LEGACY {data, dataframe} envelope — written after the component data.
	 * Current exports give each dataframe slot its own column, so this is null there. */
	dataframe: unknown[] | null;
	/** False when the envelope carried ONLY frames: do not touch the component's data. */
	hasData: boolean;
	/** The column's write mode (CsvColumn.mode, defaulted to 'replace'). */
	mode: ImportMode;
}

export interface PlannedRecord {
	/** section_id from the section_id column (match/update), or null (skip the row). */
	sectionId: number | null;
	/**
	 * Why this row's key is unusable, when it was present but not a record id
	 * (DATA-22). Null for a clean id AND for an empty cell — an empty key is the
	 * documented "no record to match" case, not a malformed one.
	 */
	keyError: string | null;
	/** 1-based CSV row number (the header is row 1) — for "go look at line N". */
	row: number;
	columns: PlannedColumn[];
}

/**
 * Build the import plan from data rows + a column map aligned to the columns.
 * The section_id column is the record KEY: it is used for matching and never
 * conformed or written (PHP keeps it a plain int).
 */
/** A row's record key: the id to match, or why the cell could not name one. */
interface ResolvedRowKey {
	sectionId: number | null;
	keyError: string | null;
}

function keyColumnIndex(columns: readonly (CsvColumn | null)[]): number {
	for (let c = 0; c < columns.length; c++) {
		if (columns[c]?.model === 'component_section_id') return c;
	}
	return -1;
}

/**
 * THE RECORD-ID GRAMMAR every import door reads a key with.
 *
 * DATA-22: this read `Number.parseInt`, which STOPS at the first non-digit — so
 * '12abc' resolved to record 12 and the row was written into a record the
 * operator never named (PHP's `(int)` cast guessed the same way). A key we
 * cannot read is REFUSED, per row, in the report. An EMPTY cell is not an
 * error — it has always meant "no record to match", and the executor skips the
 * row.
 *
 * THE RESIDUAL (measured 2026-08-27): the first fix read the cell with strict
 * `Number()`, which refuses '12abc' but is a NUMERIC-LITERAL reader, not an id
 * reader — `Number('0x10')` is 16, `'0b101'` is 5, `'0o17'` is 15, `'1e3'` is
 * 1000, `'+12'` is 12 and `'12.'` is 12. Every one of those is a safe integer
 * greater than zero, so every one silently resolved to A RECORD THE OPERATOR
 * NEVER NAMED — the exact defect DATA-22 is about, one guess further out.
 *
 * A record id in a CSV cell is A RUN OF DECIMAL DIGITS. Accept that grammar and
 * refuse everything else: the id is then the cell, never an interpretation of
 * it. (Leading zeros still resolve — '007' is 7, which the digits grammar reads
 * unambiguously and the frozen `(int)` cast read the same way.)
 */
const RECORD_ID_CELL = /^[0-9]+$/;

/**
 * The record id an imported cell names, or null when it names none.
 *
 * ONE LAW, TWO DOORS. `src/core/tools/marc21.ts` resolves `field_to_section_id`
 * with the same grammar — it had the identical `Number.parseInt` defect ('12abc'
 * → record 12) — and carries its own four-line copy rather than an import: that
 * module is a leaf parser whose only dependency is the error registry, and this
 * one pulls the conform facets, the ontology resolver and the config layer
 * behind them. The copies are held equal by EXECUTION (see the differential in
 * `test/unit/csv_parser_conformance_native.test.ts`), and the durable fix is one
 * leaf module both doors import — the same standing debt `phpTrim` above has.
 *
 * The cell must arrive TRIMMED: whitespace is the caller's own format (the CSV
 * door trims with PHP's charlist, the MARC door with the subfield's), never part
 * of the id.
 */
export function parseRecordIdCell(cell: string): number | null {
	// Grammar FIRST, arithmetic second: isSafeInteger still guards a digit run
	// too long to be an exact JS integer.
	const parsed = Number(cell);
	if (RECORD_ID_CELL.test(cell) && Number.isSafeInteger(parsed) && parsed > 0) return parsed;
	return null;
}

/** Resolve the section_id column of one row (the grammar above, PHP-trimmed). */
function resolveRowKey(
	row: readonly string[],
	columns: readonly (CsvColumn | null)[],
): ResolvedRowKey {
	const column = keyColumnIndex(columns);
	const raw = column === -1 ? '' : phpTrim(row[column] ?? '');
	if (raw === '') return { sectionId: null, keyError: null };
	const sectionId = parseRecordIdCell(raw);
	if (sectionId !== null && sectionId <= INT4_MAX) return { sectionId, keyError: null };
	return { sectionId: null, keyError: unusableKeySentence(raw, isAboveRecordLimit(raw)) };
}

/**
 * Is this (trimmed) cell A WHOLE NUMBER ABOVE THE HIGHEST RECORD NUMBER?
 *
 * Asked of the CELL, not of `parseRecordIdCell`'s answer: that reader returns
 * null for a digit run too long to be an exact JS integer
 * ('99999999999999999999'), and null also means "not a record id" — so the
 * longest numbers were told they were not numbers (review of 5628134342). The
 * ruling is every whole number above the limit, however long.
 *
 * MAGNITUDE, never length: `Number()` of a digit run is monotonic even where it
 * rounds (and Infinity past ~309 digits), so `> INT4_MAX` is exact for every
 * run — while a count of digits would call '0000000000007' above the limit.
 * Zero stays "not a record id".
 */
function isAboveRecordLimit(cell: string): boolean {
	return RECORD_ID_CELL.test(cell) && Number(cell) > INT4_MAX;
}

/**
 * Why a present `section_id` cell names no record — the row's own sentence.
 *
 * THE HIGHEST RECORD NUMBER (owner ruling 2026-11-18). A digit run that lies
 * above the `section_id` columns' range (`aboveLimit` — isAboveRecordLimit,
 * also a run past an exact JS integer) names no record the database can hold. It used to reach the
 * existing-id read as written and fail the WHOLE FILE with the database's own
 * range message; it is this row's refusal, with its own sentence (the value and
 * the limit), and the rest of the file imports. The bound lives on the CSV
 * column's key (resolveRowKey), not in `parseRecordIdCell`: the grammar stays
 * the grammar, and the Zotero door keeps its own limit rule and code
 * (zotero_map.ts).
 */
function unusableKeySentence(raw: string, aboveLimit: boolean): string {
	// a quote, not a copy: the cell is the file's, and the sentence leaves in a report (RDA-609)
	const quoted = cutText(raw);
	return aboveLimit
		? `the section_id cell is '${quoted}', which is above the highest record number (${INT4_MAX})`
		: `the section_id cell is '${quoted}', which is not a record id`;
}

/**
 * A BLANK row: every cell empty — a blank line of the file (`[""]`) or a row of
 * bare delimiters (`;;`). The same predicate the structure check exempts from
 * the width law (findWidthMismatch), so "blank" means one thing at both doors.
 * A blank row names no record and carries no value: it is never planned
 * (RCY-018 — a file of blank lines used to cost a full PlannedRecord each).
 */
export function isBlankCsvRow(row: readonly string[]): boolean {
	return row.every(isEmptyCell);
}

/**
 * THE PLAN'S CEILING (RCZ-008). The parser charges a cell as ONE unit — it does
 * not know the column's model — but a facet SPLITS a flat list value ('1,2,3',
 * 'a|b', ' | ') into one object per piece. So the plan charges those pieces to
 * the FILE's ceiling, which starts from what the parse already charged (its
 * cells and json-cell values): a cell and the values inside it are units,
 * whatever their syntax (json or list), against ONE bound. Each WALK of the plan
 * opens its own (validate pass, write pass): a walk is one pass over the file.
 */
export interface CsvPlanCeiling {
	/** The file's name, for the refusal. */
	readonly label: string;
	/** The units the file's parse charged ({@link CsvParseResult.units}). */
	readonly parsedUnits: number;
	/** The bounds (a gate's own); absent: the installation's. */
	readonly limits?: ImportCeilingLimits;
	/**
	 * The caller's stop, asked between rows: a stopped walk ENDS, so its plan is partial
	 * and the caller asks the same signal before it uses one (RDA-760).
	 */
	readonly signal?: AbortSignal | undefined;
}

/** The ceiling one plan walk charges, its refusal label, and the stop that ends the walk. */
interface PlanCharge {
	readonly ceiling: ImportCeiling;
	readonly label: string;
	readonly signal?: AbortSignal | undefined;
}

/** Was the walk's caller stopped? */
function isStopped(charge: PlanCharge): boolean {
	return charge.signal?.aborted === true;
}

/** Open one plan walk's charge (no spec: a fresh ceiling at the installation's bounds). */
function openPlanCharge(spec: CsvPlanCeiling | undefined): PlanCharge {
	const ceiling = openImportCeiling(spec?.limits ?? importCeilingLimits());
	ceiling.units = spec?.parsedUnits ?? 0;
	return { ceiling, label: spec?.label ?? 'CSV', signal: spec?.signal };
}

/** Plan ONE mapped cell of a row (the cell's conform, its legacy frames, its mode). */
async function planCsvCell(
	cellRaw: string,
	column: CsvColumn,
	sectionTipo: string,
	sectionId: number | null,
	charge: PlanCharge,
): Promise<PlannedColumn> {
	// The cell: PHP trims and un-escapes the ';' placeholder before anything else.
	// phpTrim, not String.trim: the reader already trimmed exactly what PHP
	// trimmed, and JS's would go on to eat an NBSP the value legitimately holds.
	const unwrapped = unwrapDedaloData(unescapeCell(phpTrim(cellRaw)));
	const mode = column.mode ?? 'replace';
	const conformCell = mode === 'append' ? conformImportData : conformReplacement;
	const conform = await conformCell({
		model: column.model,
		importValue: unwrapped.value,
		// the cell's one parse, handed on: the conform does not decode it again
		cell: unwrapped.cell,
		columnName: column.columnName,
		sectionTipo,
		sectionId: sectionId ?? 0,
		componentTipo: column.tipo,
		lang: column.lang,
		wrapped: unwrapped.wrapped,
		decimal: column.decimal,
		ceiling: charge.ceiling,
		ceilingLabel: charge.label,
	});
	return {
		tipo: column.tipo,
		...(column.dataTipo !== undefined ? { dataTipo: column.dataTipo } : {}),
		model: column.model,
		lang: column.lang,
		conform,
		dataframe: unwrapped.dataframe,
		hasData: unwrapped.hasData,
		mode,
	};
}

/** Is this column one the plan WRITES (mapped, and not the section_id key)? */
function isPlannedColumn(column: CsvColumn | null | undefined): column is CsvColumn {
	return column != null && column.model !== 'component_section_id';
}

/** Plan one (non-blank) row: its key first, then every mapped cell in column order. */
async function planCsvRow(
	row: readonly string[],
	columns: readonly (CsvColumn | null)[],
	sectionTipo: string,
	rowNumber: number,
	charge: PlanCharge,
): Promise<PlannedRecord> {
	// The key first: every conform reports its issues against this section_id,
	// so it must be known before any cell of the row is conformed.
	const { sectionId, keyError } = resolveRowKey(row, columns);
	const plannedColumns: PlannedColumn[] = [];
	for (const [c, column] of columns.entries()) {
		if (!isPlannedColumn(column)) continue;
		plannedColumns.push(await planCsvCell(row[c] ?? '', column, sectionTipo, sectionId, charge));
	}
	return { sectionId, keyError, row: rowNumber, columns: plannedColumns };
}

/** One planned window of rows: the records, and how many blank rows it skipped. */
export interface CsvPlanChunk {
	records: PlannedRecord[];
	/** Blank rows of the window ({@link isBlankCsvRow}) — counted, never planned. */
	blankRows: number;
}

/**
 * Plan rows[from, to). `rowNumberOffset` turns an index of `rows` into its
 * 1-based CSV row number (index + offset).
 */
async function planCsvWindow(
	rows: readonly (readonly string[])[],
	window: { from: number; to: number; rowNumberOffset: number },
	columns: readonly (CsvColumn | null)[],
	sectionTipo: string,
	charge: PlanCharge,
): Promise<CsvPlanChunk> {
	const chunk: CsvPlanChunk = { records: [], blankRows: 0 };
	for (let index = window.from; index < window.to && !isStopped(charge); index++) {
		const row = rows[index] as readonly string[];
		if (isBlankCsvRow(row)) {
			chunk.blankRows++;
			continue;
		}
		chunk.records.push(
			await planCsvRow(row, columns, sectionTipo, index + window.rowNumberOffset, charge),
		);
	}
	return chunk;
}

/**
 * Plan `dataRows` WHOLE, blank rows skipped. For a BOUNDED row set only — the
 * validate_import sample and the planner's own unit gates. The import door
 * plans through {@link csvPlanSource}, one chunk at a time.
 */
export async function planCsvImport(
	dataRows: readonly string[][],
	columns: readonly (CsvColumn | null)[],
	/** The section being imported INTO (relation columns resolve their targets against it). */
	sectionTipo: string,
	/** The CSV row number of dataRows[0] (the header is 1, so data starts at 2). */
	firstRowNumber = 2,
	/** The file's ceiling (RCZ-008); absent: a fresh one at the installation's bounds. */
	ceiling?: CsvPlanCeiling,
): Promise<PlannedRecord[]> {
	const window = { from: 0, to: dataRows.length, rowNumberOffset: firstRowNumber };
	return (await planCsvWindow(dataRows, window, columns, sectionTipo, openPlanCharge(ceiling)))
		.records;
}

/**
 * THE PLAN CHUNK (RCY-018) — the most PLANNED CELLS (rows × mapped columns) one
 * chunk of an import holds at once.
 *
 * A planned cell costs ~450 B (its PlannedColumn plus the conform result): the
 * import door used to plan EVERY row before its first write, so a file at the
 * import ceiling (2 M cells) held ~900 MB of plan, built in one microtask chain
 * that never let the event loop turn. The door now plans and writes one chunk at
 * a time — planned, written, dropped — so what the plan holds is this bound
 * (~4.5 MB), whatever the file's length. Counted in CELLS, not rows: a chunk of
 * a 2 000-column file must hold no more than a chunk of a 1-column one.
 */
export const CSV_PLAN_CHUNK_CELLS = 10_000;

/** Data rows per plan chunk for `mappedColumns` planned cells per row (at least one row). */
export function csvPlanChunkRows(mappedColumns: number): number {
	return Math.max(1, Math.floor(CSV_PLAN_CHUNK_CELLS / Math.max(1, mappedColumns)));
}

/**
 * Give the event loop a turn: resolve on a MACROTASK (setImmediate), after the
 * I/O and timers already due. An `await` of a resolved promise is a microtask
 * and lets nothing else run — a conform that does no I/O (input_text) would
 * keep the whole server waiting for the planner.
 */
export function yieldEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/**
 * A file's plan, produced ON DEMAND one chunk at a time (RCY-018). `chunks()`
 * re-plans from the parsed rows on every call — the plan is never stored — so a
 * caller can walk it twice: once to VALIDATE the whole file (keeping verdicts
 * only) and once to WRITE it. Between two chunks the walk yields the event loop.
 */
export interface CsvPlanSource {
	/** Data rows of the file (blank rows included — the progress bar's total). */
	readonly rowsTotal: number;
	/** The plan, chunk by chunk (each ≤ CSV_PLAN_CHUNK_CELLS planned cells). */
	chunks(): AsyncGenerator<CsvPlanChunk>;
}

/**
 * The plan source of a parsed CSV: `rows` is the WHOLE parse (rows[0] is the
 * header, so rows[i] is CSV row i + 1), never a copy.
 */
export function csvPlanSource(
	rows: readonly (readonly string[])[],
	columns: readonly (CsvColumn | null)[],
	sectionTipo: string,
	/** The file's ceiling (RCZ-008) — every walk opens its own; absent: the installation's bounds. */
	ceiling?: CsvPlanCeiling,
): CsvPlanSource {
	const chunkRows = csvPlanChunkRows(columns.filter(isPlannedColumn).length);
	return {
		rowsTotal: Math.max(0, rows.length - 1),
		chunks: () => planChunks(rows, columns, sectionTipo, chunkRows, openPlanCharge(ceiling)),
	};
}

/**
 * A plan ALREADY BUILT (planCsvImport over a bounded row set) as a one-chunk
 * source — for a caller that plans a handful of rows itself (the executor's
 * door gates). The import door never uses it: it plans through csvPlanSource.
 */
export function plannedCsvSource(records: readonly PlannedRecord[]): CsvPlanSource {
	return {
		rowsTotal: records.length,
		chunks: async function* () {
			yield { records: [...records], blankRows: 0 };
		},
	};
}

/** The chunk walk of {@link csvPlanSource}: plan a window, hand it over, yield, repeat. */
async function* planChunks(
	rows: readonly (readonly string[])[],
	columns: readonly (CsvColumn | null)[],
	sectionTipo: string,
	chunkRows: number,
	charge: PlanCharge,
): AsyncGenerator<CsvPlanChunk> {
	for (let from = 1; from < rows.length && !isStopped(charge); from += chunkRows) {
		// BETWEEN chunks, never inside one: a chunk is ≤ CSV_PLAN_CHUNK_CELLS conforms,
		// milliseconds of CPU; the next one waits for the event loop's turn.
		if (from > 1) await yieldEventLoop();
		const window = { from, to: Math.min(rows.length, from + chunkRows), rowNumberOffset: 1 };
		yield await planCsvWindow(rows, window, columns, sectionTipo, charge);
	}
}
