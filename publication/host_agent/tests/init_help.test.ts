/**
 * init/help.ts — EVERY STOP LINKS ITS FIX (clarity plan §3.5): the anchor rule, the closed set of
 * refusal ids, and that run.ts names each one (and no other). The ids ⇄ anchors census against
 * the troubleshooting page is the root gate test/unit/publication_host_operator_doc.test.ts; the
 * printed lines are tests/init_run.test.ts.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	DOCS_BASE,
	helpAnchor,
	helpLine,
	helpUrl,
	REFUSAL_IDS,
	TROUBLESHOOTING_URL,
} from '../src/provision/init/help';
import { jargonIn } from './fixtures/init_jargon';

const RUN = readFileSync(join(import.meta.dir, '..', 'src', 'provision', 'init', 'run.ts'), 'utf8');

test("the anchor rule: init- + the id, `.` and `_` as `-`; a per-file id has its family's entry", () => {
	expect(helpAnchor('host.os')).toBe('init-host-os');
	expect(helpAnchor('api_config.v1_db_transport')).toBe('init-api-config-v1-db-transport');
	expect(helpAnchor('web.vhost.5e816c0f')).toBe('init-web-vhost');
	expect(helpAnchor('web.vhost.')).toBe('init-web-vhost');
	expect(helpAnchor('refused.start')).toBe('init-refused-start');
	// eight hex characters only: a word that merely looks like one is kept
	expect(helpAnchor('pair.package')).toBe('init-pair-package');
});

test('the address: the published troubleshooting page, the anchor after it', () => {
	expect(TROUBLESHOOTING_URL).toBe(`${DOCS_BASE}/install/publication_host_troubleshooting/`);
	expect(helpUrl('host.os')).toBe(
		'https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-host-os',
	);
	expect(helpLine('refused.locked')).toBe(
		'what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-refused-locked',
	);
	// The address is not prose: no id is spelled in it as a word.
	for (const id of ['host.os', 'web.vhost.5e816c0f', 'pair.engine', ...REFUSAL_IDS])
		expect(jargonIn(helpLine(id)), id).toEqual([]);
});

test('the refusal ids are a closed set, each with its own anchor, and run.ts refuses with every one of them and nothing else', () => {
	expect(new Set(REFUSAL_IDS.map(helpAnchor)).size).toBe(REFUSAL_IDS.length);
	expect(REFUSAL_IDS.every((id) => /^refused\.[a-z]+$/.test(id))).toBe(true);
	const named = new Set(
		[...RUN.matchAll(/'(refused\.[a-z_]+)'/g)].map((match) => match[1] as string),
	);
	// readJson builds its two from the file it reads.
	expect(RUN).toContain('const id = `refused.${what}` as const;');
	for (const built of ['refused.draft', 'refused.declaration']) named.add(built);
	expect([...named].sort()).toEqual([...REFUSAL_IDS].sort());
	// No refusal is thrown without an id: the constructor takes it first, and `refuse(` always names one.
	expect(RUN).not.toMatch(/\brefuse\(\s*`/);
	expect(RUN).not.toMatch(/\brefuse\(\s*\.\.\./);
	expect(RUN).not.toMatch(/new Refusal\(EXIT\./);
});
