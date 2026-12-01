// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * PROBE_FACTS
 * Pure: the public-URL probe facts (phase 6) one host row shows under its
 * `public_gate` check — when the gate was last probed and, when the server
 * gave one, why it is not proven. The check row itself (state + answers) is
 * the shared check_row; these are its two fact rows, as [label_key, fallback,
 * value] triples rendered by fact_row (TEXT, never HTML: the detail names
 * operator paths). A row without `public_probe` (an older server) shows none.
 * No imports: unit-tested from test/unit (publication_host_probe_client.test.ts).
 * @param {Object|null} row - one host row from get_value
 * @returns {Array<[string, string, string]>}
 */
export const probe_facts = (row) => {
	const probe = row && typeof row.public_probe === 'object' ? row.public_probe : null;
	if (probe === null) {
		return [];
	}
	const facts = [
		[
			'publication_hosts_probe_at',
			'Last public probe',
			typeof probe.at === 'string' ? probe.at : '',
		],
	];
	if (typeof probe.detail === 'string' && probe.detail.length > 0) {
		facts.push(['publication_hosts_probe_detail', 'Public gate detail', probe.detail]);
	}
	return facts;
}; //end probe_facts

/** One label: the catalog's text, else the English fallback (the panel never shows a bare key). */
const label_of = (labels, key, fallback) =>
	labels && typeof labels[key] === 'string' && labels[key] !== '' ? labels[key] : fallback;

/**
 * MEDIA_PROBE_LINES
 * Pure: the agent's media probe (`probe` action → data.probe, nine known fields, bounded by the
 * server) as labelled lines of TEXT — what the Probe media button shows instead of the raw JSON
 * (C10 S3 #5 / C9 F8). One line per fact, `<label>: <value>`; a boolean is yes / no, a fact the
 * agent could not measure (null) is said so, never left blank; `web_traversable` names the
 * account it was judged for; the problems last, one per line. A value that is not the probe's
 * shape (an older or broken server) yields no lines: the caller then shows the server's sentence
 * alone. No imports: unit-tested from test/unit (publication_host_probe_client.test.ts).
 * @param {Object|null|undefined} probe - data.probe
 * @param {Object|null|undefined} labels - the get_label dictionary
 * @returns {string[]}
 */
export const media_probe_lines = (probe, labels) => {
	if (!probe || typeof probe !== 'object' || typeof probe.mode !== 'string') {
		return [];
	}
	const L = (key, fallback) => label_of(labels, key, fallback);
	const yes_no = (value) =>
		value === true
			? L('yes', 'yes')
			: value === false
				? L('no', 'no')
				: L('publication_hosts_probe_not_measured', 'not measured');
	const modes = {
		shared: L('publication_hosts_draft_media_shared', 'shared'),
		copy: L('publication_hosts_draft_media_copy', 'copy'),
		none: L('publication_hosts_draft_media_none', 'none'),
	};
	const reach =
		typeof probe.web_account === 'string' && probe.web_traversable !== null
			? `${yes_no(probe.web_traversable)} (${probe.web_account})`
			: yes_no(probe.web_traversable);
	const facts = [
		[L('publication_hosts_check_media_mode', 'Media mode'), modes[probe.mode] ?? String(probe.mode)],
		[
			L('publication_hosts_draft_media_root', 'Media directory on the publication host'),
			typeof probe.root === 'string' ? probe.root : L('publication_hosts_probe_not_measured', 'not measured'),
		],
		[L('publication_hosts_probe_present', 'Media directory present'), yes_no(probe.present)],
		[L('publication_hosts_check_media_read_only', 'Media read-only'), yes_no(probe.read_only)],
		[L('publication_hosts_probe_publication_dir', 'Publication folder (.publication) present'), yes_no(probe.publication_dir)],
		[L('publication_hosts_probe_own_filesystem', 'A filesystem is mounted on the media directory'), yes_no(probe.own_filesystem)],
		[L('publication_hosts_probe_pub_readable', 'Publication markers readable by the agent'), yes_no(probe.pub_readable)],
		[
			L('publication_hosts_probe_markers', 'Publication markers'),
			typeof probe.pub_markers === 'number'
				? String(probe.pub_markers)
				: L('publication_hosts_probe_not_measured', 'not measured'),
		],
		[L('publication_hosts_check_media_web_traversable', 'Media reachable by the web server'), reach],
	];
	const problems = Array.isArray(probe.problems) ? probe.problems.map(String) : [];
	const lines = facts.map(([label, value]) => `${label}: ${value}`);
	lines.push(
		`${L('publication_hosts_probe_problems', 'Problems')}: ${
			problems.length === 0 ? L('publication_hosts_probe_no_problems', 'none') : problems.length
		}`,
	);
	for (const problem of problems) lines.push(`- ${problem}`);
	return lines;
}; //end media_probe_lines

// @license-end
