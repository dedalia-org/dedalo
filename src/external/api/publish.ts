/**
 * EXTERNAL FACADE — THE PURE ENTRY: the publication shaper and the api_config
 * vetting it shares with THE parser (external/config.ts parseApiConfig).
 *
 * WHY A SEPARATE ENTRY. Core reaches the external peer only through
 * `src/external/api/`, and only lazily (CONVENTIONS §2 rationale 2): an
 * installation with no external section — nearly all of them — must not load the
 * transport, the breaker or any adapter at boot. The shaper is the exception that
 * proves the rule: the structure-context echo (core/resolve/structure_context.ts)
 * and the parsed request_config (core/relations/request_config/external.ts) call
 * it SYNCHRONOUSLY on the hot read path, so it cannot be lazy. It is therefore a
 * LEAF: it imports no other module of the peer at runtime (type imports only), so
 * a static import of it loads nothing else. `peer_boot_closure_tripwire` proves
 * that — the boot static closure may hold this file and no other external one.
 *
 * Its refusal is a plain `ApiConfigRefused` (service + detail), not the
 * subsystem's `ExternalServiceError` (which would pull the error module, its
 * counters and its logger): the parser converts it to `bad_config` on its
 * section, the shaper turns it into its warning line. The LOG GRAMMAR
 * (`formatExternalError`) lives here for the same reason, and errors.ts builds
 * every message through it — one grammar, one place.
 */

import type { ResponseMap } from '../descriptor_types.ts';
import type { ExternalErrorFields } from '../errors.ts';
import type { PublishedApiConfig } from './types.ts';

/**
 * Key names that may hold a secret. Matched case-insensitively against every
 * api_config key; a hit is dropped and warned about. Deliberately broad — a
 * false positive costs an unused ontology field, a false negative ships a
 * credential to anyone who can read the ontology.
 */
export const CREDENTIAL_SHAPED_KEY =
	/(api[_-]?key|apikey|token|secret|password|passwd|credential|authorization|auth[_-]?header|bearer)/i;

/** The LOG GRAMMAR: `[external:<service>] <kind> origin=… section=… id=…`. */
export function formatExternalError(fields: ExternalErrorFields): string {
	const parts = [`[external:${fields.service}]`, fields.kind];
	if (fields.origin !== undefined) parts.push(`origin=${fields.origin}`);
	if (fields.status !== undefined) parts.push(`status=${fields.status}`);
	if (fields.sectionTipo !== undefined) parts.push(`section=${fields.sectionTipo}`);
	if (fields.remoteId !== undefined) parts.push(`id=${fields.remoteId}`);
	if (fields.detail !== undefined) parts.push(fields.detail);
	return parts.join(' ');
}

/** One api_config field refused by the vetting: which service, and why (never the value). */
export class ApiConfigRefused extends Error {
	constructor(
		readonly service: string,
		readonly detail: string,
	) {
		super(detail);
		this.name = 'ApiConfigRefused';
	}
}

function refuse(service: string, detail: string): never {
	throw new ApiConfigRefused(service, detail);
}

/**
 * Vet one URL field's SHAPE: a non-empty string, parseable, http(s), no
 * embedded credentials. No host allowlist — that is the door's job (header).
 */
export function vetUrlField(
	service: string,
	field: string,
	value: unknown,
	/**
	 * A URL THIS SERVER fetches (`api_url`, `api_url_search`): it may carry no
	 * query string and no fragment. The adapter builds the query; a key pasted
	 * into the URL (`?apikey=…`) is a credential in cataloguing data that the
	 * key-NAME strip cannot see (T2 S09-c). `ui_base_url` is rendered, not
	 * fetched, and keeps whatever query its catalogue needs.
	 */
	fetched = false,
): string {
	if (typeof value !== 'string' || value.trim().length === 0) {
		refuse(service, `api_config.${field} is not a non-empty string`);
	}
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		refuse(service, `api_config.${field} is not a URL`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		// This is the `javascript:` case for ui_base_url, and the `file:`/`gopher:`
		// case for an api_url. Refuse loudly — a silently dropped link is a
		// mystery, a refused one is a bug report.
		refuse(service, `api_config.${field} has a non-http(s) scheme`);
	}
	if (url.username !== '' || url.password !== '') {
		refuse(service, `api_config.${field} carries embedded credentials`);
	}
	// Judged on the RAW text too: `https://host/path?` has an empty `search`.
	if (fetched && (url.search !== '' || url.hash !== '' || /[?#]/.test(value))) {
		// The field is named, the value never is — it may be the credential.
		refuse(
			service,
			`api_config.${field} carries a query string or a fragment — the adapter builds the query; a credential belongs in ../private/.env on a scope:'secret' catalog key`,
		);
	}
	return url.toString();
}

export function vetResponseMap(service: string, raw: unknown): ResponseMap {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) refuse(service, 'api_config.response_map is not an array');
	return raw.map((item, index) => {
		if (typeof item !== 'object' || item === null) {
			refuse(service, `api_config.response_map[${index}] is not an object`);
		}
		const pair = item as Record<string, unknown>;
		if (typeof pair.local !== 'string' || typeof pair.remote !== 'string') {
			refuse(service, `api_config.response_map[${index}] needs string local + remote`);
		}
		return { local: pair.local, remote: pair.remote };
	});
}

/**
 * The ONLY keys an api_config may put on the wire. An ALLOWLIST, not a
 * denylist: the credential regex catches a key called `api_token`, but only an
 * allowlist catches a future `internal_admin_url` or `debug_dump`. Everything
 * unlisted — including rsc205's cataloguer note `info` — is dropped.
 */
const PUBLISHABLE_API_CONFIG_KEYS: readonly string[] = ['entity', 'ui_base_url', 'response_map'];

/**
 * Declared keys that are the SERVER's and stay on it: validated like the rest (a
 * binding with a bad one is not published at all), never put on the wire, and
 * not reported as "dropped" — they are expected. `api_url` / `api_url_search`
 * are fetched by this server through the outbound door; no client code reads
 * them (T2 S09-c, WC-2026-11-19-external-api-url-unpublished).
 */
const SERVER_ONLY_API_CONFIG_KEYS: readonly string[] = ['api_url', 'api_url_search'];

/**
 * THE PUBLICATION SHAPER — the one function that turns a raw ontology
 * `api_config` into something a browser may receive. Both publication paths go
 * through it: the parsed `request_config[].api_config`
 * (core/relations/request_config/external.ts) and the structure-context
 * emitted-properties echo (core/resolve/structure_context.ts).
 *
 * Guarantees, in the order they are enforced:
 *  1. CREDENTIAL-SHAPED keys are stripped (same regex as parseApiConfig);
 *  2. only PUBLISHABLE_API_CONFIG_KEYS survive;
 *  3. every URL is parseable, http(s) and free of embedded credentials.
 *     `ui_base_url` is the one that matters most: the portal concatenates it
 *     with a section_id and hands the result to open_window
 *     (client/dedalo/core/component_portal/js/component_portal.js:2054), so a
 *     `javascript:` value stored in the ontology would be stored XSS on a
 *     curator's click.
 *
 * WHY NO HOST ALLOWLIST HERE (nor in parseApiConfig). `DEDALO_EXTERNAL_ALLOWED_HOSTS`
 * governs what THIS SERVER contacts, and is enforced only at the outbound door
 * (transport.ts). The one URL published (`ui_base_url`) is opened by the CURATOR'S
 * BROWSER — a different trust boundary — and gating them on the server's
 * egress list would silently break a working catalogue link on every install
 * that has not opted into server-side fetching yet.
 *
 * NEVER THROWS. Both call sites are read paths whose job is to render a form;
 * a mis-catalogued api_config must degrade to "no external binding published",
 * loudly logged, not 500 a section read. (Same posture as
 * component_external/value.ts deriveExternalValue.)
 */
export function publishApiConfig(
	raw: unknown,
	context: { sectionTipo: string },
): PublishedApiConfig | null {
	const { sectionTipo } = context;
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		console.warn(
			`[external:unknown] bad_config section=${sectionTipo} api_config is not an object — not published`,
		);
		return null;
	}
	const source = raw as Record<string, unknown>;

	// (1) credential strip, FIRST — before any value is read.
	const credentialKeys = Object.keys(source).filter((key) => CREDENTIAL_SHAPED_KEY.test(key));
	if (credentialKeys.length > 0) {
		console.warn(
			`[external:unknown] bad_config section=${sectionTipo} credential-shaped api_config key(s) not published: ${credentialKeys.join(', ')} — secrets belong in ../private/.env on a scope:'secret' catalog key, never in the ontology`,
		);
	}
	// (2) unknown keys dropped.
	const droppedKeys = Object.keys(source).filter(
		(key) =>
			!credentialKeys.includes(key) &&
			!PUBLISHABLE_API_CONFIG_KEYS.includes(key) &&
			!SERVER_ONLY_API_CONFIG_KEYS.includes(key),
	);
	if (droppedKeys.length > 0) {
		console.warn(
			`[external:unknown] section=${sectionTipo} api_config key(s) not on the publishable allowlist, dropped: ${droppedKeys.join(', ')}`,
		);
	}

	try {
		const entity = source.entity;
		if (typeof entity !== 'string' || !/^[a-z0-9_]+$/i.test(entity)) {
			refuse('unknown', 'api_config.entity is missing or not a bare name');
		}
		const service = entity.toLowerCase();
		// (3) URL vetting — shape only; see above on why the host allowlist is not
		// this boundary's control.
		// The server-only URLs are VETTED (a binding the server itself would refuse
		// is not half-published) and then left out.
		vetUrlField(service, 'api_url', source.api_url, true);
		if (source.api_url_search !== undefined && source.api_url_search !== null) {
			vetUrlField(service, 'api_url_search', source.api_url_search, true);
		}
		const published: PublishedApiConfig = {
			entity: service,
			...(source.ui_base_url === undefined || source.ui_base_url === null
				? {}
				: {
						ui_base_url: vetUrlField(service, 'ui_base_url', source.ui_base_url),
					}),
			response_map: vetResponseMap(service, source.response_map),
		};
		return published;
	} catch (error) {
		// A PARTLY vetted binding is a trap (the client would build a link from a
		// half-valid config), so a single bad field refuses the whole object.
		console.warn(
			`[external:unknown] section=${sectionTipo} api_config refused, not published: ${refusalReason(error, sectionTipo)}`,
		);
		return null;
	}
}

/** The log sentence of a refused api_config: the typed refusal formatted, else the message. */
function refusalReason(error: unknown, sectionTipo: string): string {
	if (!(error instanceof ApiConfigRefused)) return (error as Error).message;
	return formatExternalError({
		service: error.service,
		kind: 'bad_config',
		sectionTipo,
		detail: error.detail,
	});
}
