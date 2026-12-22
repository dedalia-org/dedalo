/**
 * ONTOLOGY api_config → a typed, credential-stripped, shape-validated binding.
 *
 * A section BINDS an external service when its ontology node carries
 * `properties.api_config` (zenon1, test3 — plus rsc205, whose copy is a stale
 * duplicate left by a 2024 edit). A binding is NOT externality: whether a
 * section's non-address ids are remote records is `isExternalReferenceSection`
 * (record_fields.ts — the binding AND an owned component_external), the ONE
 * externality predicate; there is deliberately no boolean form of the binding
 * here (2026-09-24 — `isExternalSectionTipo` answered "external" for rsc205's
 * residue and was deleted, not redefined). That property is CATALOGUING DATA:
 * anyone who can edit the ontology can change where the server points.
 * Everything in this module follows from that one fact:
 *
 *  - the ontology proposes, the operator disposes — but at the DOOR, not here.
 *    Parse validates SHAPE only (object, bare entity, parseable http(s) URLs
 *    without embedded credentials, response_map). The operator's host
 *    allowlist (`DEDALO_EXTERNAL_ALLOWED_HOSTS`) is consulted in exactly one
 *    place: transport.ts `fetchExternalJson`, on the final URL, before any DNS.
 *    CLASSIFICATION (is this section external? — record_fields.ts, the TM
 *    restore's section_id transform, section_id.ts) never consults it: egress
 *    policy governs what this server CONTACTS, and a classification contacts
 *    nothing. Checking it here made every TM restore fail `update.refused` on
 *    an install with the default empty allowlist (2026-09-27);
 *  - `ui_base_url` must be http(s), so an edit cannot turn a record link into
 *    `javascript:…` in every user's browser;
 *  - any CREDENTIAL-SHAPED key is STRIPPED before the value is typed, and the
 *    strip is reported. Credentials come from the config readers on a
 *    `scope:'secret'` catalog entry, never from here. Stripping rather than
 *    refusing is deliberate: a legacy install with a key pasted into the
 *    ontology must keep working (minus the key), not fail to boot a section.
 *
 * The resolved binding is cached through `createOntologyCache`, which IS the
 * right lifecycle here — the content is ontology-derived, so an ontology
 * write should drop it. It does NOT depend on the host allowlist (parse never
 * reads it), so an allowlist change needs no invalidation here. (The circuit
 * breaker deliberately does NOT use it; see breaker.ts.)
 */

import { createOntologyCache } from '../core/ontology/cache_factory.ts';
import {
	currentOntologyGeneration,
	memoizeAtGeneration,
} from '../core/ontology/cache_invalidation.ts';
import { getPropertiesByTipo } from '../core/ontology/resolver.ts';
import {
	ApiConfigRefused,
	CREDENTIAL_SHAPED_KEY,
	vetResponseMap,
	vetUrlField,
} from './api/publish.ts';
import type { ExternalApiConfig, ResolvedExternalService } from './api/types.ts';
import type { ResponseMap } from './descriptor_types.ts';
import { ExternalServiceError } from './errors.ts';
import { getExternalService } from './registry.ts';

/** Section tipo → its resolved external binding (null = not an external section). */
const resolvedBySection = createOntologyCache<string, ResolvedExternalService | null>();

function badConfig(sectionTipo: string, detail: string, service = 'unknown'): never {
	throw new ExternalServiceError({ service, kind: 'bad_config', sectionTipo, detail });
}

/**
 * One URL field's shape (the leaf's `vetUrlField`), as THE parser's typed failure:
 * a refusal becomes `bad_config` on this section.
 */
function validateUrlField(
	sectionTipo: string,
	service: string,
	field: string,
	value: unknown,
	fetched = false,
): string {
	return asBadConfig(sectionTipo, () => vetUrlField(service, field, value, fetched));
}

/** The response_map (the leaf's `vetResponseMap`), as THE parser's typed failure. */
function parseResponseMap(sectionTipo: string, service: string, raw: unknown): ResponseMap {
	return asBadConfig(sectionTipo, () => vetResponseMap(service, raw));
}

/** Run a leaf vetting step; its refusal is rethrown as this section's `bad_config`. */
function asBadConfig<T>(sectionTipo: string, vet: () => T): T {
	try {
		return vet();
	} catch (error) {
		if (error instanceof ApiConfigRefused) badConfig(sectionTipo, error.detail, error.service);
		throw error;
	}
}

/**
 * THE parser. Every api_config in the installation goes through it, and nothing
 * else may build an `ExternalApiConfig` — the constructor IS the validation.
 * Throws `bad_config` only; never returns a partly-vetted object. A host outside
 * the allowlist PARSES — the request to it is refused `blocked_host` at the
 * door (transport.ts), never here.
 */
export function parseApiConfig(raw: unknown, context: { sectionTipo: string }): ExternalApiConfig {
	const { sectionTipo } = context;
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		badConfig(sectionTipo, 'api_config is not an object');
	}
	const source = raw as Record<string, unknown>;

	// Credential strip, FIRST — before anything downstream can read a value.
	const stripped = Object.keys(source).filter((key) => CREDENTIAL_SHAPED_KEY.test(key));
	if (stripped.length > 0) {
		console.warn(
			`[external:unknown] bad_config section=${sectionTipo} credential-shaped api_config key(s) ignored: ${stripped.join(', ')} — secrets belong in ../private/.env on a scope:'secret' catalog key, never in the ontology`,
		);
	}

	const entity = source.entity;
	if (typeof entity !== 'string' || !/^[a-z0-9_]+$/i.test(entity)) {
		badConfig(sectionTipo, 'api_config.entity is missing or not a bare name');
	}
	const service = entity.toLowerCase();

	const apiUrl = validateUrlField(sectionTipo, service, 'api_url', source.api_url, true);
	const apiUrlSearch =
		source.api_url_search === undefined || source.api_url_search === null
			? null
			: validateUrlField(sectionTipo, service, 'api_url_search', source.api_url_search, true);
	// ui_base_url is RENDERED, not fetched: its scheme is what matters (the
	// `javascript:` case). The fetched URLs get the same shape checks; WHERE the
	// server may go is decided at the door.
	const uiBaseUrl =
		source.ui_base_url === undefined || source.ui_base_url === null
			? null
			: validateUrlField(sectionTipo, service, 'ui_base_url', source.ui_base_url);

	return {
		entity: service,
		apiUrl,
		apiUrlSearch,
		uiBaseUrl,
		responseMap: parseResponseMap(sectionTipo, service, source.response_map),
	};
}

/**
 * The section's external binding, or null when the section is a normal one.
 *
 * An api_config naming an UNREGISTERED service throws
 * `ExternalServiceNotRegisteredError` — it is never quietly reported as "not an
 * external section", which would turn a typo into an empty component.
 */
export async function getExternalServiceForSection(
	sectionTipo: string,
): Promise<ResolvedExternalService | null> {
	const cached = resolvedBySection.get(sectionTipo);
	if (cached !== undefined) return cached;
	const generation = currentOntologyGeneration();
	const properties = await getPropertiesByTipo(sectionTipo);
	const raw =
		typeof properties === 'object' && properties !== null
			? (properties as Record<string, unknown>).api_config
			: undefined;
	if (raw === undefined || raw === null) {
		await memoizeAtGeneration(resolvedBySection, sectionTipo, null, generation, sectionTipo);
		return null;
	}
	const apiConfig = parseApiConfig(raw, { sectionTipo });
	const model = getExternalService(apiConfig.entity, { sectionTipo });
	const resolved: ResolvedExternalService = { sectionTipo, model, apiConfig };
	await memoizeAtGeneration(resolvedBySection, sectionTipo, resolved, generation, sectionTipo);
	return resolved;
}
