/**
 * The INSTANCE name of a production install (multi-instance hosts —
 * docs/install/multi_instance.md): it must be valid inside the DEFAULT service
 * user name (`ded_` + the name: 32 characters at most, so 28 here), a systemd
 * instance (`dedalo-ts@<i>`), a path segment and a PostgreSQL identifier
 * (`dedalo_<i>`) — hence lowercase. A LEAF module: the plan's validator, the
 * root units re-render and the update run's host-units read (which may not pull
 * the validator's imports) all judge a name by this one grammar.
 */

/** One shared host namespace an instance's name lands in, and the names Dédalo already uses there. */
export interface ReservedNamespace {
	/** Where the instance's name lands: `<shared root>/<prefix><i><suffix>`. */
	readonly entry: string;
	/** The fixed names Dédalo ships in that root that an instance name could spell. */
	readonly names: readonly string[];
}

/**
 * RCX-241 — every place an instance's name lands is a SHARED root
 * (`<root>/<prefix><i><suffix>`) that also holds FIXED names Dédalo ships. An
 * instance named like one of them would share its place: `acme` made the shared
 * HTTP-01 parent 0700 on every run; `instances` wrote its run record into the
 * host registry; `sites` would make every site-builder daemon's socket root
 * (/run/dedalo-sites) its RuntimeDirectory, removed when it stops; `media` would
 * take over the hand layout's /srv/dedalo/media. The gate
 * (test/unit/install_instance_namespaces_native.test.ts) DERIVES the namespaces
 * from the layout and the host steps' own commands, and their fixed names from
 * those commands, the systemd units and every shipped literal, and holds this
 * table equal to what it finds — a new place is red until it is listed here.
 */
export const RESERVED_INSTANCE_NAMESPACES: readonly ReservedNamespace[] = Object.freeze([
	{
		// The install-state root: the ACME roots, the host registry, the SELinux and Bun
		// stores, the site-builder backup state, the bootstrap's release stage.
		entry: '/var/lib/dedalo-install/<i>',
		names: ['acme', 'backup', 'bun', 'instances', 'release', 'selinux'],
	},
	{
		// The socket dir (RuntimeDirectory=dedalo-%i): the backup step's run dir, the site
		// builder's socket root and its doors' egress mount.
		entry: '/run/dedalo-<i>',
		names: ['backup', 'egress', 'sites'],
	},
	{
		// The served tree: the hand and container layouts' media/client dirs, and the
		// documented homes of the code files, backups, private state, ontology IO, GeoIP.
		entry: '/srv/dedalo/<i>',
		names: ['backups', 'client', 'code', 'geoip', 'media', 'ontology', 'private'],
	},
]);

/** Every reserved name (the union of the namespaces'), sorted. */
export const RESERVED_INSTANCE_NAMES: readonly string[] = Object.freeze(
	[...new Set(RESERVED_INSTANCE_NAMESPACES.flatMap((namespace) => namespace.names))].sort(),
);

export const INSTANCE_PATTERN = new RegExp(
	`^(?!(?:${RESERVED_INSTANCE_NAMES.join('|')})$)[a-z][a-z0-9_]{0,27}$`,
);

/** Why `instance` is not an instance name (the one sentence every refusal says). */
export function instanceNameSentence(instance: string): string {
	return `instance '${instance}' must start with a lowercase letter and contain only a-z, 0-9 and _ (28 characters at most), and not be one of the names Dedalo already uses beside instance directories (${RESERVED_INSTANCE_NAMES.join(', ')})`;
}
