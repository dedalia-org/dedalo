/**
 * THE UNITS-REFRESH SCENE (RCD-04) — a planted production scratch host and the
 * pieces the refresh gates build on it: operator_sudo_commands_tripwire (what
 * the emitters say) and refresh_units_verb_native (what the verb does). This
 * helper only plants bytes under a scratch base the CALLER made and removes.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	parseShippedDigests,
	SHIPPED_DIGESTS_FILE,
} from '../../src/core/install/host/systemd/shipped_digests.ts';
import {
	PLAN_FILE,
	readPlanFile,
	readStateFile,
	STATE_FILE,
} from '../../src/core/install/run_files_core.ts';
import {
	BUN_PIN,
	HOST_VARIANTS,
	type HostVariant,
	hostFiles,
	hostResponses,
	INSTANCE,
	SCRATCH_DIR,
	type ScratchHost,
	sourceFiles,
} from './install_host_scratch.ts';

export const SCENE_VARIANT = HOST_VARIANTS[0] as HostVariant;

/** Write `files` under `root` (a path ending in `/` is a directory). */
function plant(root: string, files: ReadonlyMap<string, string>): void {
	for (const [path, content] of files) {
		const real = join(root, path);
		if (path.endsWith('/')) {
			mkdirSync(real, { recursive: true });
			continue;
		}
		mkdirSync(dirname(real), { recursive: true });
		writeFileSync(real, content);
	}
}

let counter = 0;

/**
 * A planted, empty scratch host under `base` (the caller's mkdtemp) — of the
 * scene's variant, or of `variant` (a local_ca host for the TLS-renew leg, W8b #12).
 */
export function sceneHost(base: string, variant: HostVariant = SCENE_VARIANT): ScratchHost {
	counter += 1;
	const root = join(base, `h${counter}`, 'root');
	const source = join(base, `h${counter}`, 'source');
	plant(root, hostFiles(variant, null));
	plant(source, sourceFiles());
	mkdirSync(join(root, SCRATCH_DIR), { recursive: true });
	writeFileSync(join(root, SCRATCH_DIR, 'responses.json'), JSON.stringify(hostResponses(variant)));
	return { root, source };
}

/**
 * The pinned runtime binary on the scratch host. The run's runtime install is
 * simulated, so a refresh scene plants it: a re-render refuses an ExecStart whose
 * binary is absent (RCY-119, instance_record.ts assertRuntimeInstalled). Never a
 * helper-wide recorded `creates`: a simulated `rm -rf` would leave it behind.
 */
export function plantRuntime(host: ScratchHost, pin: string = BUN_PIN): void {
	const path = join(host.root, `/opt/dedalo/bun/${pin}/bun`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, 'the pinned runtime\n');
}

/** The install record of ANY instance on the scratch host (the refresh's reader seam). */
export function readRecordOver(host: ScratchHost) {
	return (name: string) => {
		const dir = join(host.root, `/var/lib/dedalo-install/${name}`);
		const plan = readPlanFile(dir);
		return plan === null ? null : { plan, state: readStateFile(dir) };
	};
}

/** A second registered instance from demo's record, with NO drop-ins on disk (a stale sibling). */
export function plantStaleSibling(host: ScratchHost, sibling: string): void {
	const swap = (text: string) => text.replaceAll(INSTANCE, sibling);
	const from = join(host.root, `/var/lib/dedalo-install/${INSTANCE}`);
	const dir = join(host.root, `/var/lib/dedalo-install/${sibling}`);
	mkdirSync(dir, { recursive: true });
	for (const file of [PLAN_FILE, STATE_FILE]) {
		writeFileSync(join(dir, file), swap(readFileSync(join(from, file), 'utf8')));
	}
	writeFileSync(
		join(host.root, `/var/lib/dedalo-install/instances/${sibling}.json`),
		`${JSON.stringify({
			instance: sibling,
			bun_pin: BUN_PIN,
			templates: true,
			selinux_module: false,
			nginx_map_owner: false,
			catch_all: false,
			media: `/srv/dedalo/${sibling}/dedalo/media`,
			user: `ded_${sibling}`,
			group: `ded_${sibling}`,
			install_dir: `/home/ded_${sibling}`,
			backup_dir: `/home/ded_${sibling}/backups`,
		})}\n`,
	);
}

/** An earlier release's render of the server template on the host, its digest in `source`'s ledger. */
export function plantEarlierShipped(host: ScratchHost, source: string = host.source): string {
	const name = 'dedalo-ts@.service';
	const older = "# an earlier release's render\n[Service]\nExecStart=/bin/false\n";
	const ledgerPath = join(source, SHIPPED_DIGESTS_FILE);
	const ledger = parseShippedDigests(readFileSync(ledgerPath, 'utf8')) as {
		templates: Record<string, string[]>;
	};
	ledger.templates[name] = [
		new Bun.CryptoHasher('sha256').update(older).digest('hex'),
		...(ledger.templates[name] ?? []),
	];
	writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, '\t')}\n`);
	writeFileSync(join(host.root, `/etc/systemd/system/${name}`), older);
	return older;
}
