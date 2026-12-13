/**
 * GATE — THE ONTOLOGY TOOLS' DEVELOPER REFERENCES ARE TIED TO THE HANDLERS
 * (RCY-335, the RCX-218 class: a reference page drifted from the code it
 * documents and no gate read it).
 *
 *   A. tool_ontology.md — every key the set_records_in_dd_ontology success
 *      payload carries (ontologyWriteResponse, called) is named in the action's
 *      Returns column, `held` included.
 *   B. tool_ontology_parser.md — the numbered steps of "The export pipeline"
 *      are the order runExportOntologies actually CALLS its io (a recording
 *      stub), both held checks included; and the refusal the page quotes is the
 *      one a held node produces.
 *   C. neither page calls the parser a JSON export / snapshot restore, and the
 *      tool_ontology_parser link points at its own page.
 */

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Principal } from '../../src/core/security/permissions.ts';
import type { ToolActionContext } from '../../src/core/tools/module.ts';
import { ontologyWriteResponse } from '../../tools/tool_ontology/server/tool_ontology.ts';
import {
	type OntologyExportIo,
	runExportOntologies,
} from '../../tools/tool_ontology_parser/server/tool_ontology_parser.ts';
import { refusalOf } from '../helpers/refusal.ts';

const DOCS = join(import.meta.dir, '../../docs/development/tools/reference');
const read = (page: string) => Bun.file(join(DOCS, page)).text();

const context = (options: Record<string, unknown>): ToolActionContext => ({
	principal: { isDeveloper: true } as unknown as Principal,
	userId: 77,
	options,
	background: false,
	requestId: 'rq',
});

describe('A. tool_ontology.md Returns names every payload key', () => {
	test('set_records_in_dd_ontology: summary, errors, held', async () => {
		const response = ontologyWriteResponse(
			{ ok: true, msg: 'OK', errors: [] },
			context({}),
			'test0',
		) as { data: Record<string, unknown> };
		const keys = Object.keys(response.data);
		expect(keys).toContain('held'); // non-vacuous: the key the page used to omit
		const row = (await read('tool_ontology.md'))
			.split('\n')
			.find((line) => line.startsWith('| `set_records_in_dd_ontology` |'));
		expect(row).toBeDefined();
		const returns = (row as string).split(' | ').at(-1) as string;
		expect(returns).toContain(`{ ${keys.join(', ')} }`);
	});
});

describe('B. tool_ontology_parser.md documents the order the export calls', () => {
	/** io method → the step label the page gives it. The held check runs twice. */
	const LABEL: Record<string, string[]> = {
		heldNodes: ['Held check (before any step).', 'Held check (after the dumps).'],
		updateOntologyInfo: ['Info stamp.'],
		exportToFile: ['Per-TLD COPY dumps'],
		exportPrivateListsToFile: ['Private lists'],
		exportOntologyInfo: ['`ontology.json`.'],
		exportLlmMap: ['LLM map'],
	};

	function recordingIo(calls: string[], held: string[] = []): OntologyExportIo {
		const io = (name: string) => async () => {
			calls.push(name);
			return { ok: true, msg: name, errors: [] };
		};
		return {
			updateOntologyInfo: async () => {
				calls.push('updateOntologyInfo');
				return true;
			},
			exportOntologyInfo: io('exportOntologyInfo'),
			exportToFile: io('exportToFile'),
			exportPrivateListsToFile: io('exportPrivateListsToFile'),
			exportLlmMap: io('exportLlmMap'),
			heldNodes: async () => {
				calls.push('heldNodes');
				return held;
			},
		};
	}

	async function documentedSteps(): Promise<string[]> {
		const page = await read('tool_ontology_parser.md');
		const section = page.split('### The export pipeline')[1]?.split('\n## ')[0] ?? '';
		return [...section.matchAll(/^\d+\. \*\*(.+?)\*\*/gm)].map((match) => match[1] as string);
	}

	test('the numbered steps are the call order (one tld)', async () => {
		const calls: string[] = [];
		await runExportOntologies(context({ selected_ontologies: ['zzdoc'] }), recordingIo(calls));
		const seen = new Map<string, number>();
		const expected = calls.map((name) => {
			const index = seen.get(name) ?? 0;
			seen.set(name, index + 1);
			return (LABEL[name] as string[])[index] as string;
		});
		expect(expected.length).toBe(7);
		expect(await documentedSteps()).toEqual(expected);
	});

	test('a held node refuses before any step — the refusal the page quotes', async () => {
		const calls: string[] = [];
		const refusal = await refusalOf(
			runExportOntologies(
				context({ selected_ontologies: ['zzdoc'] }),
				recordingIo(calls, ['zzdoc1 held']),
			),
		);
		expect(calls).toEqual(['heldNodes']);
		const quoted = 'Export refused (before any step)';
		expect(String(refusal.message)).toContain(quoted);
		expect(await read('tool_ontology_parser.md')).toContain(quoted);
	});
});

describe('C. no snapshot-restore wording; the link resolves to the parser page', () => {
	test('tool_ontology.md', async () => {
		const page = await read('tool_ontology.md');
		expect(page).not.toMatch(/JSON snapshot|records to JSON|from a snapshot/);
		expect(page).toContain('[`tool_ontology_parser`](tool_ontology_parser.md)');
		expect(page).not.toContain('[`tool_ontology_parser`](index.md)');
	});
});
