/**
 * The INSTANCE name of a production install (multi-instance hosts —
 * docs/install/multi_instance.md): it must be valid inside the DEFAULT service
 * user name (`ded_` + the name: 32 characters at most, so 28 here), a systemd
 * instance (`dedalo-ts@<i>`), a path segment and a PostgreSQL identifier
 * (`dedalo_<i>`) — hence lowercase. A LEAF module: the plan's validator, the
 * root units re-render and the update run's host-units read (which may not pull
 * the validator's imports) all judge a name by this one grammar.
 */
/**
 * RCX-241 — the FIXED children of the install-state root (/var/lib/dedalo-install,
 * host/layout.ts INSTALL_STATE_ROOT) that sit beside every instance's run dir
 * `<root>/<instance>`. An instance named like one of them would share its
 * directory (`acme` made the shared HTTP-01 parent 0700 on every run). The gate
 * (install_layout_reserved_names) derives the children from the layout and the
 * shipped literals and holds them equal to this list.
 */
export const RESERVED_INSTANCE_NAMES: readonly string[] = [
	'acme',
	'backup',
	'bun',
	'instances',
	'release',
	'selinux',
];

export const INSTANCE_PATTERN = new RegExp(
	`^(?!(?:${RESERVED_INSTANCE_NAMES.join('|')})$)[a-z][a-z0-9_]{0,27}$`,
);

/** Why `instance` is not an instance name (the one sentence every refusal says). */
export function instanceNameSentence(instance: string): string {
	return `instance '${instance}' must start with a lowercase letter and contain only a-z, 0-9 and _ (28 characters at most), and not be one of the installer's own directory names (${RESERVED_INSTANCE_NAMES.join(', ')})`;
}
