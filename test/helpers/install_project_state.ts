/** A measured existing-project database (existing_target.ts) this engine can take over; override one fact per case. */
import type { ProjectDatabaseState } from '../../src/core/install/existing_target.ts';

type Overrides = Partial<Omit<ProjectDatabaseState, 'target' | 'catalog'>> & {
	target?: Partial<ProjectDatabaseState['target']>;
	catalog?: Partial<NonNullable<ProjectDatabaseState['catalog']>> | null;
};

export function usableProject(over: Overrides = {}): ProjectDatabaseState {
	const { target, catalog, ...rest } = over;
	return {
		target: {
			reachable: true,
			exists: true,
			emptyForInstall: false,
			userObjectCount: 400,
			userObjects: ['public.matrix'],
			extensions: ['btree_gin', 'pg_trgm', 'unaccent'],
			seedRestoreRunning: null,
			seedRestoreInstallId: null,
			installSessions: [],
			installStamp: null,
			canStamp: true,
			encoding: 'UTF8',
			foldsAccentedCase: true,
			...target,
		},
		catalog:
			catalog === null
				? null
				: {
						role: 'museum',
						missingTables: [],
						foreignCount: 0,
						foreignNames: [],
						readOnly: false,
						opensPublic: true,
						unreadableCount: 0,
						unreadableSchemas: [],
						misplacedExtensions: [],
						missingExtensions: [],
						sizeBytes: 3 * 1024 ** 3,
						...catalog,
					},
		sessions: [],
		version: { state: 'ok', installed: '7.0.0', code: '7.0.0' },
		versionAdvice: null,
		hasOntology: true,
		root: 'set',
		...rest,
	};
}
