/**
 * G7 — the machine-name SAVE RULES and the RESTORE CONVERSION KERNEL
 * (src/core/ontology/machine_name_rules.ts, plan §4/§6,
 * WC-2026-11-04-ontology-machine-names). Pure, no database.
 *
 * The record-write chokepoint (src/core/section_record/machine_name_save.ts)
 * builds these states from the record under its row lock and acts on the
 * verdicts: a refused violation throws as a typed `ontology.machine_name_*`
 * error, a staged one commits (registered for its notice), the restore entries
 * write the conversion. Pinned here rule by rule: the scope (which writes the
 * rules read), the generic name grammar, every violation kind, the "introduced,
 * not inherited" policy with its write-scoped exceptions, the STAGE / STRICT
 * verdict split (owner decisions D4–D7: staged kinds commit on a user save, hard
 * kinds and the D5 emptying never do, strict refuses everything introduced), the
 * node configuration predicate and its projection builder (override flag,
 * override legacy rename, model_unresolved), the config_state entries, and
 * every outcome of the restore kernel (as_is on a legacy-shape node, dedupe,
 * move with and without rename, kept_current, ambiguous, the flag given back).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineNameInput } from '../../src/core/ontology/machine_name.ts';
import {
	type CanonicalNameState,
	CONFIG_DEFECT_KINDS,
	canonicalNameViolations,
	canonicalTransitionVerdict,
	canonicalTransitionViolation,
	convertRestoredMachineName,
	defectComponentsOf,
	flagFromItems,
	introducedViolation,
	introducedViolations,
	isStagedKind,
	legacyNameMove,
	machineNameFlagItems,
	machineNameFormatViolation,
	machineNameItems,
	machineNameScope,
	machineNameSectionScope,
	modelUnresolvedEntries,
	nodeConfigDefectEntries,
	nodeConfigDefects,
	nodeConfigDefectsFromInput,
	overrideNameViolations,
	type RestoreConversionInput,
} from '../../src/core/ontology/machine_name_rules.ts';

const canonical = (fields: Partial<CanonicalNameState>): CanonicalNameState => ({
	nameValues: [],
	flag: null,
	termItems: [],
	nameClass: false,
	...fields,
});

const kinds = (state: CanonicalNameState) => canonicalNameViolations(state).map((v) => v.kind);

describe('scope (no database)', () => {
	test('a canonical node section touching a rule key is in scope', () => {
		const triggers = ['ontology43', 'ontology44', 'ontology5', 'ontology6', 'ontology30'];
		// The loop below must assert something: every trigger key the rules read.
		expect(triggers.length).toBe(5);
		for (const key of triggers) {
			expect(machineNameScope('test0', [key])).toBe('canonical');
		}
	});
	test('other keys, other sections and the registry are out of scope', () => {
		expect(machineNameScope('test0', ['ontology16', 'ontology18'])).toBeNull();
		expect(machineNameScope('test3', ['ontology43'])).toBeNull();
		expect(machineNameScope('ontology35', ['ontology43'])).toBeNull();
		expect(machineNameScope('test0x', ['ontology43'])).toBeNull();
	});
	test('an override is in scope for its name, flag, overwrite link and Term (RCY-334)', () => {
		expect(machineNameScope('localontology0', ['ontology43'])).toBe('override');
		expect(machineNameScope('localontology0', ['ontology44'])).toBe('override');
		expect(machineNameScope('localontology0', ['ontology42'])).toBe('override');
		// the lg-spa Term is the kernel's rename rung while no ontology43 is stated
		expect(machineNameScope('localontology0', ['ontology5'])).toBe('override');
		expect(machineNameScope('localontology0', ['ontology16'])).toBeNull();
	});
});

describe('the generic name grammar (plan §4)', () => {
	test('a plain identifier, a QName and a non-ASCII name are valid', () => {
		for (const value of ['matrix_test', 'nmo:TestClass', 'número', 'a b']) {
			expect(machineNameFormatViolation(value)).toBeNull();
		}
	});
	test("'' is no name, never a format fault", () => {
		expect(machineNameFormatViolation('')).toBeNull();
	});
	test('surrounding whitespace and control characters are refused', () => {
		expect(machineNameFormatViolation(' table')).toBe('surrounding_whitespace');
		expect(machineNameFormatViolation('table ')).toBe('surrounding_whitespace');
		expect(machineNameFormatViolation('ta\tble')).toBe('control_character');
		expect(machineNameFormatViolation('table\n')).toBe('control_character');
		expect(machineNameFormatViolation('x\u007f')).toBe('control_character');
		expect(machineNameFormatViolation('x\u0085')).toBe('control_character');
	});
});

describe('canonical violations', () => {
	test('a flag-yes node with its name is valid', () => {
		expect(kinds(canonical({ flag: true, nameValues: ['matrix_x'], nameClass: true }))).toEqual([]);
	});
	test('a label node with no name is valid', () => {
		expect(kinds(canonical({ flag: false, termItems: [{ lang: 'lg-eng', value: 'L' }] }))).toEqual(
			[],
		);
	});
	test('several distinct names are `invalid` (single_value); equal copies are one name', () => {
		const several = canonicalNameViolations(canonical({ flag: true, nameValues: ['a', 'b'] }));
		expect(several).toEqual([{ kind: 'invalid', rule: 'single_value' }]);
		expect(kinds(canonical({ flag: true, nameValues: ['a', 'a', ''] }))).toEqual([]);
	});
	test('flag No + a name is `without_flag`', () => {
		expect(kinds(canonical({ flag: false, nameValues: ['x'] }))).toEqual(['without_flag']);
	});
	test('an unset flag reads as the classification (bridge rung)', () => {
		expect(kinds(canonical({ flag: null, nameValues: ['x'], nameClass: false }))).toEqual([
			'without_flag',
		]);
		expect(kinds(canonical({ flag: null, nameValues: ['x'], nameClass: true }))).toEqual([]);
	});
	test('flag Yes with no derivable name is `required`', () => {
		expect(kinds(canonical({ flag: true }))).toEqual(['required']);
		// several distinct label candidates are a collision, never a guess
		expect(
			kinds(
				canonical({
					flag: true,
					termItems: [
						{ lang: 'lg-eng', value: 'a' },
						{ lang: 'lg-fra', value: 'b' },
					],
				}),
			),
		).toEqual(['required']);
	});
	test('the bridge: a name still in ontology5 lg-spa (or, flag unset, a single value) satisfies `required`', () => {
		expect(kinds(canonical({ flag: true, termItems: [{ lang: 'lg-spa', value: 't' }] }))).toEqual(
			[],
		);
		expect(
			kinds(
				canonical({ flag: null, nameClass: true, termItems: [{ lang: 'lg-eng', value: 't' }] }),
			),
		).toEqual([]);
		// a node STATING its flag is past the legacy shape: a lone non-spa value is a stray label
		expect(kinds(canonical({ flag: true, termItems: [{ lang: 'lg-eng', value: 't' }] }))).toEqual([
			'required',
		]);
	});
	test('D12: flag No on a name-class node is `flag_mismatch`', () => {
		expect(kinds(canonical({ flag: false, nameClass: true }))).toEqual(['flag_mismatch']);
		// …and it may STAGE its name (the way out): no `without_flag` on a name-class node
		expect(kinds(canonical({ flag: false, nameClass: true, nameValues: ['t'] }))).toEqual([
			'flag_mismatch',
		]);
		// an unset flag follows the classification: no mismatch
		expect(kinds(canonical({ flag: null, nameClass: true, nameValues: ['t'] }))).toEqual([]);
	});
});

describe('RCY-334: the grammar judges the DERIVED name, not only ontology43', () => {
	const spa = (value: string) => ({ lang: 'lg-spa', value });
	test('a flag-Yes node whose lg-spa Term derives a malformed name is `invalid`', () => {
		expect(canonicalNameViolations(canonical({ flag: true, termItems: [spa('Título ')] }))).toEqual(
			[{ kind: 'invalid', rule: 'surrounding_whitespace' }],
		);
		expect(
			canonicalNameViolations(canonical({ flag: null, nameClass: true, termItems: [spa('a\tb')] })),
		).toEqual([{ kind: 'invalid', rule: 'control_character' }]);
	});
	test("an unconverted override's lg-spa rename is judged at the projection too", () => {
		expect(
			nodeConfigDefectsFromInput({
				componentValues: ['good_name'],
				overrideLegacyName: ['Título '],
				canonicalFlag: true,
				overrideFlag: null,
				termItems: [],
				nameClass: true,
			}).map((defect) => defect.kind),
		).toEqual(['invalid']);
	});
	test('CONTROL — a label node (flag No) keeps any Term; a stated ontology43 wins over lg-spa', () => {
		expect(kinds(canonical({ flag: false, termItems: [spa('Título ')] }))).toEqual([]);
		expect(
			kinds(canonical({ flag: true, nameValues: ['titulo'], termItems: [spa('Título ')] })),
		).toEqual([]);
	});
	test("an override's lg-spa Term on a flag-Yes node obeys the grammar while it states no ontology43", () => {
		const state = (fields: { nameValues?: string[]; nodeFlag: boolean | null }) => ({
			nameValues: fields.nameValues ?? [],
			overrideFlag: null,
			nodeFlag: fields.nodeFlag,
			legacyName: ['Título '],
		});
		expect(overrideNameViolations(state({ nodeFlag: true }))).toEqual([
			{ kind: 'invalid', rule: 'surrounding_whitespace' },
		]);
		// a label node: the Term is a label; a stated ontology43: the Term is no rename
		expect(overrideNameViolations(state({ nodeFlag: false }))).toEqual([]);
		expect(overrideNameViolations(state({ nodeFlag: true, nameValues: ['titulo'] }))).toEqual([]);
	});
});

describe('override violations', () => {
	test('an override may not state another flag than its node', () => {
		expect(
			overrideNameViolations({ nameValues: [], overrideFlag: false, nodeFlag: true }).map(
				(v) => v.kind,
			),
		).toEqual(['override_flag']);
		expect(overrideNameViolations({ nameValues: [], overrideFlag: true, nodeFlag: true })).toEqual(
			[],
		);
	});
	test('an override name on a label node is `without_flag`; on a name node it replaces', () => {
		expect(
			overrideNameViolations({ nameValues: ['x'], overrideFlag: null, nodeFlag: false }).map(
				(v) => v.kind,
			),
		).toEqual(['without_flag']);
		expect(
			overrideNameViolations({ nameValues: ['x'], overrideFlag: null, nodeFlag: true }),
		).toEqual([]);
	});
	test('an override naming no node is checked for the grammar only', () => {
		expect(
			overrideNameViolations({ nameValues: [' x'], overrideFlag: false, nodeFlag: null }).map(
				(v) => v.kind,
			),
		).toEqual(['invalid']);
	});
});

describe('the refusal policy: introduced, not inherited', () => {
	const required = [{ kind: 'required' as const }];
	test('a violation the write introduced is refused', () => {
		expect(introducedViolation([], required, false)).toEqual(required[0] as never);
	});
	test('a violation the record already had is not refused for an unrelated write', () => {
		expect(introducedViolation(required, required, false)).toBeNull();
		expect(
			introducedViolation([{ kind: 'without_flag' }], [{ kind: 'without_flag' }], false),
		).toBeNull();
	});
	test('a write that restates a bad name is refused even when the record had one', () => {
		expect(
			introducedViolation([{ kind: 'without_flag' }], [{ kind: 'without_flag' }], true),
		).toEqual({ kind: 'without_flag' });
		const invalid = [{ kind: 'invalid' as const, rule: 'surrounding_whitespace' as const }];
		expect(introducedViolation(invalid, invalid, true)).toEqual(invalid[0] as never);
	});
	test('a write that fixes the record passes', () => {
		expect(introducedViolation(required, [], false)).toBeNull();
	});
	test('the editor order works one field at a time: label → flag Yes → name', () => {
		const label = canonical({ flag: false, termItems: [{ lang: 'lg-spa', value: 'matrix_x' }] });
		const flagged = { ...label, flag: true };
		const named = { ...flagged, nameValues: ['matrix_x'] };
		expect(
			introducedViolation(canonicalNameViolations(label), canonicalNameViolations(flagged), false),
		).toBeNull();
		expect(
			introducedViolation(canonicalNameViolations(flagged), canonicalNameViolations(named), true),
		).toBeNull();
	});
	test('a name-class node at flag No: the name is staged first, then flag Yes', () => {
		const mismatch = canonical({ flag: false, nameClass: true });
		const staged = { ...mismatch, nameValues: ['body_references'] };
		const fixed = { ...staged, flag: true };
		expect(canonicalTransitionViolation(mismatch, staged, true)).toBeNull();
		expect(canonicalTransitionViolation(staged, fixed, false)).toBeNull();
		// the reverse order is refused: flag Yes with no name (no lg-spa left, D16)
		expect(canonicalTransitionViolation(mismatch, { ...mismatch, flag: true }, false)?.kind).toBe(
			'required',
		);
	});
	test('emptying a stated name on a flag-Yes node is refused — a stray label never takes over', () => {
		// a converted dd853: the name in ontology43, the Basque stray kept as a label (D3)
		const converted = canonical({
			flag: true,
			nameClass: true,
			nameValues: ['body_references'],
			termItems: [{ lang: 'lg-eus', value: 'Berria' }],
		});
		const cleared = { ...converted, nameValues: [] };
		expect(canonicalTransitionViolation(converted, cleared, false)?.kind).toBe('required');
		// …even where lg-spa would still derive a name: emptying is write-scoped
		const withSpa = {
			...converted,
			termItems: [...converted.termItems, { lang: 'lg-spa', value: 'body_references' }],
		};
		expect(canonicalTransitionViolation(withSpa, { ...withSpa, nameValues: [] }, false)?.kind).toBe(
			'required',
		);
		// a rename in one write is not emptying
		expect(
			canonicalTransitionViolation(converted, { ...converted, nameValues: ['body_refs'] }, true),
		).toBeNull();
	});
	test('the wrong order is refused with the guidance kind: name first on a flag-No node', () => {
		const label = canonical({ flag: false });
		const named = { ...label, nameValues: ['x'] };
		expect(
			introducedViolation(canonicalNameViolations(label), canonicalNameViolations(named), true)
				?.kind,
		).toBe('without_flag');
	});
	test('D12: a model change to a name model under flag No is refused', () => {
		const before = canonical({ flag: false, nameClass: false });
		const after = { ...before, nameClass: true };
		expect(
			introducedViolation(canonicalNameViolations(before), canonicalNameViolations(after), false)
				?.kind,
		).toBe('flag_mismatch');
	});
	test('clearing the name of a flag-Yes node is refused once nothing else derives it', () => {
		const before = canonical({ flag: true, nameValues: ['x'] });
		const after = { ...before, nameValues: [] };
		expect(
			introducedViolation(canonicalNameViolations(before), canonicalNameViolations(after), false)
				?.kind,
		).toBe('required');
	});
});

describe('the verdict: stage vs strict (D4–D7)', () => {
	const staged = (v: { staged: { kind: string }[] }) => v.staged.map((violation) => violation.kind);
	test('D4: the staged kinds are the multi-field state rules; invalid and override_flag are hard', () => {
		expect(isStagedKind('without_flag')).toBe(true);
		expect(isStagedKind('required')).toBe(true);
		expect(isStagedKind('flag_mismatch')).toBe(true);
		expect(isStagedKind('invalid')).toBe(false);
		expect(isStagedKind('override_flag')).toBe(false);
	});
	test('Yes→No on a label-class node, flag first: staged `without_flag`, then the name empties clean', () => {
		const named = canonical({ flag: true, nameValues: ['x'] });
		const flagNo = { ...named, flag: false };
		const stageFlag = canonicalTransitionVerdict(named, flagNo, false, 'stage');
		expect(stageFlag.refuse).toBeNull();
		expect(staged(stageFlag)).toEqual(['without_flag']);
		// the same write is refused on a strict door (today's behaviour, D7)
		expect(canonicalTransitionVerdict(named, flagNo, false, 'strict')).toEqual({
			refuse: { kind: 'without_flag' },
			staged: [],
		});
		// then emptying the name on the flag-No node fixes it: nothing staged, nothing refused
		expect(
			canonicalTransitionVerdict(flagNo, { ...flagNo, nameValues: [] }, false, 'stage'),
		).toEqual({ refuse: null, staged: [] });
	});
	test('D5: emptying a stated name while the flag stays Yes is refused in BOTH modes', () => {
		const named = canonical({ flag: true, nameValues: ['x'] });
		const emptied = { ...named, nameValues: [] };
		for (const mode of ['stage', 'strict'] as const) {
			expect(canonicalTransitionVerdict(named, emptied, false, mode).refuse?.kind).toBe('required');
		}
		// …even where lg-spa would still derive a name (a stated flag keeps the rung live)
		const withSpa = { ...named, termItems: [{ lang: 'lg-spa', value: 'x' }] };
		expect(
			canonicalTransitionVerdict(withSpa, { ...withSpa, nameValues: [] }, false, 'stage').refuse
				?.kind,
		).toBe('required');
	});
	test('flag Yes before the name stages `required`; the name then completes it', () => {
		const label = canonical({ flag: false });
		const flagged = { ...label, flag: true };
		const verdict = canonicalTransitionVerdict(label, flagged, false, 'stage');
		expect(verdict.refuse).toBeNull();
		expect(staged(verdict)).toEqual(['required']);
		expect(canonicalTransitionVerdict(label, flagged, false, 'strict').refuse?.kind).toBe(
			'required',
		);
		expect(
			canonicalTransitionVerdict(flagged, { ...flagged, nameValues: ['x'] }, true, 'stage'),
		).toEqual({ refuse: null, staged: [] });
	});
	test('a name-class node: flag No (D12) and a model change to a name model stage `flag_mismatch`', () => {
		const named = canonical({ flag: true, nameClass: true, nameValues: ['matrix_x'] });
		const verdict = canonicalTransitionVerdict(named, { ...named, flag: false }, false, 'stage');
		expect(verdict.refuse).toBeNull();
		expect(staged(verdict)).toEqual(['flag_mismatch']);
		const label = canonical({ flag: false, nameClass: false });
		expect(
			staged(canonicalTransitionVerdict(label, { ...label, nameClass: true }, false, 'stage')),
		).toEqual(['flag_mismatch']);
		expect(
			canonicalTransitionVerdict(label, { ...label, nameClass: true }, false, 'strict').refuse
				?.kind,
		).toBe('flag_mismatch');
	});
	test('a hard kind is refused on a user save too: a malformed name, several names', () => {
		const node = canonical({ flag: true, nameValues: ['x'] });
		expect(
			canonicalTransitionVerdict(node, { ...node, nameValues: [' x'] }, true, 'stage').refuse,
		).toEqual({ kind: 'invalid', rule: 'surrounding_whitespace' });
		expect(
			canonicalTransitionVerdict(node, { ...node, nameValues: ['x', 'y'] }, true, 'stage').refuse,
		).toEqual({ kind: 'invalid', rule: 'single_value' });
	});
	test('a write restating a name on a flag-No label node stages `without_flag` (write-scoped)', () => {
		const stray = canonical({ flag: false, nameValues: ['x'] });
		expect(
			staged(canonicalTransitionVerdict(stray, { ...stray, nameValues: ['y'] }, true, 'stage')),
		).toEqual(['without_flag']);
		// an unrelated write on the same defective record stages nothing (inherited)
		expect(
			canonicalTransitionVerdict(
				stray,
				{ ...stray, termItems: [{ lang: 'lg-eng', value: 'L' }] },
				false,
				'stage',
			),
		).toEqual({ refuse: null, staged: [] });
	});
	test('a pre-existing defect never blocks a strict door (a delete is not hostage to a staged edit)', () => {
		const defective = canonical({ flag: false, nameValues: ['x'] });
		expect(
			canonicalTransitionVerdict(defective, { ...defective, nameClass: false }, false, 'strict'),
		).toEqual({ refuse: null, staged: [] });
	});
	test('introducedViolations lists every introduced kind; introducedViolation is its first', () => {
		const after = [{ kind: 'without_flag' as const }, { kind: 'flag_mismatch' as const }];
		expect(introducedViolations([], after, false)).toEqual(after);
		expect(introducedViolations([{ kind: 'without_flag' }], after, false)).toEqual([
			{ kind: 'flag_mismatch' },
		]);
		expect(introducedViolation([], after, false)).toEqual({ kind: 'without_flag' });
	});
	test('canonicalTransitionViolation is the strict refusal', () => {
		const label = canonical({ flag: false });
		expect(canonicalTransitionViolation(label, { ...label, flag: true }, false)?.kind).toBe(
			'required',
		);
	});
});

describe('the node configuration predicate and its builders', () => {
	const input = (fields: Partial<MachineNameInput>): MachineNameInput => ({
		componentValues: null,
		canonicalFlag: null,
		overrideFlag: null,
		termItems: null,
		nameClass: false,
		overrideLegacyName: null,
		...fields,
	});
	const kindsOf = (defects: { kind: string }[]) => defects.map((defect) => defect.kind);
	test('the predicate is every canonical kind, staged and hard alike', () => {
		expect(kindsOf(nodeConfigDefects(canonical({ flag: false, nameValues: ['x'] })))).toEqual([
			'without_flag',
		]);
		expect(kindsOf(nodeConfigDefects(canonical({ flag: true, nameValues: [' x'] })))).toEqual([
			'invalid',
		]);
		expect(nodeConfigDefects(canonical({ flag: true, nameValues: ['x'] }))).toEqual([]);
	});
	test('the projection builder reads the parser input: a consistent node has no defect', () => {
		expect(
			nodeConfigDefectsFromInput(input({ componentValues: ['x'], canonicalFlag: true })),
		).toEqual([]);
		expect(
			kindsOf(nodeConfigDefectsFromInput(input({ componentValues: ['x'], canonicalFlag: false }))),
		).toEqual(['without_flag']);
		expect(kindsOf(nodeConfigDefectsFromInput(input({ canonicalFlag: true })))).toEqual([
			'required',
		]);
	});
	test("an unconverted override's lg-spa rename satisfies `required` (the kernel's first rung)", () => {
		expect(
			nodeConfigDefectsFromInput(input({ canonicalFlag: true, overrideLegacyName: ['x'] })),
		).toEqual([]);
	});
	test('an override stating another flag than the node is `override_flag`', () => {
		expect(
			kindsOf(
				nodeConfigDefectsFromInput(
					input({ componentValues: ['x'], canonicalFlag: true, overrideFlag: false }),
				),
			),
		).toEqual(['override_flag']);
		expect(
			nodeConfigDefectsFromInput(
				input({ componentValues: ['x'], canonicalFlag: true, overrideFlag: true }),
			),
		).toEqual([]);
	});
	test('`model_unresolved` only when the model is given and its name resolves to nothing', () => {
		const ok = input({ componentValues: ['x'], canonicalFlag: true });
		expect(nodeConfigDefectsFromInput(ok)).toEqual([]);
		expect(nodeConfigDefectsFromInput(ok, { modelTipo: 'dd6', model: 'section' })).toEqual([]);
		expect(nodeConfigDefectsFromInput(ok, { modelTipo: null, model: null })).toEqual([]);
		expect(nodeConfigDefectsFromInput(ok, { modelTipo: 'dd6', model: null })).toEqual([
			{ kind: 'model_unresolved', values: ['dd6'] },
		]);
	});
	test('config_state entries: one per kind, with the components to fix', () => {
		expect(
			nodeConfigDefectEntries('canonical', [{ kind: 'without_flag' }, { kind: 'flag_mismatch' }]),
		).toEqual([
			{ kind: 'without_flag', components: ['ontology43', 'ontology44'] },
			{ kind: 'flag_mismatch', components: ['ontology44', 'ontology6', 'ontology30'] },
		]);
		expect(nodeConfigDefectEntries('override', [{ kind: 'override_flag' }])).toEqual([
			{ kind: 'override_flag', components: ['ontology44'] },
		]);
		expect(nodeConfigDefectEntries('canonical', [])).toEqual([]);
	});
	test('defectComponentsOf: the components a config entry can name, pinned literally', () => {
		// The stamp's read-grant set (machine_name_save.ts STAMP_COMPONENTS) and the G6 deny
		// loop (ontology_node_staged_config_native) are derived from it; this literal pin is
		// what makes a change to it a deliberate edit.
		expect(defectComponentsOf('canonical')).toEqual([
			'ontology43',
			'ontology44',
			'ontology6',
			'ontology30',
		]);
		expect(defectComponentsOf('override')).toEqual(['ontology43', 'ontology44']);
		const unresolved = modelUnresolvedEntries([{ kind: 'model_unresolved', values: ['dd6'] }]);
		expect(unresolved.flatMap((entry) => entry.components)).toEqual(['ontology6']);
	});
	test('every defect kind has its client sentence AND its label — and nothing else does', () => {
		// The client repeats the kind list (ontology_config_banner.js KIND_LABELS, static
		// get_label references for labels_tripwire); a kind added here without it would
		// render as its raw identifier. Both sets must EQUAL the server's.
		const root = join(import.meta.dir, '..', '..');
		const banner = readFileSync(
			join(root, 'client/dedalo/core/section/js/ontology_config_banner.js'),
			'utf8',
		);
		const block = banner.match(/const KIND_LABELS = Object\.freeze\(\{([\s\S]*?)\n\}\)/);
		expect(block, 'KIND_LABELS block').not.toBeNull();
		const entries = [
			...(block?.[1] ?? '').matchAll(/^\t(\w+)\s*:\s*\(\)\s*=>\s*get_label\.(\w+)/gm),
		];
		const clientKinds = entries.map((match) => match[1]).sort();
		expect(clientKinds).toEqual([...CONFIG_DEFECT_KINDS].sort());
		for (const match of entries) expect(match[2]).toBe(`ontology_config_kind_${match[1]}`);
		const master = JSON.parse(
			readFileSync(join(root, 'src/core/labels/master.json'), 'utf8'),
		) as Record<string, unknown>;
		const labelKinds = Object.keys(master)
			.filter((key) => key.startsWith('ontology_config_kind_'))
			.map((key) => key.slice('ontology_config_kind_'.length))
			.sort();
		expect(labelKinds).toEqual([...CONFIG_DEFECT_KINDS].sort());
	});
	test('the section scope judges a whole record, whatever key', () => {
		expect(machineNameSectionScope('test0')).toBe('canonical');
		expect(machineNameSectionScope('localontology0')).toBe('override');
		expect(machineNameSectionScope('test3')).toBeNull();
	});
});

describe('the restore conversion kernel (TM doors are never refused)', () => {
	const input = (fields: {
		termItems?: RestoreConversionInput['restored']['termItems'];
		nameValues?: string[];
		flag?: boolean | null;
		currentName?: string[];
		currentFlag?: boolean | null;
		nameClass?: boolean;
	}): RestoreConversionInput => ({
		restored: {
			termItems: fields.termItems ?? [],
			nameValues: fields.nameValues ?? [],
			flag: fields.flag ?? null,
		},
		current: { nameValues: fields.currentName ?? [], flag: fields.currentFlag ?? null },
		nameClass: fields.nameClass ?? true,
	});
	const spa = (value: string, id = 1) => ({ id, lang: 'lg-spa', value });
	const eng = (value: string, id = 2) => ({ id, lang: 'lg-eng', value });

	test('a node still in the legacy shape is restored as is (no single node converts ahead of P4)', () => {
		expect(convertRestoredMachineName(input({ termItems: [spa('t')] }))).toEqual({
			outcome: 'as_is',
			renamed: false,
		});
	});
	test('a legacy lg-spa equal to the name leaves ontology5 (lossless)', () => {
		const out = convertRestoredMachineName(
			input({
				termItems: [spa('t'), eng('Label')],
				nameValues: ['t'],
				flag: true,
				currentName: ['t'],
				currentFlag: true,
			}),
		);
		expect(out).toEqual({ outcome: 'deduplicated', termItems: [eng('Label')], renamed: false });
	});
	test('a restored legacy name moves into ontology43 — a rename from history is flagged', () => {
		const out = convertRestoredMachineName(
			input({ termItems: [spa('old'), eng('L')], currentName: ['new'], currentFlag: true }),
		);
		expect(out).toEqual({
			outcome: 'moved',
			termItems: [eng('L')],
			machineName: 'old',
			renamed: true,
			flag: true,
		});
	});
	test('a restored state without any name keeps the current one (never leaves flag Yes nameless)', () => {
		const out = convertRestoredMachineName(
			input({ termItems: [eng('L')], currentName: ['t'], currentFlag: true }),
		);
		expect(out).toEqual({ outcome: 'kept_current', machineName: 't', renamed: false, flag: true });
	});
	test('several lg-spa values, or lg-spa differing from a restored name, are left and reported', () => {
		expect(
			convertRestoredMachineName(
				input({ termItems: [spa('a'), spa('b', 3)], currentName: ['t'], currentFlag: true }),
			).outcome,
		).toBe('ambiguous');
		expect(
			convertRestoredMachineName(
				input({
					termItems: [spa('a')],
					nameValues: ['b'],
					flag: true,
					currentName: ['b'],
					currentFlag: true,
				}),
			),
		).toEqual({ outcome: 'ambiguous', renamed: false });
	});
	test('a restored state missing the flag gets the node flag back; a label node keeps its lg-spa', () => {
		expect(
			convertRestoredMachineName(
				input({ termItems: [spa('Etiqueta')], currentFlag: false, nameClass: false }),
			),
		).toEqual({ outcome: 'as_is', renamed: false, flag: false });
	});
	test('legacyNameMove is the L class: one lg-spa value moves, several do not', () => {
		expect(legacyNameMove([spa('t'), eng('L')])).toEqual({ name: 't', termItems: [eng('L')] });
		expect(legacyNameMove([spa('a'), spa('b', 3)])).toBeNull();
		expect(legacyNameMove([eng('L')])).toBeNull();
	});
});

describe('stored shapes', () => {
	test('a name is one lg-nolan literal; a flag is the dd64 locator; flags read back', () => {
		expect(machineNameItems('t')).toEqual([{ id: 1, lang: 'lg-nolan', value: 't' }]);
		expect(flagFromItems(machineNameFlagItems(true))).toBe(true);
		expect(flagFromItems(machineNameFlagItems(false))).toBe(false);
		expect(flagFromItems(null)).toBeNull();
		expect(machineNameFlagItems(true)[0]).toMatchObject({
			section_tipo: 'dd64',
			type: 'dd151',
			from_component_tipo: 'ontology44',
		});
	});
});
