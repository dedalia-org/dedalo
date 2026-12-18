/**
 * Name→tipo resolution — the "never guess a tipo" machinery (review doc §2).
 *
 * An LLM knows sections and fields by their human labels ("People", "Name",
 * "Surname"); the engines only speak tipos. This module resolves labels to
 * ranked tipo candidates over the ontology census / a section's field list,
 * accent- and case-insensitively, and NEVER auto-picks among ambiguous
 * matches: callers surface the candidates (label_ambiguous / a ranked list)
 * so the model chooses explicitly. Resolution reads the cached resolver layer
 * only — no direct SQL here.
 */

import { chargeRequestBudget } from '../../core/api/request_budget.ts';
import { isValidTipo } from '../../core/concepts/ontology.ts';
import { listSectionNodes } from '../../core/ontology/resolver.ts';

/** One ranked resolution candidate. */
export interface LabelCandidate {
	tipo: string;
	/** The label that matched (in the matched language). */
	label: string;
	/** Which language key of the term matched. */
	lang: string;
	/** 0 = exact normalized match, 1 = prefix, 2 = substring. */
	rank: 0 | 1 | 2;
}

/**
 * Normalize a label for matching: NFD-decompose and strip combining marks
 * (accent-insensitive), lowercase, collapse inner whitespace. "Historia oral"
 * ≡ "história  ORAL".
 */
export function normalizeLabel(value: string): string {
	return (
		value
			.normalize('NFD')
			// stripping combining marks after NFD is the point
			.replace(/[̀-ͯ]/g, '')
			.toLowerCase()
			.trim()
			.replace(/\s+/g, ' ')
	);
}

/**
 * Match one multilingual term object against a normalized query. Returns the
 * best (lowest-rank) match across the term's languages, or null.
 */
export function matchTerm(
	term: Record<string, string> | null | undefined,
	normalizedQuery: string,
): { label: string; lang: string; rank: 0 | 1 | 2 } | null {
	if (term === null || term === undefined) return null;
	let best: { label: string; lang: string; rank: 0 | 1 | 2 } | null = null;
	for (const [lang, label] of Object.entries(term)) {
		if (typeof label !== 'string' || label === '') continue;
		const normalized = normalizeLabel(label);
		let rank: 0 | 1 | 2;
		if (normalized === normalizedQuery) rank = 0;
		else if (normalized.startsWith(normalizedQuery)) rank = 1;
		else if (normalized.includes(normalizedQuery)) rank = 2;
		else continue;
		if (best === null || rank < best.rank) best = { label, lang, rank };
		if (best.rank === 0) break;
	}
	return best;
}

/** Rank-then-tipo comparator for stable candidate lists. */
export function compareCandidates(a: LabelCandidate, b: LabelCandidate): number {
	if (a.rank !== b.rank) return a.rank - b.rank;
	return a.tipo < b.tipo ? -1 : a.tipo > b.tipo ? 1 : 0;
}

/**
 * The weight of matching ONE label reference: every label of the list is
 * normalized and compared. Charged BEFORE the scan (K1, RCZ-058): a tool input
 * lists references — a path's hops, a find_or_create's rules — and each one
 * costs the whole list. A caller that prepared the list once charges its own
 * comparisons (tools/search.ts FieldResolver).
 */
function chargeLabelScan(labels: number): void {
	chargeRequestBudget(Math.max(1, labels), 'mcp.label_scan');
}

/** The list normalized for this one reference, its scan charged first. */
function prepareCharged(
	fields: readonly { tipo: string; term: Record<string, string> | null }[],
): PreparedFieldLabels {
	chargeLabelScan(fields.length);
	return new PreparedFieldLabels(fields);
}

/**
 * Resolve a section reference: a valid tipo passes through unchanged; anything
 * else is matched against the section census labels. Returns ALL candidates in
 * rank order — the caller decides what one/none/many means for its tool.
 */
export async function resolveSectionCandidates(reference: string): Promise<LabelCandidate[]> {
	if (isValidTipo(reference)) {
		return [{ tipo: reference, label: reference, lang: '', rank: 0 }];
	}
	const normalized = normalizeLabel(reference);
	if (normalized === '') return [];
	const nodes = await listSectionNodes();
	chargeLabelScan(nodes.length);
	const candidates: LabelCandidate[] = [];
	for (const node of nodes) {
		const match = matchTerm(node.term, normalized);
		if (match !== null) candidates.push({ tipo: node.tipo, ...match });
	}
	return candidates.sort(compareCandidates);
}

/**
 * Resolve a field reference against a prepared field list (tipo + term pairs,
 * e.g. a section's component subtree). Same pass-through/ranking contract as
 * resolveSectionCandidates.
 */
export function resolveFieldCandidates(
	reference: string,
	fields: { tipo: string; term: Record<string, string> | null }[] | PreparedFieldLabels,
): LabelCandidate[] {
	if (isValidTipo(reference)) {
		return [{ tipo: reference, label: reference, lang: '', rank: 0 }];
	}
	const normalized = normalizeLabel(reference);
	if (normalized === '') return [];
	const prepared = fields instanceof PreparedFieldLabels ? fields : prepareCharged(fields);
	const candidates: LabelCandidate[] = [];
	for (const field of prepared.fields) {
		const match = matchPrepared(field.labels, normalized);
		if (match !== null) candidates.push({ tipo: field.tipo, ...match });
	}
	return candidates.sort(compareCandidates);
}

/**
 * A field list with every label NORMALIZED ONCE (RCZ-024, class K1): a caller
 * resolving many references against one section prepares it once — each
 * reference then costs string comparisons, never fields × langs NFD
 * normalizations (one MCP search re-normalized every label of the section for
 * every order clause and filter leaf: seconds of blocked event loop).
 */
export class PreparedFieldLabels {
	readonly fields: readonly {
		tipo: string;
		labels: readonly { lang: string; label: string; normalized: string }[];
	}[];

	constructor(fields: readonly { tipo: string; term: Record<string, string> | null }[]) {
		this.fields = fields.map((field) => ({
			tipo: field.tipo,
			labels: Object.entries(field.term ?? {})
				.filter(([, label]) => typeof label === 'string' && label !== '')
				.map(([lang, label]) => ({ lang, label, normalized: normalizeLabel(label) })),
		}));
	}
}

/** matchTerm over pre-normalized labels (same ranks, same first-best rule). */
function matchPrepared(
	labels: readonly { lang: string; label: string; normalized: string }[],
	normalizedQuery: string,
): { label: string; lang: string; rank: 0 | 1 | 2 } | null {
	let best: { label: string; lang: string; rank: 0 | 1 | 2 } | null = null;
	for (const { lang, label, normalized } of labels) {
		const rank = labelRank(normalized, normalizedQuery);
		if (rank === null) continue;
		if (best === null || rank < best.rank) best = { label, lang, rank };
		if (best.rank === 0) break;
	}
	return best;
}

/** One normalized label's rank for a query: 0 exact, 1 prefix, 2 substring, null no match. */
function labelRank(normalized: string, normalizedQuery: string): 0 | 1 | 2 | null {
	if (normalized === normalizedQuery) return 0;
	if (normalized.startsWith(normalizedQuery)) return 1;
	return normalized.includes(normalizedQuery) ? 2 : null;
}

/**
 * Collapse a candidate list to exactly one EXACT match when it is unambiguous:
 * one rank-0 candidate wins even when looser (prefix/substring) matches exist;
 * several rank-0 candidates are ambiguous. Returns null when there is no safe
 * single answer — the caller surfaces the candidates instead of guessing.
 */
export function pickUnambiguous(candidates: LabelCandidate[]): LabelCandidate | null {
	const exact = candidates.filter((candidate) => candidate.rank === 0);
	if (exact.length === 1) return exact[0] ?? null;
	if (exact.length === 0 && candidates.length === 1) return candidates[0] ?? null;
	return null;
}
