/**
 * RCY-063 — "Drop the link" (owner, 2026-12-13). A tag mark in a PUBLIC text
 * sink (svg glyph, reference, person, note) keeps its record address only when
 * the run's frontier admits the record (DIFF-C, RCY-242) AND the record is
 * PUBLISHED. An unpublished target is blanked exactly like a refused one: the
 * public page shows nothing for a link it cannot follow.
 *
 *   1. THE VERDICT (resolver textLinkVerdictOf), on a run context whose frontier
 *      admits every record (no principal) so publication alone decides:
 *      - a record whose flag says NO → refused; YES → kept;
 *      - a section the table node overrides unpublishable → refused, publishable → kept
 *        (the override wins over the record's own flag);
 *      - a record that does not exist / an id that is no address → refused (fail closed);
 *      - a run that skips the state check → kept.
 *      The frontier still decides first: a frontier refusal is refused even when published.
 *   2. THE SINKS: componentFnEnvOf.targetAllowed (parse_tag_to_html, the v5
 *      references) and rdfGraphEnvOf.textLinkAllowed (the subject IRI) ARE the
 *      verdict — a person mark addressing an unpublished record leaves with its
 *      payload emptied, the published control keeps it.
 *   3. CENSUS: every publicPublicationValue call in src/diffusion takes a TEXT-LINK
 *      verdict (closed set), never the bare frontier.
 *
 * Pure: the run's record / publication-tipo caches are pre-filled, so no database
 * and no ontology read is made (a miss would read — the stub has no table cache
 * entry for an unknown section, which throws on touch).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { withholdRefusedTagAddresses } from '../../src/core/components/component_text_area/tag_html.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { recordKey } from '../../src/diffusion/resolve/frontier_ledger.ts';
import {
	componentFnEnvOf,
	iriFrameLabelDepsOf,
	rdfGraphEnvOf,
	textLinkVerdictOf,
} from '../../src/diffusion/resolve/resolver.ts';

/** The flagged section (its own component_publication) and the overridden ones. */
const FLAGGED = 'zztlp1';
const PUBLICATION = 'zztlp9';
const OVERRIDDEN_NO = 'zztlp2';
const OVERRIDDEN_YES = 'zztlp3';

/** dd64: 1 = yes, 2 = no. */
const flagged = (sectionTipo: string, sectionId: number, flag: 1 | 2 | null): MatrixRecord => ({
	id: sectionId,
	section_id: sectionId,
	section_tipo: sectionTipo,
	columns: {
		relation:
			flag === null
				? {}
				: { [PUBLICATION]: [{ type: 'dd151', section_tipo: 'dd64', section_id: flag }] },
	},
	rawText: {},
});

/** A run context: frontier admits everything unless `frontier` pre-decides a key. */
function runContext(
	options: Record<string, unknown> = {},
	frontier: [string, boolean][] = [],
): never {
	return {
		plan: { langPolicy: { langs: ['lg-eng'] }, sections: [] },
		options,
		frontierTargetMemo: new Map(frontier),
		sectionPublishableOverride: new Map<string, boolean | null>([
			[OVERRIDDEN_NO, false],
			[OVERRIDDEN_YES, true],
			[FLAGGED, null],
		]),
		publicationTipoCache: new Map([
			[FLAGGED, PUBLICATION],
			[OVERRIDDEN_NO, PUBLICATION],
			[OVERRIDDEN_YES, PUBLICATION],
		]),
		recordCache: new Map<string, MatrixRecord | null>([
			[recordKey(FLAGGED, 1), flagged(FLAGGED, 1, 1)],
			[recordKey(FLAGGED, 2), flagged(FLAGGED, 2, 2)],
			[recordKey(FLAGGED, 3), flagged(FLAGGED, 3, null)],
			[recordKey(FLAGGED, 4), null],
			[recordKey(OVERRIDDEN_YES, 9), null],
			// the overrides win over the record's own flag
			[recordKey(OVERRIDDEN_NO, 1), flagged(OVERRIDDEN_NO, 1, 1)],
			[recordKey(OVERRIDDEN_YES, 1), flagged(OVERRIDDEN_YES, 1, 2)],
		]),
		tableCache: new Map(),
	} as never;
}

/** The top-level comma-separated arguments of a call's argument text (braces/parens nest). */
function topLevelArgs(text: string): string[] {
	const args: string[] = [];
	let depth = 0;
	let current = '';
	for (const char of text) {
		if ('({['.includes(char)) depth++;
		if (')}]'.includes(char)) depth--;
		if (char === ',' && depth === 0) {
			args.push(current.trim());
			current = '';
			continue;
		}
		current += char;
	}
	if (current.trim() !== '') args.push(current.trim());
	return args;
}

const person = (sectionTipo: string, sectionId: number) =>
	`[person-a-1-Ana-data:{'section_tipo':'${sectionTipo}','section_id':'${sectionId}','component_tipo':'zztlp5'}:data]`;

describe('RCY-063: a published text drops the link to an unpublished record', () => {
	test('the verdict: frontier AND published (flag, section override, missing, skip)', async () => {
		const verdict = textLinkVerdictOf(runContext());
		expect(await verdict(FLAGGED, 1)).toBe(true); // flag yes
		expect(await verdict(FLAGGED, 2)).toBe(false); // flag no
		expect(await verdict(FLAGGED, 3)).toBe(false); // no flag stored
		expect(await verdict(FLAGGED, 4)).toBe(false); // the record does not exist
		expect(await verdict(FLAGGED, '0940101')).toBe(false); // no record address
		expect(await verdict(OVERRIDDEN_NO, 1)).toBe(false); // override no beats flag yes
		expect(await verdict(OVERRIDDEN_YES, 1)).toBe(true); // override yes beats flag no
		// A run that skips the state check publishes every record: every link stays.
		const skipping = textLinkVerdictOf(runContext({ skipPublicationStateCheck: true }));
		expect(await skipping(FLAGGED, 2)).toBe(true);
		// RDA-835: neither the override nor the skip publishes a record that is not there.
		expect(await verdict(OVERRIDDEN_YES, 9)).toBe(false);
		expect(await skipping(FLAGGED, 4)).toBe(false);
		// The frontier decides first: published but refused is refused.
		const scoped = textLinkVerdictOf(
			runContext({ principal: { isGlobalAdmin: false } }, [[recordKey(FLAGGED, 1), false]]),
		);
		expect(await scoped(FLAGGED, 1)).toBe(false);
	});

	test('the sinks ARE the verdict: componentFnEnvOf.targetAllowed and the rdf subject IRI blank the unpublished target, keep the published one', async () => {
		const ctx = runContext();
		const sinks = {
			componentFn: componentFnEnvOf(ctx).targetAllowed,
			rdfSubject: rdfGraphEnvOf(ctx).textLinkAllowed,
			iriLabelText: iriFrameLabelDepsOf(ctx).textAllowed,
		};
		for (const [name, sink] of Object.entries(sinks)) {
			expect(sink, name).toBeDefined();
			const allowed = sink as (sectionTipo: string, sectionId: number) => Promise<boolean>;
			const text = `a ${person(FLAGGED, 2)} b ${person(FLAGGED, 1)}`;
			const out = await withholdRefusedTagAddresses(text, allowed);
			// the unpublished record's address is gone, the mark kept
			expect(out, name).not.toContain(`'section_id':'2'`);
			expect(out, name).toContain('[person-a-1-Ana-data::data]');
			// the published control keeps its address
			expect(out, name).toContain(`'section_id':'1'`);
		}
	});

	test('census: every publicPublicationValue call in src/diffusion takes a text-link verdict', () => {
		// EVERY file under src/diffusion (review fold: a caller in a new file must not escape)
		const root = new URL('../../src/diffusion/', import.meta.url);
		const files = [...new Bun.Glob('**/*.ts').scanSync(root.pathname)].map((file) => [
			file,
			readFileSync(new URL(file, root), 'utf8'),
		]);
		/** The verdicts a call may pass — each one IS textLinkVerdictOf (wired above / in the source). */
		const TEXT_LINK_VERDICTS = new Set([
			'textLinkVerdictOf(ctx)',
			'deps.textAllowed',
			'env.textLinkAllowed',
		]);
		let calls = 0;
		for (const [file, source] of files) {
			for (const match of (source as string).matchAll(/publicPublicationValue\(([\s\S]*?)\);/g)) {
				if ((source as string).slice(match.index - 22, match.index).includes('function')) continue;
				calls++;
				// arguments: record, tipo, model, provenance, VERDICT, options?
				const verdict = topLevelArgs(match[1] as string)[4] ?? '';
				expect(TEXT_LINK_VERDICTS.has(verdict), `${file}: verdict '${verdict}'`).toBe(true);
			}
		}
		expect(calls).toBeGreaterThanOrEqual(3);
		// `deps.textAllowed` / `env.textLinkAllowed` are verdicts only because every
		// place that FILLS them fills them with textLinkVerdictOf(ctx).
		let fills = 0;
		for (const [file, source] of files) {
			for (const match of (source as string).matchAll(
				/\b(textAllowed|textLinkAllowed|targetAllowed)\??:\s*([^\n]*[^;\s])\s*$/gm,
			)) {
				// a type annotation (`ComponentFnEnv['…']`, `(sectionTipo: string…`) is not a fill
				if (/^(?:[A-Z]|\(\w+: )/.test(match[2] ?? '')) continue;
				fills++;
				expect(match[2]?.trim(), `${file}: ${match[1]}`).toBe('textLinkVerdictOf(ctx),');
			}
		}
		expect(fills).toBeGreaterThanOrEqual(3);
	});
});
