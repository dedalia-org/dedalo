// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * HAS_MEDIA_COPY
 * Pure: does this publication-host panel row carry a `media_copy` check?
 * The server appends that check to every host except one its agent says (live
 * media_mode) or said is not a copy host and that holds nothing
 * (src/core/publication_host/media_copy_status.ts),
 * so its presence is the "Reconcile media copy" button's condition.
 * No imports: unit-tested from test/unit (publication_host_media_copy_client.test.ts).
 * @param {Object|null} row - one host row from get_value
 * @returns {boolean}
 */
export const has_media_copy = (row) => {
	const checks = row && Array.isArray(row.checks) ? row.checks : [];
	return checks.some(
		(check) => check !== null && typeof check === 'object' && check.id === 'media_copy',
	);
}; //end has_media_copy

/**
 * SERVES_NO_MEDIA
 * Pure: is this host one that serves no media, so there are no media rules to apply?
 * The agent's own report decides (the row's `media_mode` check); while it is not there
 * (host not reached), the draft the host was paired from says it.
 * @param {Object|null} value - the widget value ({hosts, drafts})
 * @param {string} host_name
 * @returns {boolean}
 */
export const serves_no_media = (value, host_name) => {
	const reported = reported_media_mode(list(value?.hosts).find((row) => row?.name === host_name));
	if (MEDIA_MODES.includes(reported)) {
		return reported === 'none';
	}
	const paired = list(value?.drafts).find((row) => row?.paired_as === host_name);
	return paired?.draft?.media?.mode === 'none';
}; //end serves_no_media

const MEDIA_MODES = Object.freeze(['shared', 'copy', 'none']);
const list = (candidate) => (Array.isArray(candidate) ? candidate : []);
const reported_media_mode = (row) =>
	list(row?.checks).find((check) => check?.id === 'media_mode')?.detail;

// @license-end
