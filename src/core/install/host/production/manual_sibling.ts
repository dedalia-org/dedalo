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
 * render over the page's `@@NAME@@` placeholders and fixed places (the client
 * and socket under `/srv/dedalo/<i>` and `/run/dedalo-<i>/`, the PostgreSQL
 * socket dir; the media where its registry entry says), stamped `manual`, then the page's `render` substitution from
 * the registry entry (user, group, folder, backup dir) and this host's
 * PostgreSQL binary dir. docs_manual_install_tripwire proves the page prints
 * exactly that placeholder render, so a stale hand instance's remedy — rewrite the
 * named files from this release's page, `daemon-reload` — is one that makes
 * the next judgment READY.
 *
 * TWO VALUES ARE THE INSTANCE'S OWN, read from its server drop-in, never from
 * the page's defaults or the registry:
 *  - the RUNTIME PIN (RCY-119): the `ExecStart=` it runs (instance_record.ts
 *    serverDropinPin — the one source of the running pin). bun_runtime.md moves
 *    a pin by repointing that line; the registry's `bun_pin` is the abort's
 *    refcount, and judging by it named every hand-moved instance stale with a
 *    remedy that undid the move;
 *  - the WEB SERVER'S BODY-LIMIT RECORD (RCY-206): `DEDALO_PROXY_BODY_LIMITS`,
 *    what its web server was given. Check config tells a hand operator who
 *    raised a cap to raise the web server's limit and this record with it;
 *    judged against the page's DEFAULT record, that consistent raise blocked
 *    every shared-template upgrade on the host, and the remedy (the page's
 *    default line) turned Check config red again. The record is not paired
 *    with any template — whether it matches the engine's caps is Check
 *    config's question, never the sibling law's — so the expected bytes carry
 *    the instance's own record when it is one (`api=<bytes>,upload=<bytes>`).
 */

import { type InstallAnswers, LOCAL_PG_SOCKET_DIR } from '../../install_plan.ts';
import type { HostPlanCtx } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { instancePaths } from '../layout.ts';
import { systemdEnvironment } from '../quote.ts';
import type { InstanceEntry } from '../registry.ts';
import {
	dropinPath,
	instanceDropins,
	instanceManifests,
	SYSTEMD_DIR,
	siteBuilderBackupUnit,
} from '../systemd/render.ts';
import {
	DEFAULT_BODY_CAPS,
	DEFAULT_PROXY_LIMITS,
	formatProxyBodyLimits,
	PROXY_LIMITS_KEY,
	parseProxyBodyLimits,
} from '../web/body_limits.ts';
import { serverDropinPin } from './instance_record.ts';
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
function pageAnswers(media: string, siteBuilder: boolean): InstallAnswers {
	// Only the keys the drop-in and manifest renders read (systemd/render.ts).
	return {
		instance: '@@INSTANCE@@',
		install_dir: '@@DIR@@',
		service_user: '@@USER@@',
		service_group: '@@GROUP@@',
		media_path: media,
		unix_socket: '/run/dedalo-@@INSTANCE@@/dedalo_ts.sock',
		db_socket: LOCAL_PG_SOCKET_DIR,
		backup_dir: '@@BACKUP_DIR@@',
		backup_site_builder: siteBuilder,
	} as InstallAnswers;
}

/**
 * The instance's media root as the page spells it: its registry entry's own. The page's
 * place is `$DIR/media`; an instance built from an earlier release's page has it under
 * `/srv/dedalo/<i>`, and one on its own volume anywhere — neither is stale for that.
 */
function pageMedia(entry: InstanceEntry): string {
	// A damaged entry (no media): the page's own place is expected, so it is named not ready.
	if (typeof entry.media !== 'string') return '@@DIR@@/media';
	if (entry.media === `${entry.install_dir}/media`) return '@@DIR@@/media';
	const own = `/srv/dedalo/${entry.instance}/`;
	return entry.media.startsWith(own)
		? `/srv/dedalo/@@INSTANCE@@/${entry.media.slice(own.length)}`
		: entry.media;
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

/** The body-limit record line as the page prints it, for one record value. */
function proxyLimitsLine(value: string): string {
	return systemdEnvironment({ key: PROXY_LIMITS_KEY, value });
}

/**
 * The hand instance's own body-limit record (RCY-206): the value of its server
 * drop-in's ONE record line, in its canonical form — or null (no such line,
 * several, a value not in the `api=<bytes>,upload=<bytes>` form): the page's
 * default is expected then.
 */
export function manualProxyLimitsRecord(fs: HostFs, instance: string): string | null {
	const text = fs.readText(dropinPath('dedalo-ts@.service', instance)) ?? '';
	// the line's shape around the value (systemdEnvironment's quoting), split at a sentinel
	const [head, tail] = proxyLimitsLine('\u0000').split('\u0000') as [string, string];
	const lines = text.split('\n').filter((line) => line.startsWith(head) && line.endsWith(tail));
	if (lines.length !== 1) return null;
	const line = lines[0] as string;
	const limits = parseProxyBodyLimits(line.slice(head.length, line.length - tail.length));
	return limits === null ? null : formatProxyBodyLimits(limits);
}

/** The page's server drop-in with the instance's own record in place of the page's default. */
function withOwnRecord(content: string, record: string | null): string {
	if (record === null) return content;
	return content.replace(
		proxyLimitsLine(formatProxyBodyLimits(DEFAULT_PROXY_LIMITS)),
		proxyLimitsLine(record),
	);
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
		pageMedia(entry),
		backup.includes(`\nWants=${siteBuilderBackupUnit(entry.instance)}\n`),
	);
	const paths = instancePaths(answers, '@@PIN@@', '@@GROUP@@');
	const row = { ...ctx.row, pgBinDir: '@@PG_BIN@@' };
	const stamp = manualStamp('@@INSTANCE@@');
	const fill = pageRender(entry, ctx, bunPin);
	const server = dropinPath('dedalo-ts@.service', entry.instance);
	const record = manualProxyLimitsRecord(fs, entry.instance);
	return [
		// the page prints the default render; the record line is the instance's own (RCY-206)
		...instanceDropins(paths, row, answers, stamp, DEFAULT_BODY_CAPS),
		...instanceManifests(paths, answers, stamp),
	].map((file) => {
		const path = fill(file.path);
		const content = fill(file.content);
		return { path, content: path === server ? withOwnRecord(content, record) : content };
	});
}

/**
 * The remedy a stale hand instance is given: satisfiable — the page prints exactly
 * these bytes, but for the two lines that stay the instance's own (see the header).
 */
function manualRemedy(stale: readonly string[]): string {
	return `rewrite ${stale.join(', ')} from this release's Install by hand page (manual_install.md › host_units), keeping the runtime its ExecStart= runs (@@PIN@@) and its ${PROXY_LIMITS_KEY} record (the limits its web server was given — Check config names them when a cap moved), then run systemctl daemon-reload as root — the next re-render of any instance judges it again`;
}

/** ONE hand sibling's judgment: null = ready (its files are this release's page render). */
export function manualSiblingBlocker(
	entry: InstanceEntry,
	ctx: HostPlanCtx,
	fs: HostFs,
): SiblingBlocker | null {
	const instance = entry.instance;
	// the pin it RUNS (RCY-119): its own ExecStart=, never the registry's refcount
	const running = serverDropinPin(fs, instance);
	if (running.kind !== 'pin') {
		const file = dropinPath('dedalo-ts@.service', instance);
		return {
			instance,
			reason: `it was installed by hand (manual_install.md) and its server drop-in names no runtime the installer can read (${file}: exactly one ExecStart=/opt/dedalo/bun/<x.y.z>/bun run src/server.ts line, after the empty ExecStart= reset)`,
			remedy: manualRemedy([file.slice(SYSTEMD_DIR.length + 1)]),
		};
	}
	const stale = manualSiblingFiles(entry, ctx, fs, running.pin)
		.filter((file) => fs.readText(file.path) !== file.content)
		.map((file) => file.path.slice(SYSTEMD_DIR.length + 1));
	if (stale.length === 0) return null;
	return {
		instance,
		reason: `its units were written by hand and are not this release's Install by hand render (${stale.join(', ')})`,
		remedy: manualRemedy(stale),
	};
}
