/**
 * The level 2 access to hierarchy sections that ROOT'S PROFILE holds — a read-only list
 * for the *Install hierarchies* panel (RDA-929, owner ruling b).
 *
 * Until 2026-12-24 a hierarchy set up by root (every one the installer sets up) wrote
 * level 2 on `<tld>1` and `<tld>2` to the profile root's user record names: in a stock
 * installation the *User* profile, shared by ordinary users. Provisioning no longer does
 * (ontology/hierarchy_provision.ts grantCreator), but the grants already stored remain,
 * and nothing in them tells one an administrator set on purpose. So the engine changes
 * none: it names them, and an administrator judges them in Profiles.
 */

import { sql } from '../../db/postgres.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import { HIERARCHY_MAIN_SECTION } from '../../ontology/ontology_tipos.ts';
import { hierarchyTld } from '../../ontology/tld.ts';
import { currentApplicationLang } from '../../resolve/request_lang.ts';
import { composeContains, locatorJsonVariants } from '../../search/containment.ts';
import {
	PROFILES_SECTION,
	resolveProfileId,
	SECURITY_ACCESS_COMPONENT,
} from '../../security/permissions.ts';
import { SUPERUSER_ID } from '../../security/superuser.ts';

/** The level provisioning granted. A level 1 or 3 entry was set by someone else. */
const PROVISIONED_LEVEL = 2;

/** One text component's stored entries. */
type StoredText = { lang?: string; value?: string }[] | null;

/** One row of the hierarchy registry, as this list reads it. */
interface RegistryName {
	tld: string | null;
	label: string | null;
}

/** One hierarchy whose sections root's profile may write. */
interface RootProfileGrant {
	tld: string;
	/** The hierarchy's stored name; null when its record has none. */
	label: string | null;
	/** The granted sections, `<tld>1` (terms) and/or `<tld>2` (models). */
	section_tipos: string[];
}

interface RootProfileGrants {
	/** The `dd234` record root's user points at, to open it in Profiles. */
	profile: { section_tipo: string; section_id: number; label: string | null };
	/** How many users other than root have that profile. */
	users: number;
	hierarchies: RootProfileGrant[];
}

/** The entry of the application language, else the first with a text. */
function textOf(entries: StoredText, lang: string): string | null {
	if (!Array.isArray(entries)) return null;
	const named = entries.filter((entry) => typeof entry.value === 'string' && entry.value !== '');
	return (named.find((entry) => entry.lang === lang) ?? named[0])?.value ?? null;
}

/** Which registered hierarchies own a granted section: one row per TLD, the first record names it. */
function grantsByHierarchy(
	registry: readonly RegistryName[],
	granted: ReadonlySet<string>,
): RootProfileGrant[] {
	const found = new Map<string, RootProfileGrant>();
	for (const row of registry) {
		const tld = hierarchyTld(row.tld);
		if (tld === null || found.has(tld)) continue;
		const sections = [`${tld}1`, `${tld}2`].filter((tipo) => granted.has(tipo));
		if (sections.length > 0) found.set(tld, { tld, label: row.label, section_tipos: sections });
	}
	return [...found.values()].sort((a, b) => a.tld.localeCompare(b.tld));
}

/** The sections on which the profile holds the provisioned level, for the section or an element of it. */
async function grantedSections(profileId: number): Promise<Set<string>> {
	const rows = (await sql.unsafe(
		`SELECT DISTINCT entry->>'section_tipo' AS section_tipo
		   FROM matrix_profiles,
		        jsonb_array_elements(CASE WHEN jsonb_typeof(misc->'${SECURITY_ACCESS_COMPONENT}') = 'array'
		                                  THEN misc->'${SECURITY_ACCESS_COMPONENT}' ELSE '[]'::jsonb END) AS entry
		  WHERE section_tipo = $1 AND section_id = $2 AND entry->>'value' = $3`,
		[PROFILES_SECTION, profileId, String(PROVISIONED_LEVEL)],
	)) as { section_tipo: string }[];
	return new Set(rows.map((row) => row.section_tipo));
}

async function registeredHierarchies(lang: string): Promise<RegistryName[]> {
	const rows = (await sql.unsafe(
		`SELECT COALESCE(data->'hierarchy6', string->'hierarchy6')->0->>'value' AS tld,
		        string->'hierarchy5' AS names
		   FROM matrix_hierarchy_main WHERE section_tipo = $1 ORDER BY section_id`,
		[HIERARCHY_MAIN_SECTION],
	)) as { tld: string | null; names: StoredText }[];
	return rows.map((row) => ({ tld: row.tld, label: textOf(row.names, lang) }));
}

async function profileLabel(profileId: number, lang: string): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string->'dd237' AS names FROM matrix_profiles WHERE section_tipo = $1 AND section_id = $2`,
		[PROFILES_SECTION, profileId],
	)) as { names: StoredText }[];
	return textOf(rows[0]?.names ?? null, lang);
}

/** Users other than root whose profile (dd1725) is this one, whatever form its locator is stored in. */
async function otherUsersOf(profileId: number): Promise<number> {
	const params: (string | number)[] = [SUPERUSER_ID];
	const holdsProfile = composeContains(
		`relation->'dd1725'`,
		[
			locatorJsonVariants({ section_id: profileId, section_tipo: PROFILES_SECTION }).map(
				(json) => `[${json}]`,
			),
		],
		(payload) => {
			params.push(payload);
			return `$${params.length}`;
		},
	);
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS users FROM matrix_users
		  WHERE section_tipo = 'dd128' AND section_id <> $1 AND ${holdsProfile}`,
		params,
	)) as { users: number }[];
	return rows[0]?.users ?? 0;
}

async function readRootProfileGrants(): Promise<RootProfileGrants | null> {
	const profileId = await resolveProfileId(SUPERUSER_ID);
	if (profileId === null) return null;
	const lang = currentApplicationLang();
	return {
		profile: {
			section_tipo: PROFILES_SECTION,
			section_id: profileId,
			label: await profileLabel(profileId, lang),
		},
		users: await otherUsersOf(profileId),
		hierarchies: grantsByHierarchy(
			await registeredHierarchies(lang),
			await grantedSections(profileId),
		),
	};
}

/**
 * The list, or null when root has no profile or the read failed (logged): the panel must
 * still offer its import, and must not say "none" for a list nobody read.
 */
export async function rootProfileGrants(): Promise<RootProfileGrants | null> {
	try {
		return await readRootProfileGrants();
	} catch (error) {
		reportDegraded('add_hierarchy', 'root_profile_grants_read_failed', error);
		return null;
	}
}
