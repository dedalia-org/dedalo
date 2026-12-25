/**
 * THE COMMAND THE INSTALLER PRINTS WORKS WHERE IT WAS STARTED (VM F15).
 *
 * THE FINDING. After `install.sh --release <archive>`, the resume and the undo line named the
 * downloaded install.sh without `--release`: alone in its folder it has no release beside it and
 * stops ("not a Dédalo release").
 *
 * WHAT IS ASSERTED. The door that spells every installer command, run from a staged release (the
 * folder shape install.sh makes) names `--release`; run from a checkout, as here, it does not; a
 * verb that carries its own archive is left as it is.
 */
import { afterAll, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as checkout from '../../src/config/units_refresh_command.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dd_resume_line_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const SHA = 'ab'.repeat(32);
const DOOR = '../../src/config/units_refresh_command.ts';
const RESUME = '--route production --instance museo --resume';

async function staged(): Promise<typeof checkout> {
	const dir = join(scratch, 'release', SHA, 'tree', 'run.x1', 'src', 'config');
	mkdirSync(dir, { recursive: true });
	const copy = join(dir, 'units_refresh_command.ts');
	copyFileSync(join(import.meta.dir, DOOR), copy);
	return (await import(copy)) as typeof checkout;
}

test('from a staged release every installer line names the release; from a checkout none does', async () => {
	const door = await staged();
	const release = `--release "$URL" --release-sha256 ${SHA}`;
	expect(door.routeInstallerCommand('production', RESUME)).toStartWith(
		`sudo sh install.sh ${release} ${RESUME}`,
	);
	expect(door.routeInstallerCommand('docker', '--route docker --resume')).toBe(
		`sh install.sh ${release} --route docker --resume`,
	);
	expect(door.bootstrapMention()).toStartWith(`sudo sh install.sh ${release} —`);
	expect(String(door.STAGED_RELEASE_NOTE)).toContain('URL is the release archive');

	expect(checkout.routeInstallerCommand('production', RESUME)).toStartWith(
		`sudo sh install.sh ${RESUME}`,
	);
	expect(checkout.STAGED_RELEASE_NOTE).toBeNull();
});

test('a verb that names its own archive is the same line everywhere', async () => {
	expect((await staged()).unitsRefreshCommand('museo')).toBe(checkout.unitsRefreshCommand('museo'));
});
