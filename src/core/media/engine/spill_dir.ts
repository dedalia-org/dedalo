/**
 * WHERE A CONVERTER SPILLS (RDA-754). ImageMagick writes its pixel cache (`magick-*`) and
 * Ghostscript its bands into a directory the engine names. That was the target's own
 * folder, and both are killed with SIGKILL (the time cap, a stop, a shutdown), so neither
 * cleans up: gigabytes per killed conversion stayed beside the pictures, for good.
 *
 * So each run gets a directory OF ITS OWN beside its target — same filesystem, the one the
 * archive sized for media — and the directory goes with the run:
 *  - when the run ends, however it ends (here);
 *  - at a graceful shutdown, by `killActiveMediaSubprocesses` (`SpawnOptions.scratchDir`);
 *  - after a crash of the engine itself, by the next conversion in the same folder, once it
 *    is too old to belong to any live run.
 */
import { rmSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../../../config/config.ts';
import { MEDIA_DIR_MODE } from '../../install/media_tree.ts';
import { createMediaDir } from '../mounted_tree.ts';

const SPILL_PREFIX = '.converter_spill.';

/** Run `use` with a scratch directory inside `parent` that never outlives it. */
export async function withSpillDir<T>(
	parent: string,
	use: (spillDir: string) => Promise<T>,
): Promise<T> {
	const spillDir = join(parent, `${SPILL_PREFIX}${process.pid}.${crypto.randomUUID()}`);
	// refuses an unmounted volume, like every folder made under the media root
	createMediaDir(spillDir, { mode: MEDIA_DIR_MODE });
	await sweepAbandonedSpills(parent);
	try {
		return await use(spillDir);
	} finally {
		rmSync(spillDir, { recursive: true, force: true });
	}
}

/** Remove the spill directories of runs that cannot be alive: past twice the converter cap. */
async function sweepAbandonedSpills(parent: string): Promise<void> {
	const oldest = Date.now() - 2 * config.media.magickLimits.time * 1000;
	for (const name of await readdir(parent)) {
		if (!name.startsWith(SPILL_PREFIX)) continue;
		const path = join(parent, name);
		const made = await stat(path).then(
			(info) => info.mtimeMs,
			() => null, // swallow:probe another run removed it first
		);
		if (made !== null && made < oldest) rmSync(path, { recursive: true, force: true });
	}
}
