/**
 * THE HOST REGISTRY OF INSTANCES (terminal installer phase 4, 2026-10-12) —
 * `/var/lib/dedalo-install/instances/<i>.json`, one file per production
 * instance this installer set up on the host. It is what makes the SHARED
 * resources refcounted: the template units, the root-owned Bun of a pin, the
 * SELinux module, the nginx media-map include and the catch-all site are removed by an --abort
 * only when NO other instance's file still names them.
 *
 * root:root 0644 (no secret; the instance names are not one).
 */

import type { HostFs } from './fs.ts';
import type { InstancePaths } from './layout.ts';
import type { AddressClaim } from './web/catch_all.ts';

/**
 * One owed reload: the host's web server; the instance's own backend (a graceful reload); the
 * backend's unit itself (its template or drop-in: daemon-reload, then a restart).
 */
export type OwedReload = 'web' | 'backend' | 'backend_unit';

export interface InstanceEntry {
	instance: string;
	bun_pin: string | null;
	templates: boolean;
	selinux_module: boolean;
	/** This instance's map is the one the host-wide nginx include points at. */
	nginx_map_owner: boolean;
	/** This instance uses the host-wide catch-all site (web/catch_all.ts — removed with the last user). */
	catch_all: boolean;
	/**
	 * The IPv4 addresses this instance CLAIMS (a local CA's tls_extra_names
	 * IPs — web/catch_all.ts renders every instance's claims) and the
	 * certificate a nameless handshake to them gets. Absent: an entry written
	 * before claims existed — none.
	 */
	addresses?: string[];
	certificate?: { fullchain: string; key: string };
	/**
	 * Apache: the 127.0.0.1 port of this instance's own backend httpd (owner ruling
	 * E4 — web/apache_backend.ts), recorded BEFORE its configuration is written,
	 * so no other install allocates it. Absent or null: none (nginx — a by-hand
	 * record writes null —, or not converted yet).
	 */
	web_backend_port?: number | null;
	/**
	 * Reloads `--refresh-units` still owes this instance: recorded BEFORE the files a running
	 * server has loaded change, removed once it reloaded (RDA-342). What is here when a refresh
	 * starts was left by one that never finished. Absent: none.
	 */
	reload_owed?: OwedReload[];
	/** This instance's MEDIA_PATH (where its generated map lives). */
	media: string;
	/** The service user, group, install folder and backup dir (host_identity — one per instance). */
	user: string;
	group: string;
	install_dir: string;
	backup_dir: string;
}

function emptyEntry(paths: InstancePaths): InstanceEntry {
	return {
		instance: paths.instance,
		bun_pin: null,
		templates: false,
		selinux_module: false,
		nginx_map_owner: false,
		catch_all: false,
		media: paths.media,
		user: paths.user,
		group: paths.group,
		install_dir: paths.instanceDir,
		backup_dir: paths.backupDir,
	};
}

/** Read one entry (null: absent or unreadable). */
function readEntry(fs: HostFs, path: string): InstanceEntry | null {
	try {
		return JSON.parse(fs.readText(path) ?? 'null') as InstanceEntry | null;
	} catch {
		return null;
	}
}

/** Merge `change` into this instance's entry. */
export function updateEntry(
	fs: HostFs,
	paths: InstancePaths,
	change: Partial<InstanceEntry>,
): void {
	const entry = { ...(readEntry(fs, paths.registry) ?? emptyEntry(paths)), ...change };
	fs.write(paths.registry, `${JSON.stringify(entry, null, '\t')}\n`, 0o644, 'root', 'root');
}

/** This instance's own entry, or null. */
export function ownEntry(fs: HostFs, paths: InstancePaths): InstanceEntry | null {
	return readEntry(fs, paths.registry);
}

/** The reloads this instance is owed now (InstanceEntry.reload_owed). */
export function owedReloads(fs: HostFs, paths: InstancePaths): OwedReload[] {
	return ownEntry(fs, paths)?.reload_owed ?? [];
}

/** Record exactly `owed` (written only when it changes; none: the field goes). */
export function setOwedReloads(
	fs: HostFs,
	paths: InstancePaths,
	owed: readonly OwedReload[],
): void {
	const next = [...new Set(owed)].sort();
	if (JSON.stringify(next) === JSON.stringify([...owedReloads(fs, paths)].sort())) return;
	updateEntry(fs, paths, { reload_owed: next.length === 0 ? undefined : next });
}

/** Owe `what` too — before the first write it covers. */
export function oweReload(fs: HostFs, paths: InstancePaths, what: OwedReload): void {
	setOwedReloads(fs, paths, [...owedReloads(fs, paths), what]);
}

/** `what` happened: owed no more. */
export function reloadsDone(fs: HostFs, paths: InstancePaths, ...what: OwedReload[]): void {
	setOwedReloads(
		fs,
		paths,
		owedReloads(fs, paths).filter((item) => !what.includes(item)),
	);
}

/** Mark ANOTHER instance's entry the nginx map owner (the map handover of an --abort). */
export function setMapOwner(fs: HostFs, registryDir: string, instance: string): void {
	const path = `${registryDir}/${instance}.json`;
	const entry = readEntry(fs, path);
	if (entry === null) return;
	fs.write(
		path,
		`${JSON.stringify({ ...entry, nginx_map_owner: true }, null, '\t')}\n`,
		0o644,
		'root',
		'root',
	);
}

/** Remove this instance's entry. */
export function dropEntry(fs: HostFs, paths: InstancePaths): void {
	fs.remove(paths.registry);
}

/** The OTHER instances' entries. */
export function otherEntries(fs: HostFs, paths: InstancePaths): InstanceEntry[] {
	return fs
		.list(paths.registryDir)
		.filter((name) => name.endsWith('.json') && name !== `${paths.instance}.json`)
		.map((name) => readEntry(fs, `${paths.registryDir}/${name}`))
		.filter((entry): entry is InstanceEntry => entry !== null);
}

/** The backend ports the OTHER instances hold (web/apache_backend.ts allocateBackendPort). */
export function otherBackendPorts(fs: HostFs, paths: InstancePaths): number[] {
	return otherEntries(fs, paths).flatMap((entry) =>
		typeof entry.web_backend_port === 'number' ? [entry.web_backend_port] : [],
	);
}

/** Every OTHER instance's claimed addresses (web/catch_all.ts renders them all). */
export function otherClaims(fs: HostFs, paths: InstancePaths): AddressClaim[] {
	return otherEntries(fs, paths).flatMap((entry) => {
		const certificate = entry.certificate;
		if (certificate === undefined) return [];
		return (entry.addresses ?? []).map((address) => ({
			address,
			instance: entry.instance,
			fullchain: certificate.fullchain,
			key: certificate.key,
		}));
	});
}
