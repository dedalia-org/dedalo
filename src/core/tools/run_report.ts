/**
 * THE LINES OF A RUN'S REPORT — a sample of each kind, an exact count of all.
 *
 * A sweep or an import writes one line per record it could not handle, so an
 * unbounded list grows with the selection: a component refused on every row of a
 * 400 000-record section was 80-100 MB of sentences, serialised to the job's file,
 * kept an hour and sent to every browser that watches the job (RDA-361, RCY-018).
 * The counts travel apart from the lines, so cutting the list hides no number, and
 * the cut itself is a line of the report.
 */

/** The lines of one kind a report lists; the rest are counted. */
export const REPORT_LINES_MAX = 100;

/** One kind of line: the first {@link REPORT_LINES_MAX}, and how many there were. */
export class CappedLines<T = string> {
	readonly lines: T[] = [];
	total = 0;

	add(...lines: readonly T[]): void {
		this.total += lines.length;
		this.lines.push(...lines.slice(0, Math.max(0, REPORT_LINES_MAX - this.lines.length)));
	}

	/** One line, BUILT only when it is listed: one cell can hold two million of them (RDA-578). */
	addBuilt(build: () => T): void {
		this.total++;
		if (this.lines.length < REPORT_LINES_MAX) this.lines.push(build());
	}

	/** Lines another list already counted and did not keep. */
	addUnlisted(count: number): void {
		this.total += count;
	}

	/** How many were counted and are not listed. */
	get omitted(): number {
		return this.total - this.lines.length;
	}
}

/** The characters of one line's `data`, and of any piece of a file a report or a preview quotes. */
export const REPORT_DATA_MAX_CHARS = 256;
/** The characters of one line's sentence: longer than any the engine writes, only a quoted cell passes it. */
export const REPORT_TEXT_MAX_CHARS = 1024;

/** `text` within `max` characters, the mark that says how long it was included. */
export function cutText(text: string, max: number = REPORT_DATA_MAX_CHARS): string {
	if (text.length <= max) return text;
	const mark = `… (${text.length} chars)`;
	return `${text.slice(0, max - mark.length)}${mark}`;
}

/**
 * A line's `data`, bounded: a text within {@link REPORT_DATA_MAX_CHARS}; an object or a
 * list as it is within {@link REPORT_TEXT_MAX_CHARS} of JSON, else the cut text of it.
 */
export function cutData(data: unknown): unknown {
	if (typeof data === 'string') return cutText(data);
	if (data === null || typeof data !== 'object') return data;
	const text = JSON.stringify(data);
	return text.length <= REPORT_TEXT_MAX_CHARS ? data : cutText(text);
}

/** A line that quotes at most a sample of its source, whatever the cell holds (a cell may be 60 MB). */
export function boundedIssue<T extends { msg: string; data: unknown }>(issue: T): T {
	return {
		...issue,
		msg: cutText(issue.msg, REPORT_TEXT_MAX_CHARS),
		data: cutData(issue.data),
	};
}

/**
 * The lines a report lists of a WHOLE list of issues, in its order, each cut to size:
 * at most {@link REPORT_LINES_MAX}. Half the room is kept for the lines `first` picks (a
 * record nothing of which was written): one refused field per record fills the list
 * otherwise, and the lost record is not named.
 */
export function sampledIssues<T extends { msg: string; data: unknown }>(
	issues: readonly T[],
	first: (issue: T) => boolean = () => false,
): T[] {
	const picked = issues.filter(first).length;
	const rest = issues.length - picked;
	let pickedRoom = Math.min(picked, Math.max(REPORT_LINES_MAX / 2, REPORT_LINES_MAX - rest));
	let restRoom = REPORT_LINES_MAX - pickedRoom;
	return issues
		.filter((issue) => (first(issue) ? pickedRoom-- > 0 : restRoom-- > 0))
		.map(boundedIssue);
}

/** A list of sentences as a report shows it: a sample, and the line that counts the rest. */
export function sampledLines<T>(lines: readonly T[], what: string): (T | string)[] {
	const listed = lines.slice(0, REPORT_LINES_MAX);
	return [...listed, ...omittedLines(lines.length - listed.length, listed.length, what)];
}

/** The line that says how many a report does not list; none when it lists them all. */
export function omittedLines(omitted: number, listed: number, what: string): string[] {
	return omitted > 0 ? [`${omitted} more ${what} omitted — only ${listed} are listed`] : [];
}

/** The `errors` of a report: each kind's lines, followed by what that kind left out. */
export function reportedLines(
	kinds: readonly (readonly [what: string, lines: CappedLines])[],
): string[] {
	return kinds.flatMap(([what, { lines, total }]) => [
		...lines,
		...omittedLines(total - lines.length, lines.length, what),
	]);
}
