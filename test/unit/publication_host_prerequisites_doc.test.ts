/**
 * The one-machine page names, BEFORE the paste, the packages init stops for on a fresh server
 * (C8 S2 F3: a Debian 13 server had no polkitd, mariadb-server or acl, the page listed none, so
 * every first run was a stop and a re-run). The names are the ones init itself prints — read
 * from the code that prints them — per package family, in the page's "Before you start" section
 * and in its two copyable lines. init's stop stays the safety net; this holds the page to it.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MARIADB_SERVER_PACKAGE } from '../../publication/host_agent/src/provision/init/constants';

const ROOT = join(import.meta.dir, '..', '..');
const compare = readFileSync(
	join(ROOT, 'publication/host_agent/src/provision/init/compare.ts'),
	'utf-8',
);
const page = readFileSync(join(ROOT, 'docs/install/publication_host_one_machine.md'), 'utf-8');

/** The page's section, from its heading to the next `## `. */
function section(heading: string): string {
	const start = page.indexOf(heading);
	if (start === -1) return '';
	const end = page.indexOf('\n## ', start + heading.length);
	return page.slice(start, end === -1 ? undefined : end);
}

/** What init prints for a missing polkit and a missing setfacl, per family, from compare.ts. */
function initPackages(): { debian: string[]; el: string[] } {
	const polkit = compare.match(
		/blocked\('host\.polkit'[^\n]*\[install\(el \? '([a-z0-9-]+)' : '([a-z0-9-]+)'\)\]/,
	);
	const acl = compare.match(/`\$\{env\.pkg\} install ([a-z0-9-]+)`/);
	if (!polkit || !acl)
		throw new Error(
			'compare.ts no longer spells the polkit / acl install commands this gate reads: re-anchor it',
		);
	return {
		debian: [polkit[2]!, MARIADB_SERVER_PACKAGE, acl[1]!],
		el: [polkit[1]!, MARIADB_SERVER_PACKAGE, acl[1]!],
	};
}

describe('publication host, one machine: prerequisites are named before the paste', () => {
	const before = section('## Before you start');
	const packages = initPackages();

	test('the section exists and comes before the block is copied', () => {
		expect(before.length).toBeGreaterThan(0);
		expect(page.indexOf('## Before you start')).toBeLessThan(page.indexOf('## 1. Copy the block'));
		expect(packages.debian).toEqual(['polkitd', 'mariadb-server', 'acl']);
		expect(packages.el).toEqual(['polkit', 'mariadb-server', 'acl']);
	});

	test('one copyable line per family installs every package init would stop for', () => {
		const lines = before.split('\n');
		const apt = lines.filter((line) => line.startsWith('apt install '));
		const dnf = lines.filter((line) => line.startsWith('dnf install '));
		expect(apt.length).toBe(1);
		expect(dnf.length).toBe(1);
		const missing: string[] = [];
		for (const name of packages.debian)
			if (!apt[0]!.split(/\s+/).includes(name)) missing.push(`apt: ${name}`);
		for (const name of packages.el)
			if (!dnf[0]!.split(/\s+/).includes(name)) missing.push(`dnf: ${name}`);
		expect(missing).toEqual([]);
	});

	test('the section links the stop that remains the safety net', () => {
		expect(before).toContain('publication_host_troubleshooting.md#init-host-mariadb');
		expect(before).toMatch(/stops there with the command/);
	});
});
