/**
 * publication_api widget — display-only panel (no execute action); its eager
 * catalog value comes from diffusion config constants (PHP get_ar_widgets).
 * Best-effort on the TS engine: domain/resolve_levels come from DEDALO_DIFFUSION_*
 * env, the publication languages from the ONE resolved set (config.diffusion.langs
 * — derived from the project languages when the key is unset), diffusion_map from
 * the ontology diffusion scan.
 * api_web_user_code_multiple = API_WEB_USER_CODE_MULTIPLE (config.diffusion
 * .publicationApiUsers): one Swagger-docu button per publication server API v1
 * database. Codes reach the client — safe only because the maintenance read is
 * gated by canAccessMaintenanceArea (security/permissions.ts): the superuser, or a
 * global admin OR a developer whose profile grants dd88 at the maintenance level —
 * every such caller sees these codes.
 *
 * THE API DOCS BUTTONS COME FROM THE PAIRING
 * (engineering/wire_contract/WC-2026-11-28-publication-api-docs-from-pairing.md).
 * `publication_api_docs` holds one entry per PAIRED publication host (the registry,
 * publication_host/registry.ts): its `public_url` ORIGIN + that host's API mount paths.
 * The paths are the ones init derives for that host — derive() of the panel draft paired
 * to it (drafts.ts deriveDraft + pairedRecord: the agent's own derivation, run on the draft
 * the panel built) — or, for a host paired without a panel draft, the agent's
 * DEFAULT_API_PATHS. `paths_from` says which, so the panel never presents a guess as a fact.
 * A store that cannot be read is reported in `publication_api_docs_problem`, never as
 * "nothing paired".
 *
 * ONE DERIVATION WITH INIT (clarity plan P4). The two addresses come out of the agent's
 * `provision/public_urls.ts` publicApiUrls — the list `provision init` fetches through the web
 * server on its last screen — so the page init proved is the page the button opens. Each entry
 * also carries that WHOLE list (`urls`), which the publication_hosts widget shows on the paired
 * host's card. Gate: test/unit/publication_host_final_urls_native.test.ts.
 *
 * `publication_api_v2_url` = DEDALO_PUBLICATION_API_V2_URL: an explicit override for a v2
 * API that was NOT paired through the panel. It must be an absolute http(s) address
 * (config/readers.ts readPublicationApiV2Url refuses a root-relative value at boot: the
 * browser resolves it against the WORK host, which never serves the v2 API — the measured
 * 404 of 2026-11-28). Gate: test/unit/publication_api_docs_native.test.ts.
 */

import { DEFAULT_API_PATHS } from '../../../../publication/host_agent/src/provision/layout.ts';
import {
	DOCS_PAGE_ID,
	type PublicUrl,
	publicApiUrls,
	publicUrlOf,
} from '../../../../publication/host_agent/src/provision/public_urls.ts';
import {
	DraftsStoreError,
	deriveDraft,
	pairedRecord,
	type StoredDraft,
} from '../../publication_host/drafts.ts';
import { RegistryError, type RegistryFile } from '../../publication_host/registry.ts';
import type { WidgetModule } from './support.ts';

/**
 * One public address of a paired host's APIs — an entry of the list `provision init` fetches on
 * its last screen (public_urls.ts PublicUrl, its plain-words `what` left to the client's labels).
 */
export interface PublicApiAddress {
	/** Stable id (`v2.health`, `v2.docs`, `v2.swagger.css`, `v1.docs`…): the client labels by it. */
	id: string;
	api: 'v2' | 'v1';
	url: string;
	kind: PublicUrl['kind'];
	/** The page that loads this file (by id), null for a page or an answer. */
	loaded_by: string | null;
}

/** The wire form of init's list (same entries, same order). */
export function publicApiAddresses(urls: readonly PublicUrl[]): PublicApiAddress[] {
	return urls.map((entry) => ({
		id: entry.id,
		api: entry.api,
		url: entry.url,
		kind: entry.kind,
		loaded_by: entry.loadedBy ?? null,
	}));
}

/** One paired host's docs launchers. */
export interface PublicationApiDocsEntry {
	/** Registry name of the host. */
	name: string;
	/** The host's public origin (registry `public_url`); null = none recorded, no button. */
	public_url: string | null;
	/** `<origin><v2 path>/docs` (Swagger UI / Scalar), null without a public_url. */
	v2_docs_url: string | null;
	/** `<origin><v1 path>/docu/ui/`, null when the host serves no v1 or has no public_url. */
	v1_docs_url: string | null;
	/**
	 * Where the paths come from: the paired panel draft, the agent's defaults (no panel draft
	 * is paired), or `drafts_unreadable` (P2-22) — the defaults because the drafts store could
	 * not be read, so a paired draft's own paths are NOT known.
	 */
	paths_from: 'draft' | 'default' | 'drafts_unreadable';
	/**
	 * EVERY address init's last screen fetches for this host (WC-2026-11-28 addendum
	 * 2026-11-29), in init's order; [] without a public_url.
	 */
	urls: PublicApiAddress[];
}

/** One host's API mount paths and where they come from. */
export interface HostApiPaths {
	v1: string | null;
	v2: string;
	from: PublicationApiDocsEntry['paths_from'];
}

/**
 * The API mount paths of one host: derive() of the panel draft paired to it (the derivation
 * init runs on that draft), else the agent's defaults. A panel draft declares no
 * `site.api_paths` today, so its v2 path IS the default; the draft still decides whether v1 is
 * served. A hand-edited declaration on the host is invisible here (the agent does not report
 * its paths yet) — hence `paths_from`.
 */
export function hostApiPaths(
	host: RegistryFile['hosts'][number],
	registry: RegistryFile,
	drafts: readonly StoredDraft[] | null,
): HostApiPaths {
	if (drafts === null) return { v1: null, v2: DEFAULT_API_PATHS.v2, from: 'drafts_unreadable' };
	const stored = drafts.find((candidate) => pairedRecord(candidate, registry)?.name === host.name);
	if (stored !== undefined) {
		const derived = deriveDraft(stored.draft);
		if ('layout' in derived && derived.layout.site !== null) {
			const site = derived.layout.site;
			return { v1: site.v1?.apiPath ?? null, v2: site.v2ApiPath, from: 'draft' };
		}
	}
	// No panel draft (paired by the CLI from a hand-written declaration), or one derive()
	// refuses: the agent's defaults. v1 is then UNKNOWN, so no v1 button is offered.
	return { v1: null, v2: DEFAULT_API_PATHS.v2, from: 'default' };
}

/** Pure: the docs launchers of every paired host, in registry order (drafts null: unreadable). */
export function publicationApiDocs(
	registry: RegistryFile,
	drafts: readonly StoredDraft[] | null,
	pathsOf: typeof hostApiPaths = hostApiPaths,
): PublicationApiDocsEntry[] {
	return registry.hosts.map((host) => {
		const paths = pathsOf(host, registry, drafts);
		const origin = host.public_url;
		// THE ONE LIST (the agent's public_urls.ts): the addresses `provision init` fetched
		// through the web server on its last screen are the ones these buttons open.
		const urls = origin === null ? [] : publicApiUrls(origin, { v2: paths.v2, v1: paths.v1 });
		return {
			name: host.name,
			public_url: origin,
			v2_docs_url: publicUrlOf(urls, DOCS_PAGE_ID.v2),
			v1_docs_url: publicUrlOf(urls, DOCS_PAGE_ID.v1),
			paths_from: paths.from,
			urls: publicApiAddresses(urls),
		};
	});
}

/** What the panel shows when a store cannot be read: the store and its reason code. */
export interface PublicationApiDocsProblem {
	store: 'registry' | 'drafts';
	reason: string;
}

/** Reads the two stores; a failure is named, never an empty list. */
export async function loadPublicationApiDocs(): Promise<{
	docs: PublicationApiDocsEntry[];
	problem: PublicationApiDocsProblem | null;
}> {
	const { loadRegistry } = await import('../../publication_host/registry.ts');
	const { loadDrafts } = await import('../../publication_host/drafts.ts');
	let registry: RegistryFile;
	try {
		registry = loadRegistry();
	} catch (error) {
		const reason = error instanceof RegistryError ? error.reason : UNEXPECTED;
		return { docs: [], problem: { store: 'registry', reason } };
	}
	// The drafts only refine the paths: without them every host still gets its default-path
	// button, marked `drafts_unreadable` (P2-22), and the panel says why. Only the LOAD is
	// guarded — a fault computing the docs is not a drafts problem.
	let drafts: StoredDraft[] | null = null;
	let problem: PublicationApiDocsProblem | null = null;
	try {
		drafts = loadDrafts().drafts;
	} catch (error) {
		problem = {
			store: 'drafts',
			reason: error instanceof DraftsStoreError ? error.reason : UNEXPECTED,
		};
	}
	return { docs: publicationApiDocs(registry, drafts), problem };
}

/**
 * A store failure that is not the store's own typed refusal: named by this fixed word, never
 * by a field read off an unknown thrown value (P2-23).
 */
const UNEXPECTED = 'unexpected';

/**
 * LEDGER — coverage plan §4.4 D7, KNOWN-OPEN AND UNGATED. NOT an exempt adapter
 * shell (the critics RESCUED it from the §5 exempt list): the whole-body catch
 * below is an ERROR-ENVELOPE CHOICE with a wrong-output consequence. A THROWN
 * diffusion-map scan (`getSectionDiffusionMap` reading a broken ontology
 * diffusion config) collapses into a panel BYTE-IDENTICAL to "diffusion is not
 * configured" — the operator is told nothing is published here, and no error is
 * logged, raised or surfaced anywhere. Closing it means either taking the map
 * reader as a parameter and gating the catch arm against an injected thrower, or
 * distinguishing the two panels — the latter is a behaviour change and needs an
 * engineering/wire_contract/ entry. (The docs launchers are read OUTSIDE that
 * catch: a broken scan does not hide the paired hosts' buttons.)
 */
async function buildPublicationApiValue(): Promise<Record<string, unknown>> {
	const { docs, problem } = await loadPublicationApiDocs().catch(() => ({
		docs: [] as PublicationApiDocsEntry[],
		problem: { store: 'registry', reason: 'unexpected' } as PublicationApiDocsProblem,
	}));
	try {
		const { readEnv } = await import('../../../config/env.ts');
		const { config } = await import('../../../config/config.ts');
		const { getSectionDiffusionMap } = await import('../../diffusion_bridge/diffusion_map.ts');
		const levelsRaw = readEnv('DEDALO_DIFFUSION_RESOLVE_LEVELS');
		const diffusionSections = [...(await getSectionDiffusionMap())];
		return {
			dedalo_diffusion_domain: readEnv('DEDALO_DIFFUSION_DOMAIN') ?? null,
			dedalo_diffusion_resolve_levels:
				levelsRaw !== undefined && levelsRaw !== '' ? Number(levelsRaw) : null,
			api_web_user_code_multiple: config.diffusion.publicationApiUsers,
			publication_api_docs: docs,
			publication_api_docs_problem: problem,
			publication_api_v2_url: config.diffusion.publicationApiV2Url,
			// The ONE resolution of the publication languages (config.diffusion),
			// never a second parse of the raw key: the value may be a JSON array
			// (what the v6->v7 migration writes) and the hand `.split(',')` that
			// stood here turned `["lg-spa","lg-cat"]` into phantom codes.
			//
			// The UNSET case now DERIVES the project languages instead of reporting
			// []. The panel was the wrong one: the frozen oracle
			// (test/parity/fixtures/oracle_harvest/widgets_differential.json,
			// `dedalo_diffusion_langs`) shows the full derived set, i.e. the engine
			// publishes those languages whether or not the key is written — a panel
			// answering "no diffusion languages" contradicted what was published.
			dedalo_diffusion_langs: [...config.diffusion.langs],
			diffusion_map: { sections: diffusionSections, engine_reachable: null },
		};
	} catch {
		return {
			dedalo_diffusion_domain: null,
			dedalo_diffusion_resolve_levels: null,
			api_web_user_code_multiple: [],
			publication_api_docs: docs,
			publication_api_docs_problem: problem,
			publication_api_v2_url: null,
			dedalo_diffusion_langs: [],
			diffusion_map: { sections: [], engine_reachable: null },
		};
	}
}

export const widget: WidgetModule = {
	spec: {
		id: 'publication_api',
		category: 'diffusion',
		label: { kind: 'literal', text: 'Publication server API' },
	},
	eagerValue: buildPublicationApiValue,
};
