/**
 * client_component_lang_census — another component's language is changed through ONE door
 * (RCZ-243/255): component_common's switch, which reads the new language FIRST and puts
 * the old one back when the read is refused. A tool that writes `component.lang = x` and
 * refreshes leaves, on a refused read, the previous language's text under the new
 * language's name — and the next save stores it there. The outcome is the browser
 * suite's (test_component_lang_switch); this census keeps a new site off the side road.
 *
 * Judged: every write to `.lang` whose owner is not the writer itself (`self`, `this`)
 * nor a plain request/data object, which are named below.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { firstPartyClientFiles } from '../helpers/browser_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

const WRITE = /([\w.$\])]+)\.lang\s*=(?!=)/g;

/** The writer's own language, or an object that is not an instance (request, data, options). */
const NOT_ANOTHER_INSTANCE =
	/^(?:self|this|this\._context|rqo|options|search_options|instance_options|item)$/;

const codeOf = (source: string): string =>
	source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');

const writersIn = (source: string): string[] =>
	[...codeOf(source).matchAll(WRITE)]
		.map((match) => match[1] as string)
		.filter((owner) => !NOT_ANOTHER_INSTANCE.test(owner));

/** file → [owners written, why] */
const ALLOWED: Readonly<Record<string, readonly [readonly string[], string]>> = {
	'client/dedalo/core/common/js/common.js': [
		['component', 'component.context'],
		'the rebuild in a language: the read goes out with it, and its caller restores on refusal',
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
		expect(writersIn('self.lang = lang')).toEqual([]);
		expect(writersIn('if (component.lang===lang) {}')).toEqual([]);
		expect(writersIn('// component.lang = lang')).toEqual([]);
	});
});
