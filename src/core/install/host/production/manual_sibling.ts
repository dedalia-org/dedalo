/**
 * A SIBLING INSTALLED BY HAND (RCD-34, 2026-11-28): the sibling law
 * (units.ts) for an instance that `docs/install/manual_install.md` built.
 *
 * Such an instance has a host-registry entry (`templates: true`) but NO install
 * record — the page never writes `/var/lib/dedalo-install/<i>/` — so the
 * record-driven render (instance_record.ts) cannot judge it, and its re-render
 * command reads that record too. Judged as "record cannot be read", it blocked
 * every shared-template upgrade on the host FOREVER: no remedy it was given
 * could be carried out.
 *
 * It is judged instead by its BYTES: its server drop-in's first line is the
 * page's stamp (`# dedalo-install <i> manual`), and what THIS release's page
 * writes for it is rebuilt the way the page builds it: the installer's own
 * render over the page's `@@NAME@@` placeholders and fixed places (the media
 * and socket under `/srv/dedalo/<i>` and `/run/dedalo-<i>/`, the PostgreSQL
 * socket dir), stamped `manual`, then the page's `render` substitution from
 * the registry entry (user, group, folder, backup dir, bun pin) and this host's
 * PostgreSQL binary dir. docs_manual_install_tripwire proves the page prints
 * exactly that placeholder render, so a stale hand instance's remedy — rewrite the
 * named files from this release's page, `daemon-reload` — is one that makes
 * the next judgment READY.
 */

import { type InstallAnswers, LOCAL_PG_SOCKET_DIR } from '../../install_plan.ts';
import type { HostPlanCtx } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { instancePaths } from '../layout.ts';
import type { InstanceEntry } from '../registry.ts';
import {
	dropinPath,
	instanceDropins,
	instanceManifests,
	SYSTEMD_DIR,
	siteBuilderBackupUnit,
} from '../systemd/render.ts';
import { DEFAULT_BODY_CAPS } from '../web/body_limits.ts';
import type { SiblingBlocker } from './units.ts';

/** The stamp line every file of a hand install starts with (manual_install.md › Files). */
export function manualStamp(instance: string): string {
	return `# dedalo-install ${instance} manual`;
}

/** Was this instance's server drop-in written by the hand-install page? */
export function isManualSibling(fs: HostFs, instance: string): boolean {
	const text = fs.readText(dropinPath('dedalo-ts@.service', instance));
	return text?.split('\n', 1)[0] === manualStamp(instance);
}

/**
 * The page's answers, as the page holds them: its `@@NAME@@` placeholders and
 * its fixed places (docs_manual_install_tripwire renders the page's files from
 * exactly these). The site-builder store is the page's one optional variation
 * of a drop-in (`Wants=` after the stamp), read from the backup drop-in itself.
 */
function pageAnswers(siteBuilder: boolean): InstallAnswers {
	// Only the keys the drop-in and manifest renders read (systemd/render.ts).
	return {
		instance: '@@INSTANCE@@',
		install_dir: '@@DIR@@',
		service_user: '@@USER@@',
		service_group: '@@GROUP@@',
		media_path: '/srv/dedalo/@@INSTANCE@@/dedalo/media',
		unix_socket: '/run/dedalo-@@INSTANCE@@/dedalo_ts.sock',
		db_socket: LOCAL_PG_SOCKET_DIR,
		backup_dir: '@@BACKUP_DIR@@',
		backup_site_builder: siteBuilder,
	} as InstallAnswers;
}

/**
 * The page's `render` (manual_install.md › Files): every placeholder replaced by
 * the hand instance's value — its registry entry, and this host's PostgreSQL
 * binary directory. Rendered over the PLACEHOLDERS first, as the page is: the
 * installer drops a root nested in another (a backup dir inside the folder),
 * which a placeholder never is, so the page always lists both.
 */
function pageRender(entry: InstanceEntry, ctx: HostPlanCtx, bunPin: string) {
	const values: [string, string][] = [
		['@@INSTANCE@@', entry.instance],
		['@@USER@@', entry.user],
		['@@GROUP@@', entry.group],
		['@@DIR@@', entry.install_dir],
		['@@BACKUP_DIR@@', entry.backup_dir],
		['@@PIN@@', bunPin],
		['@@PG_BIN@@', ctx.row.pgBinDir],
	];
	return (text: string) =>
		values.reduce((out, [placeholder, value]) => out.replaceAll(placeholder, value), text);
}

/** Every file this release's page writes for the hand instance: path → text. */
export function manualSiblingFiles(
	entry: InstanceEntry,
	ctx: HostPlanCtx,
	fs: HostFs,
	bunPin: string,
): { path: string; content: string }[] {
	const backup = fs.readText(dropinPath('dedalo-backup@.service', entry.instance)) ?? '';
	const answers = pageAnswers(
		backup.includes(`\nWants=${siteBuilderBackupUnit(entry.instance)}\n`),
	);
	const paths = instancePaths(answers, '@@PIN@@', '@@GROUP@@');
	const row = { ...ctx.row, pgBinDir: '@@PG_BIN@@' };
	const stamp = manualStamp('@@INSTANCE@@');
	const fill = pageRender(entry, ctx, bunPin);
	return [
		// the page prints the default render (a hand instance's site is the page's: the defaults)
		...instanceDropins(paths, row, answers, stamp, DEFAULT_BODY_CAPS),
		...instanceManifests(paths, answers, stamp),
	].map((file) => ({ path: fill(file.path), content: fill(file.content) }));
}

/** The remedy a stale hand instance is given: satisfiable — the page prints exactly these bytes. */
function manualRemedy(stale: readonly string[]): string {
	return `rewrite ${stale.join(', ')} from this release's Install by hand page (manual_install.md › host_units), then run systemctl daemon-reload as root — the next re-render of any instance judges it again`;
}

/** ONE hand sibling's judgment: null = ready (its files are this release's page render). */
export function manualSiblingBlocker(
	entry: InstanceEntry,
	ctx: HostPlanCtx,
	fs: HostFs,
): SiblingBlocker | null {
	const instance = entry.instance;
	if (entry.bun_pin === null) {
		return {
			instance,
			reason: `it was installed by hand (manual_install.md) and its host-registry entry names no bun pin (/var/lib/dedalo-install/instances/${instance}.json) — set "bun_pin" there to the runtime its server drop-in runs`,
		};
	}
	const stale = manualSiblingFiles(entry, ctx, fs, entry.bun_pin)
		.filter((file) => fs.readText(file.path) !== file.content)
		.map((file) => file.path.slice(SYSTEMD_DIR.length + 1));
	if (stale.length === 0) return null;
	return {
		instance,
		reason: `its units were written by hand and are not this release's Install by hand render (${stale.join(', ')})`,
		remedy: manualRemedy(stale),
	};
}
