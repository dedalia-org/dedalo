/**
 * RCY-117 — the one-machine block must never have root run install.sh straight out of the
 * release tree the account that runs Dédalo can write. The panel pins the script by content
 * (installScriptPin); the block runs a root-owned COPY verified against that pin. This gate
 * holds the pin: it is the script's real sha256, a rewrite moves it, and a symlinked or
 * missing script pins nothing (the block then has nothing to run).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	INSTALL_SCRIPT_REL,
	installScriptPin,
	loadDefaultSetupDeps,
} from '../../src/core/area_maintenance/widgets/publication_host_setup.ts';

const sha256 = (bytes: string | Uint8Array): string =>
	new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

const scratch = mkdtempSync(join(tmpdir(), 'dd-install-pin-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A scratch release tree whose install.sh holds `body` (or is a link to `linkTo`). */
function tree(name: string, body: string | null, linkTo?: string): string {
	const root = join(scratch, name);
	const script = join(root, INSTALL_SCRIPT_REL);
	mkdirSync(dirname(script), { recursive: true });
	if (linkTo !== undefined) symlinkSync(linkTo, script);
	else if (body !== null) writeFileSync(script, body);
	return root;
}

describe('RCY-117 installScriptPin', () => {
	test('the repo tree: the pin is the script’s own sha256, at its tree path', async () => {
		const root = join(import.meta.dir, '../..');
		const pin = await installScriptPin(root);
		expect(pin?.path).toBe(join(root, INSTALL_SCRIPT_REL));
		expect(pin?.sha256).toBe(sha256(await Bun.file(join(root, INSTALL_SCRIPT_REL)).bytes()));
	});

	test('a rewrite between two renders moves the pin (the block refuses the new bytes)', async () => {
		const root = tree('rewrite', '#!/bin/sh\necho one\n');
		const before = await installScriptPin(root);
		writeFileSync(join(root, INSTALL_SCRIPT_REL), '#!/bin/sh\necho two\n');
		const after = await installScriptPin(root);
		expect(before?.sha256).toBe(sha256('#!/bin/sh\necho one\n'));
		expect(after?.sha256).toBe(sha256('#!/bin/sh\necho two\n'));
		expect(after?.sha256).not.toBe(before?.sha256);
	});

	test('a symlinked script pins NOTHING (its target is not the tree’s bytes)', async () => {
		const target = join(scratch, 'elsewhere.sh');
		writeFileSync(target, '#!/bin/sh\n');
		expect(await installScriptPin(tree('linked', null, target))).toBeNull();
	});

	test('the PRODUCTION deps carry the pin: installSource().installScript is this tree’s install.sh (review F9)', async () => {
		const root = join(import.meta.dir, '../..');
		const deps = await loadDefaultSetupDeps();
		const source = (await deps.installSource()) as { installScript?: { sha256: string } | null };
		expect(source.installScript?.sha256).toBe(
			sha256(await Bun.file(join(root, INSTALL_SCRIPT_REL)).bytes()),
		);
	});

	test('a missing script pins nothing', async () => {
		expect(await installScriptPin(tree('missing', null))).toBeNull();
	});
});
