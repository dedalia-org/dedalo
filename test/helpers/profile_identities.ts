/**
 * Suite identities with EXACT grants — users, profiles and projects inserted
 * straight into the marked suite DB at explicit ids the caller owns, swept
 * after. A gate that judges "who may read what" builds its principals here
 * instead of borrowing whatever users the ambient database holds.
 *
 * Grants are the profile's dd774 entries: [section_tipo, tipo, level].
 * Every write goes through assertTestDatabase first — install AND sweep (an
 * afterAll runs even when beforeAll refused); a sweep before any install in this
 * process deletes nothing.
 */

import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const USERS = 'dd128';
const PROFILES = 'dd234';
const PROJECTS = 'dd153';
const YES_NO = 'dd64';
const NO = 2;

/** [section_tipo, tipo, level 0-3] — one dd774 entry. */
export type Grant = [string, string, number];

export interface IdentitySpec {
	readonly userId: number;
	readonly project: number;
	readonly grants: readonly Grant[];
	/** Restricted tools the profile authorizes (dd1067 → dd1324, tool_grant_fixture). */
	readonly tools?: readonly string[];
}

export interface IdentityFixture<Name extends string> {
	/** Insert projects, profiles, users (sweeping any leftover first); resolve the principals. */
	install(): Promise<Record<Name, Principal>>;
	/** Delete every row the fixture owns. */
	sweep(): Promise<void>;
}

/** The profile id paired with a user id (user id + 10). */
export const profileOf = (userId: number) => userId + 10;

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

async function insertRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	const names = ['"section_tipo"', '"section_id"'];
	const marks = ['$1', '$2'];
	const params: (string | number)[] = [sectionTipo, sectionId];
	for (const [column, value] of Object.entries(columns)) {
		names.push(`"${column}"`);
		marks.push(`$${params.length + 1}::text::jsonb`);
		params.push(encodeForJsonb(value));
	}
	await sql.unsafe(
		`INSERT INTO "${table}" (${names.join(', ')}) VALUES (${marks.join(', ')})`,
		params,
	);
}

export function clearSecurityCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	clearUserFilterRecordsCache();
}

async function installIdentity(label: string, name: string, identity: IdentitySpec): Promise<void> {
	const { toolGrantLocator } = await import('./tool_grant_fixture.ts');
	const toolGrants = await Promise.all(
		(identity.tools ?? []).map((tool, index) => toolGrantLocator(tool, index + 1)),
	);
	await insertRow('matrix_profiles', PROFILES, profileOf(identity.userId), {
		relation: { dd1067: toolGrants },
		string: { dd237: [{ id: 1, lang: 'lg-eng', value: `${label} ${name}` }] },
		misc: {
			dd774: identity.grants.map(([sectionTipo, tipo, value], index) => ({
				id: index + 1,
				tipo,
				section_tipo: sectionTipo,
				value,
			})),
		},
	});
	await insertRow('matrix_users', USERS, identity.userId, {
		string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `${label}_${name}` }] },
		relation: {
			dd131: [locator('dd131', YES_NO, 1)],
			dd244: [locator('dd244', YES_NO, NO)],
			dd515: [locator('dd515', YES_NO, NO)],
			dd1725: [locator('dd1725', PROFILES, profileOf(identity.userId))],
			dd170: [locator('dd170', PROJECTS, identity.project)],
		},
	});
}

/** A fixture of named identities; `label` names the rows. */
export function profileIdentities<Name extends string>(
	label: string,
	identities: Record<Name, IdentitySpec>,
): IdentityFixture<Name> {
	const specs = Object.entries(identities) as [Name, IdentitySpec][];
	const projects = [...new Set(specs.map(([, spec]) => spec.project))];
	const owned: [string, string, number][] = [
		...projects.map((project): [string, string, number] => ['matrix_projects', PROJECTS, project]),
		...specs.flatMap(([, { userId }]): [string, string, number][] => [
			['matrix_users', USERS, userId],
			['matrix_profiles', PROFILES, profileOf(userId)],
		]),
	];
	// set once install() passed its marker check — an afterAll after a refused
	// beforeAll deletes nothing (the ids are not a reserved band)
	let installed = false;
	const sweep = async () => {
		await assertTestDatabase('profileIdentities.sweep');
		if (!installed) return;
		await purge();
		installed = false;
	};
	const install = async () => {
		await assertTestDatabase('profileIdentities.install');
		installed = true;
		await purge();
		for (const project of projects) {
			await insertRow('matrix_projects', PROJECTS, project, {
				string: { dd156: [{ id: 1, lang: 'lg-eng', value: `${label} project ${project}` }] },
			});
		}
		for (const [name, spec] of specs) await installIdentity(label, name, spec);
		clearSecurityCaches();
		const principals = {} as Record<Name, Principal>;
		for (const [name, spec] of specs) principals[name] = await resolvePrincipal(spec.userId);
		return principals;
	};
	// the raw deletes, defined AFTER the two marker checks above and only ever reached
	// behind one of them (the marker-law census reads a unit's guard-then-write ORDER)
	const purge = async () => {
		for (const [table, sectionTipo, sectionId] of owned) {
			await deleteMatrixRecord(table, sectionTipo, sectionId);
		}
		clearSecurityCaches();
	};
	return { install, sweep };
}

/** Run `work` inside a request context whose principal is `principal`. */
export function asPrincipal<T>(principal: Principal, work: () => Promise<T>): Promise<T> {
	return runWithRequestContext(
		{ requestId: `identity-${principal.userId}`, clientIp: '127.0.0.1', principal } as never,
		work,
	);
}
