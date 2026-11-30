/**
 * ONE GRAMMAR FOR A MARIADB DATABASE NAME (review 2c8d3d9bb9 F8). Three doors read a name and each
 * had its own alphabet: the draft and the API configurations (`[A-Za-z0-9_.@-]{1,80}`), init's
 * reading of `SHOW DATABASES`, and the agent's release install, which repeated a name from a v2
 * health answer only under `[A-Za-z0-9_$]{1,64}` — a database init had accepted (`web-museo`) was
 * never named when the release could not read it.
 *
 * Held: the three are the SAME object (exec_contract.ts DATABASE_NAME), by reference where the
 * grammar is exported and by what each door does with a matrix of names; the limits are MariaDB's
 * (measured, 12.2: `.`, `@`, `-` valid in a backtick-quoted name; 64 characters, ERROR 1102 at 65);
 * and no door keeps a regex of its own.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATABASE_NAME } from '../src/provision/exec_contract';
import {
	databaseNamesProblem,
	readOnlyAccountStatements,
	VALUE_GRAMMARS,
} from '../src/provision/init/api_config';
import { createDatabaseStatement, parseDatabases } from '../src/provision/init/grants';
import { unreadableDatabases } from '../src/releases/install';

/** Names a museum could give a database, and ones no door may take. */
const NAMES: readonly string[] = [
	'web',
	'web_museo',
	'web-museo',
	'web.museo',
	'web@museo',
	'9web',
	'W',
	'a'.repeat(64),
	// refused by every door
	'a'.repeat(65),
	'a'.repeat(80),
	'',
	'web museo',
	'web$museo',
	'web`museo',
	"web'museo",
	'web"museo',
	'web\\museo',
	'web/museo',
	'web;drop',
	'web\nmuseo',
	'wéb',
	'web%',
	'web*',
];

describe('the one database-name grammar', () => {
	test('the draft and the API configurations use the very same object', () => {
		expect(VALUE_GRAMMARS.db).toBe(DATABASE_NAME);
		expect(DATABASE_NAME.source).toBe('^[A-Za-z0-9_.@-]{1,64}$');
		expect(DATABASE_NAME.flags).toBe('');
	});

	test('every door takes exactly the names the grammar takes — the draft, SHOW DATABASES, and the v2 health answer', () => {
		const taken = NAMES.filter((name) => DATABASE_NAME.test(name));
		expect(taken).toEqual([
			'web',
			'web_museo',
			'web-museo',
			'web.museo',
			'web@museo',
			'9web',
			'W',
			'a'.repeat(64),
		]);
		// The draft's `databases` block (and through it the v1 and v2 configuration files).
		expect(NAMES.filter((name) => databaseNamesProblem({ v2: [name] }) === null)).toEqual(taken);
		expect(NAMES.filter((name) => databaseNamesProblem({ v1: name }) === null)).toEqual(taken);
		// init, reading what MariaDB lists (one name per row; a row with a line break is two rows).
		const listable = NAMES.filter((name) => !name.includes('\n'));
		expect(listable.filter((name) => parseDatabases(`${name}\n`).length === 1)).toEqual(taken);
		// The agent, repeating the databases a release's own health answer says it cannot read.
		const body = JSON.stringify({
			databases: Object.fromEntries(NAMES.map((name) => [name, 'error'])),
		});
		expect(unreadableDatabases(body)).toEqual([...taken].sort().slice(0, 16));
	});

	test('the measured defect: a database init accepts is named when the release cannot read it', () => {
		for (const name of ['web-museo', 'web.museo', 'web@museo']) {
			expect(databaseNamesProblem({ v2: [name] })).toBeNull();
			expect(unreadableDatabases(JSON.stringify({ databases: { [name]: 'error' } }))).toEqual([
				name,
			]);
		}
		// And the other direction: what the agent would repeat, init would have accepted.
		expect(unreadableDatabases('{"databases":{"web$museo":"error"}}')).toEqual([]);
	});

	test('the statements init prints carry every such name between backticks, where none of its signs means anything', () => {
		for (const name of NAMES.filter((each) => DATABASE_NAME.test(each))) {
			expect(createDatabaseStatement(name)).toBe(
				`CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
			);
			const grants = readOnlyAccountStatements('web_ro', ['localhost'], [name]).join('\n');
			// `_` is the one sign a GRANT pattern reads apart: written `\_`. Nothing else is touched.
			expect(grants).toContain(`ON \`${name.replaceAll('_', '\\_')}\`.* TO`);
			expect(grants).not.toMatch(/[\r\0]|``/);
		}
	});

	test('no door keeps an alphabet of its own for a database name', () => {
		const src = join(import.meta.dir, '..', 'src');
		for (const file of [
			'provision/init/api_config.ts',
			'provision/init/grants.ts',
			'releases/install.ts',
		]) {
			const text = readFileSync(join(src, file), 'utf8');
			expect(text, file).toContain('DATABASE_NAME');
			expect(text, file).not.toMatch(/DATABASE_NAME\s*=\s*\//);
			expect(text, file).not.toMatch(/\bdb:\s*\//);
		}
	});
});
