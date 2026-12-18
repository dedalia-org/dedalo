/**
 * client_component_lang_census — another component's language is changed through ONE door
 * (RCZ-243/255): component_common's switch, which reads the new language FIRST and puts
 * the old one back when the read is refused. A tool that writes `component.lang = x` and
 * refreshes leaves, on a refused read, the previous language's text under the new
 * language's name — and the next save stores it there. The outcome is the browser
 * suite's (test_component_lang_switch); this census keeps a new site off the side road.
 *
 * Judged: every write to `.lang` whose owner is not the writer itself (`self`, `this`). The
 * ones that write a request, an options object or a data item are named by file, never by
 * variable name: an instance may be called `item` too.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { firstPartyClientFiles } from '../helpers/browser_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

const WRITE = /([\w.$\])]+)\.lang\s*=(?!=)/g;

/** The writer's own language. Any other owner is judged, whatever it is called. */
const OWN = /^(?:self|this|this\._context)$/;

const codeOf = (source: string): string =>
	source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');

const writersIn = (source: string): string[] =>
	[...codeOf(source).matchAll(WRITE)]
		.map((match) => match[1] as string)
		.filter((owner) => !OWN.test(owner));

/** file → [owners written, why] */
const ALLOWED: Readonly<Record<string, readonly [readonly string[], string]>> = {
	'client/dedalo/core/common/js/common.js': [
		['component', 'component.context'],
		'the rebuild in a language: the read goes out with it, and its caller restores on refusal',
	],
	'client/dedalo/core/section/js/build_graph_data.js': [['rqo'], 'a request about to be sent'],
	'client/dedalo/core/search/js/search.js': [['search_options'], 'the options of a search'],
	'client/dedalo/core/common/js/instances.js': [
		['options', 'options'],
		'the options an instance is about to be created with',
	],
	'client/dedalo/core/component_common/js/dataframe.js': [
		['instance_options'],
		'the options an instance is about to be created with',
	],
	'tools/tool_time_machine/js/tool_time_machine.js': [
		['item'],
		'a data item: its language, not an instance',
	],
	'client/dedalo/core/component_common/js/component_common.js': [
		['component'],
		'the door itself (set, read, restore)',
	],
	'tools/tool_time_machine/js/render_tool_time_machine.js': [
		['self.main_element'],
		'the tool reloads whole in the new language; its preview saves nothing in that state',
	],
};

describe("another component's language is changed through one door (RCZ-243)", () => {
	test('every writer is one of the named ones', async () => {
		const found: Record<string, readonly string[]> = {};
		const files = firstPartyClientFiles();
		expect(files.length).toBeGreaterThan(300);
		for (const file of files) {
			const writers = writersIn(await Bun.file(join(REPO_ROOT, file)).text());
			if (writers.length > 0) found[file] = writers;
		}
		expect(found).toEqual(
			Object.fromEntries(Object.entries(ALLOWED).map(([file, [owners]]) => [file, owners])),
		);
	});

	test('planted control: the old tool spellings are caught', () => {
		expect(writersIn('component.lang = lang')).toEqual(['component']);
		expect(writersIn('self.transcription_component.lang = e.target.value')).toEqual([
			'self.transcription_component',
		]);
		expect(writersIn('self.ar_instances[0].lang\t= lang')).toHaveLength(1);
		expect(writersIn('for (const item of self.ar_instances) { item.lang = lang }')).toEqual([
			'item',
		]);
		expect(writersIn('self.lang = lang')).toEqual([]);
		expect(writersIn('if (component.lang===lang) {}')).toEqual([]);
		expect(writersIn('// component.lang = lang')).toEqual([]);
	});
});
