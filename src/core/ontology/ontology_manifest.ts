/**
 * THE ONTOLOGY MANIFEST, CLIENT SIDE — read an ontology source's catalog (which
 * TLDs it offers, their metadata and their DECLARED dependencies) on the
 * SERVER, for the installer and anything else that must choose
 * ontologies before importing them.
 *
 * The manifest is what the master builds (data_io_import.ts
 * buildOntologyUpdateInfo, served by dd_utils_api.get_ontology_update_info):
 * `{info: ontology.json verbatim, files: [{tld, section_tipo, url}]}`.
 * `info.active_ontologies[i].dependencies` — `{tld, main, mandatory}` objects
 * (main `ontology35` = the TLD's ontology, `hierarchy1` = its thesaurus) — is
 * present only when the master DECLARES them (registry field hierarchy60 —
 * WC-2026-10-10-ontology-dependencies-hierarchy60); ABSENT means "not
 * declared" (an older server, or a registry row without the field) and is
 * reported as `null` here, never as `[]`, so a caller cannot mistake it for
 * "needs nothing". The list goes through THE shared normalizer
 * (ontology_dependencies.ts normalizeOntologyDependencies — the one the
 * master's export applies too): a bad item is a WARNING, never a refused
 * manifest.
 *
 * `info.files_sha256` — `{"<name>.copy.gz": "<hex sha256>"}`, every served
 * file's digest (U-41, WC-2026-10-30-ontology-file-digests) — rides out on
 * each ontology as `sha256` (matrix_dd: `matrixDdSha256`), and the stager
 * verifies the fetched bytes against it before extract — the update's stager
 * AND the installer's stage_ontologies (T1-26), whose vendored release reads its
 * own ontology.json's map through the same reader (ontology_file_digests.ts). ABSENT (an older
 * master, a hand-built package) = unverified, accepted with a warning by both;
 * a MALFORMED map refuses the manifest.
 *
 * TWO SOURCES, ONE PARSER:
 *   - a local directory in the server export layout (`ontology.json` +
 *     `<tld>.copy.gz` [+ `matrix_dd.copy.gz`]): readLocalOntologyManifest reuses
 *     the master's own builder with a `file://` base;
 *   - a configured master: fetchOntologyManifest.
 *
 * THE NETWORK CALL (engineering/OUTBOUND_SPEC.md §2): `fetchBoundedText`, the
 * transport core without the public-address policy — a master on the
 * institution's LAN is legitimate — behind THIS module's NAMED policy,
 * `assertConfiguredMasterUrl`: the URL must be EXACTLY a configured master API
 * URL (operator configuration: ONTOLOGY_SERVERS or the plan's official
 * constant), never client text. Explicit total deadline and byte ceiling; any
 * redirect refused; failures reported in words that never echo an address.
 * Census: test/unit/outbound_fetch_tripwire.test.ts (ADDRESS_POLICY).
 */

import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { DedaloError } from '../errors/index.ts';
import { fetchBoundedText, outboundFailureReason } from '../security/ssrf_guard.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../update/version.ts';
import { isTestFixtureTld } from './core_tlds.ts';
import {
	assertTlsVerificationOn,
	buildOntologyUpdateInfo,
	type ManifestFileItem,
	manifestFileItemSchema,
} from './data_io_import.ts';
import { normalizeOntologyDependencies, type OntologyDependency } from './ontology_dependencies.ts';
import { filesSha256Schema } from './ontology_file_digests.ts';

/** Total deadline of the manifest request. */
export const MANIFEST_TIMEOUT_MS = 30_000;
/** Byte ceiling of the manifest body (ontology.json name_data grows per language). */
export const MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

const activeOntologySchema = z
	.object({
		tld: z.string(),
		name: z.string().nullable().optional(),
		name_data: z.unknown().optional(),
		typology_id: z.union([z.number(), z.string()]).nullable().optional(),
		typology_name: z.string().nullable().optional(),
		// Normalized by hand (normalizeOntologyDependencies): a bad item is a WARNING, not a refused manifest.
		dependencies: z.unknown().optional(),
	})
	.passthrough();

/** The manifest wire shape (the `data` of get_ontology_update_info). */
export const ontologyManifestSchema = z.object({
	info: z
		.object({
			version: z.string().optional(),
			active_ontologies: z.array(activeOntologySchema).optional(),
			files_sha256: filesSha256Schema.optional(),
		})
		.passthrough()
		.nullable(),
	files: z.array(manifestFileItemSchema),
});

/** One ontology a source offers. */
export interface ManifestOntology {
	tld: string;
	name: string;
	name_data: unknown;
	typology_id: number | string | null;
	typology_name: string | null;
	/** Declared dependencies (normalized `{tld, main, mandatory}`); null = NOT declared. */
	dependencies: OntologyDependency[] | null;
	/** The file's URL (`file://` for a local source). */
	url: string;
	/** The file's sha256 from `info.files_sha256`; absent = the master publishes none. */
	sha256?: string;
}

export type ManifestResult =
	| {
			ok: true;
			version: string | null;
			ontologies: ManifestOntology[];
			/** The private-lists file (matrix_dd.copy.gz), when the source ships one. */
			matrixDdUrl: string | null;
			/** matrix_dd.copy.gz's sha256 from `info.files_sha256`; absent = none published. */
			matrixDdSha256?: string;
			warnings: string[];
	  }
	| { ok: false; reason: string };

type ActiveOntology = z.infer<typeof activeOntologySchema>;

const TLD_RE = /^[a-z]{2,}$/;

/** The export's data dump: TLD-shaped, never an ontology (doc of parseOntologyManifest). */
const NOT_AN_ONTOLOGY: ReadonlySet<string> = new Set(['matrix']);

/** info.active_ontologies by (lowercased) TLD. */
function infoByTld(
	info: { active_ontologies?: ActiveOntology[] } | null,
): Map<string, ActiveOntology> {
	const byTld = new Map<string, ActiveOntology>();
	for (const entry of info?.active_ontologies ?? [])
		byTld.set(entry.tld.trim().toLowerCase(), entry);
	return byTld;
}

/** One file + its metadata (or the bare-TLD fallback, warned). */
function manifestOntology(
	file: ManifestFileItem,
	meta: ActiveOntology | undefined,
	warnings: string[],
): ManifestOntology {
	if (meta === undefined) {
		warnings.push(`the manifest lists '${file.tld}' without metadata (no active_ontologies entry)`);
		return { ...bareOntology(file.tld), url: file.url };
	}
	return {
		tld: file.tld,
		name: meta.name ?? file.tld,
		name_data: meta.name_data ?? null,
		typology_id: meta.typology_id ?? null,
		typology_name: meta.typology_name ?? null,
		dependencies: normalizeOntologyDependencies(file.tld, meta.dependencies, warnings),
		url: file.url,
	};
}

function bareOntology(tld: string): Omit<ManifestOntology, 'url'> {
	return {
		tld,
		name: tld,
		name_data: null,
		typology_id: null,
		typology_name: null,
		dependencies: null,
	};
}

/** `{sha256}` when `digests` names `<tld>.copy.gz`, else nothing (absent ≠ empty). */
function digestField(
	digests: Record<string, string> | undefined,
	tld: string,
): { sha256?: string } {
	const sha256 = digests?.[`${tld}.copy.gz`];
	return sha256 === undefined ? {} : { sha256 };
}

/** The first schema issue, as a path + message (never the payload itself). */
function shapeReason(error: z.ZodError): string {
	const issue = error.issues[0];
	const path = issue?.path.join('.') || '(root)';
	return `the manifest does not have the expected shape (${path}: ${issue?.message ?? 'invalid'})`;
}

/**
 * Parse a manifest (`{info, files}`): the files joined with their info entries by
 * TLD. Non-TLD files are not ontologies: `matrix` is dropped, `matrix_dd`
 * becomes `matrixDdUrl`. A file without an info entry is offered under its bare
 * TLD, with a warning.
 */
export function parseOntologyManifest(raw: unknown): ManifestResult {
	const parsed = ontologyManifestSchema.safeParse(raw);
	if (!parsed.success) return { ok: false, reason: shapeReason(parsed.error) };
	const { info, files } = parsed.data;
	const metadata = infoByTld(info);
	const warnings: string[] = [];
	const digests = info?.files_sha256;
	const ontologies = files
		.filter((file) => TLD_RE.test(file.tld) && !NOT_AN_ONTOLOGY.has(file.tld))
		.map((file) => ({
			...manifestOntology(file, metadata.get(file.tld), warnings),
			...digestField(digests, file.tld),
		}));
	// Listed by ontology.json, no package beside it (campaign C4 S4: `mht` vanished
	// from the offer without a word). The suite's `test` fixture is no offer at all.
	const packaged = new Set(files.map((file) => file.tld));
	const unpackaged = [...metadata.keys()].filter(
		(tld) => !packaged.has(tld) && !isTestFixtureTld(tld),
	);
	if (unpackaged.length > 0) {
		warnings.push(
			`listed by the source's ontology.json without a package (<tld>.copy.gz), not offered: ${unpackaged.join(', ')}`,
		);
	}
	const matrixDd = digestField(digests, 'matrix_dd').sha256;
	return {
		ok: true,
		version: info?.version ?? null,
		ontologies,
		matrixDdUrl: files.find((file) => file.tld === 'matrix_dd')?.url ?? null,
		...(matrixDd === undefined ? {} : { matrixDdSha256: matrixDd }),
		warnings,
	};
}

/**
 * The manifest of a local directory in the server export layout, built by the
 * master's own builder with a `file://` base (so every `url` is a file URL).
 */
export function readLocalOntologyManifest(dir: string): ManifestResult {
	let built: ReturnType<typeof buildOntologyUpdateInfo>;
	try {
		built = buildOntologyUpdateInfo(dir, pathToFileURL(dir).href);
	} catch (error) {
		return {
			ok: false,
			reason: `the ontology directory cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unreadable'})`,
		};
	}
	return parseOntologyManifest(built.data);
}

// ---------------------------------------------------------------------------
// the network source
// ---------------------------------------------------------------------------

/** A URL in its normalized form, or null when it does not parse. */
function normalizedUrl(url: string): string | null {
	try {
		return new URL(url).href;
	} catch {
		return null;
	}
}

/**
 * THE ADDRESS POLICY of this module: `url` must be EXACTLY (after URL
 * normalization) one of the `allowed` configured master URLs. Throws
 * `internal.invariant` otherwise — a caller that passes anything else has a
 * bug, never a user error (the URL is operator configuration, not request text).
 */
export function assertConfiguredMasterUrl(url: string, allowed: readonly { url: string }[]): void {
	const target = normalizedUrl(url);
	const configured = allowed.some(
		(entry) => target !== null && normalizedUrl(entry.url) === target,
	);
	if (!configured) {
		throw new DedaloError('internal.invariant', {
			message: 'ontology manifest: the URL is not a configured ontology server',
		});
	}
}

/**
 * The master's certificate comes from the installer's local certificate authority
 * (VM F7). That authority is restricted to its own addresses, IP ones included, and
 * BoringSSL — the TLS library of this runtime — supports no restriction on an IP
 * address: it refuses every certificate naming one, whoever is trusted. Trusting the
 * authority cannot help, so the panel says what does.
 */
function isLocalAuthorityFailure(error: unknown): boolean {
	const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
	return cause?.code === 'UNSUPPORTED_CONSTRAINT_TYPE';
}

/**
 * A thrown transport failure, in words that never echo an address. `kind` names the
 * master's role: the code panel (update_code.ts) words its failures here too.
 */
export function masterFailureReason(
	serverName: string,
	error: unknown,
	kind: 'ontology' | 'code' = 'ontology',
): string {
	const coordinates = (error as { coordinates?: { status?: unknown; reason?: unknown } })
		.coordinates;
	const status = coordinates?.status;
	if (status === 403) {
		return `HTTP 403 — the ${kind} server '${serverName}' refused this request (access code or Dédalo version not accepted)`;
	}
	if (typeof status === 'number') return `unreachable (HTTP ${status})`;
	if (isLocalAuthorityFailure(error)) {
		return `unreachable (certificate) — the ${kind} server '${serverName}' uses a certificate of a Dédalo local certificate authority, which another Dédalo server cannot check: it needs one from Let's Encrypt or from its institution`;
	}
	return `unreachable (${outboundFailureReason(coordinates) ?? 'transport'})`;
}

/** The envelope's failure message, when it carries a usable one. */
function envelopeFailure(envelope: { error?: { message?: unknown } }): string {
	const message = envelope.error?.message;
	return typeof message === 'string' && message !== ''
		? message
		: 'the ontology server refused the request';
}

/** A master's manifest as it answered it (the `data` of its envelope), or why there is none. */
export type MasterManifestAnswer =
	| { ok: true; data: unknown }
	/** `cause`: the transport's own failure, for the log — `reason` is the sentence. */
	| { ok: false; reason: string; cause?: unknown };

const masterEnvelopeSchema = z.looseObject({
	ok: z.unknown().optional(),
	data: z.unknown().optional(),
	error: z.looseObject({ message: z.unknown().optional() }).optional().catch(undefined),
});
type MasterEnvelope = z.infer<typeof masterEnvelopeSchema>;

/** The body's envelope; null when the JSON is no object, undefined when it is no JSON. */
function envelopeOf(text: string): MasterEnvelope | null | undefined {
	try {
		return masterEnvelopeSchema.nullable().catch(null).parse(JSON.parse(text));
	} catch {
		// swallow:probe a body that is not JSON is told by the caller, which names the server's answer
		return undefined;
	}
}

/** An envelope-v2 body → the manifest's own data, or the server's refusal. */
function answerFromBody(text: string): MasterManifestAnswer {
	const envelope = envelopeOf(text);
	if (envelope === undefined) {
		return { ok: false, reason: 'the ontology server answered something that is not JSON' };
	}
	if (envelope?.ok === true) return { ok: true, data: envelope.data };
	if (envelope?.ok === false) return { ok: false, reason: envelopeFailure(envelope) };
	return { ok: false, reason: 'the ontology server answered an unrecognised envelope' };
}

/**
 * Fetch a configured master's manifest, UNPARSED
 * (`dd_utils_api.get_ontology_update_info`, this engine's version + the
 * server's access code). Refuses BEFORE any socket when `server.url` is not one
 * of `allowed` (assertConfiguredMasterUrl). Never throws for a network or server
 * failure: `{ok:false, reason}`.
 */
export async function fetchOntologyManifestAnswer(
	server: { name: string; url: string; code: string },
	allowed: readonly { url: string }[],
	options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<MasterManifestAnswer> {
	assertTlsVerificationOn();
	const body = JSON.stringify({
		dd_api: 'dd_utils_api',
		action: 'get_ontology_update_info',
		options: { version: formatVersion(DEDALO_DATA_VERSION), code: server.code },
	});
	let text: string;
	assertConfiguredMasterUrl(server.url, allowed);
	try {
		text = await fetchBoundedText(server.url, {
			init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
			timeoutMs: options.timeoutMs ?? MANIFEST_TIMEOUT_MS,
			maxBytes: options.maxBytes ?? MANIFEST_MAX_BYTES,
		});
	} catch (error) {
		return { ok: false, reason: masterFailureReason(server.name, error), cause: error };
	}
	return answerFromBody(text);
}

/** {@link fetchOntologyManifestAnswer}, parsed (parseOntologyManifest). */
export async function fetchOntologyManifest(
	...args: Parameters<typeof fetchOntologyManifestAnswer>
): Promise<ManifestResult> {
	const answer = await fetchOntologyManifestAnswer(...args);
	return answer.ok ? parseOntologyManifest(answer.data) : answer;
}
