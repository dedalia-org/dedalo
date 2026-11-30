/**
 * EVERY STOP LINKS ITS FIX (clarity plan §3.5). Each item id and each refusal of `provision init`
 * has one entry in the troubleshooting page, at a stable anchor; init prints that address under
 * every decision (beside its `--decide` line), under every item that needs the operator's action,
 * and as the last line of every refusal. The operator never searches for what a stop means.
 *
 * THE ANCHOR RULE (the page states it; test/unit/publication_host_operator_doc.test.ts holds ids ⇄
 * anchors both ways, stale red): `init-` + the id with every `.` and `_` written `-`. An id that
 * ends in a file's `<sha8>` (`web.vhost.5e816c0f`) has its family's entry (`init-web-vhost`).
 *
 * THE REFUSAL IDS are the closed set below: why init stopped, as a stable name — never printed as
 * a word (an id belongs in a `--decide` hint or an address only), only inside the address.
 *
 * PURE, ZERO-DEPENDENCY.
 */

/** The published manual (mkdocs.yml `site_url`; a root gate holds the two equal), WITH its trailing '/':
 * written whole, the version segment is visibly a directory (docs_versioning_tripwire). */
export const DOCS_BASE = 'https://dedalo.dev/docs/v7/';
/** The troubleshooting page as the site serves it (directory URLs). */
export const TROUBLESHOOTING_URL = `${DOCS_BASE}install/publication_host_troubleshooting/`;

/** Why init refused to go on. Each has a troubleshooting entry headed by its id. */
export const REFUSAL_IDS = Object.freeze([
	// init was not started the way install.sh starts it (the footgun guards).
	'refused.start',
	// a directory or file init must trust could be changed by an account other than root.
	'refused.trust',
	// another run holds this instance.
	'refused.locked',
	// the journal of earlier runs is not one init wrote.
	'refused.journal',
	// the staged source is not the one the operator confirmed.
	'refused.source',
	// the draft cannot be read, is not a draft, or is for another instance; or a first run has none.
	'refused.draft',
	// the declaration already on the host cannot be read or is not one.
	'refused.declaration',
	// an earlier run did not finish (--resume), or cannot be resumed.
	'refused.unfinished',
	// a --decide names an option the item does not have.
	'refused.answer',
	// an answer leaves a required item undone.
	'refused.skipped',
	// a decision is still open before anything is done.
	'refused.decision',
	// something only the operator can do (a prerequisite) is needed before anything is done.
	'refused.action',
	// the operator said no at the confirmation.
	'refused.declined',
	// there is something to do but the draft gives no complete declaration.
	'refused.layout',
	// the run ended with required decisions still open.
	'refused.open',
	// required items were not done: they wait for something the operator chose to do by hand.
	'refused.waiting',
] as const);
export type RefusalId = (typeof REFUSAL_IDS)[number];

const FILE_SUFFIX = /\.[0-9a-f]{8}$/;

/** The anchor of an item or refusal id (the module header's rule). */
export function helpAnchor(id: string): string {
	return `init-${id.replace(FILE_SUFFIX, '').replace(/\.$/, '').replace(/[._]/g, '-')}`;
}

/** The address of an id's troubleshooting entry. */
export function helpUrl(id: string): string {
	return `${TROUBLESHOOTING_URL}#${helpAnchor(id)}`;
}

/** The one line that carries it. */
export function helpLine(id: string): string {
	return `what this means and how to fix it: ${helpUrl(id)}`;
}
