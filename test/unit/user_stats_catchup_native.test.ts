/**
 * THE USER-STATS CATCH-UP HAS A PRODUCTION DOOR (RCZ-143, owner ruling 2026-12-18).
 *
 * THE DEFECT CLASS. The user_activity widget reads a user's whole history from the
 * saved dd1521 day rows and aggregates the raw log only after the last saved day
 * (WC-2026-08-12-user-activity-full-history). The incremental fill that saves those
 * rows (updateUserActivityStats) had NO production caller: a fresh install never
 * wrote one, so the widget showed only the last year for ever; a migrated one froze at
 * the migration date and re-aggregated an ever-growing tail on each open. The other
 * gates drive the fill directly, so its missing door was invisible.
 *
 * WHAT THIS PROVES.
 *  1. The POPULATION: usersWithActivityToAggregate picks exactly the users with
 *     activity after their last saved day and before today — built on scratch users
 *     (a caught-up user, a user whose only unsaved activity is today, a user with no
 *     activity are NOT picked; a user behind and a never-aggregated user ARE).
 *  2. THE PASS saves the missing days for the users it is given, authored by the
 *     system (SUPERUSER_ID, RCY-071), and a second pass saves nothing.
 *  3. THE JOB: one maintenance-lane job owned by the system actor; never a second
 *     while one is live; its worker is the pass (stopped between users).
 *  4. THE SCHEDULE: the boot pass and the NIGHTLY pass submit through the timers;
 *     the server arms it under DEDALO_USER_STATS_SCHEDULER_ENABLED and disarms it.
 *  1b. THE LOG'S PRUNE WAITS (RDA-1259): retention removes no activity day whose
 *     statistics are not saved.
 *  5. ONE CLOCK (RDA-1789): a row logged through the ENGINE (logActivity, the column's own
 *     DEFAULT now()) belongs to the fill's "today", whatever zone the database session is in.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logActivity } from '../../src/core/api/handlers/activity_log.ts';
import { activityToday } from '../../src/core/area_maintenance/activity_clock.ts';
import {
	runUserStatsCatchUp,
	updateUserActivityStats,
	usersWithActivityToAggregate,
} from '../../src/core/area_maintenance/user_stats.ts';
import {
	type CatchUpJobs,
	msUntilNextNight,
	NIGHTLY_HOUR,
	startUserStatsScheduler,
	stopUserStatsScheduler,
	submitUserStatsCatchUp,
	USER_STATS_CATCHUP_JOB_KIND,
} from '../../src/core/area_maintenance/user_stats_scheduler.ts';
import { user_activity } from '../../src/core/components/component_info/widgets/dd/user_activity.ts';
import { widgetComputeData } from '../../src/core/components/component_info/widgets/registry.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import type { JobRecord, JobWorker } from '../../src/core/media/jobs.ts';
import { CREATED_BY_USER } from '../../src/core/section/record/create_record.ts';
import { SUPERUSER_ID } from '../../src/core/security/superuser.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { childDriver, driverResult, repoModule } from '../helpers/child_driver.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** Scratch users — a band no fixture uses. */
const BEHIND = 930_521; // saved up to 2019-03-04, activity on 2019-03-05
const CAUGHT_UP = 930_522; // saved up to 2019-03-09 (= yesterday of NOW)
const NEVER = 930_523; // no saved rows, activity on 2019-03-02
const ONLY_TODAY = 930_524; // saved up to 2019-03-04, activity on 2019-03-04 and on NOW's day only
const SILENT = 930_525; // no rows at all
const SCRATCH_USERS = [BEHIND, CAUGHT_UP, NEVER, ONLY_TODAY, SILENT];
/** The pass's clock for the population: noon of 2019-03-10 UTC, read in UTC. */
const NOW = new Date(Date.UTC(2019, 2, 10, 12, 0, 0));
/**
 * ONE instant, two stamping zones (the D5 clock, review 2026-12-18): 2019-03-10 10:30 UTC
 * is 2019-03-11 00:30 in Kiritimati (UTC+14) and 2019-03-09 23:30 in Pago Pago (UTC−11).
 * No host zone is both, so a process-local "today" reds one of the two legs.
 */
const SPLIT_INSTANT = new Date(Date.UTC(2019, 2, 10, 10, 30, 0));

const statsIds: number[] = [];

async function insertActivity(userId: number, day: string, time = '10:00:00'): Promise<void> {
	await sql.unsafe(
		`INSERT INTO matrix_activity (section_tipo, relation, string, date, misc, timestamp)
		 VALUES ('dd542', $1::text::jsonb, $2::text::jsonb, $3::text::jsonb, '{}'::jsonb, $4)`,
		[
			JSON.stringify({
				dd543: [
					{
						id: 1,
						type: 'dd151',
						section_id: String(userId),
						section_tipo: 'dd128',
						from_component_tipo: 'dd543',
					},
				],
				dd545: [
					{
						id: 1,
						type: 'dd151',
						section_id: '1',
						section_tipo: 'dd552',
						from_component_tipo: 'dd545',
					},
				],
			}),
			'{"dd546":[{"id":1,"lang":"lg-nolan","value":"dd128"}]}',
			'{"dd547":[{"id":1,"start":{"hour":10}}]}',
			`${day} ${time}`,
		],
	);
}

async function insertSavedDay(
	userId: number,
	year: number,
	month: number,
	day: number,
): Promise<void> {
	statsIds.push(
		await insertMatrixRecordWithCounter('matrix_stats', 'dd1521', {
			relation: {
				dd1522: [
					{
						type: 'dd151',
						section_id: userId,
						section_tipo: 'dd128',
						from_component_tipo: 'dd1522',
					},
				],
			},
			string: { dd1531: [{ value: 'day', lang: 'lg-nolan', id: 1 }] },
			date: { dd1530: [{ id: 1, start: { year, month, day } }] },
			misc: {
				dd1523: [{ id: 1, lang: 'lg-nolan', value: [{ type: 'where', tipo: 'dd128', value: 1 }] }],
			},
		}),
	);
}

/** Every dd1521 day saved for one scratch user, as YYYY-MM-DD, sorted. */
async function savedDays(userId: number): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT make_date((date->'dd1530'->0->'start'->>'year')::int,
		                  (date->'dd1530'->0->'start'->>'month')::int,
		                  (date->'dd1530'->0->'start'->>'day')::int)::text AS day,
		        relation->'dd1522'->0->>'section_id' AS who
		   FROM matrix_stats
		  WHERE section_tipo = 'dd1521'
		    AND (relation @> $1::text::jsonb OR relation @> $2::text::jsonb)
		  ORDER BY 1`,
		[
			JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: userId }] }),
			JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: String(userId) }] }),
		],
	)) as { day: string }[];
	return rows.map((row) => row.day);
}

async function sweep(): Promise<void> {
	for (const userId of SCRATCH_USERS) {
		await sql.unsafe(
			`DELETE FROM matrix_activity WHERE section_tipo = 'dd542'
			   AND relation->'dd543'->0->>'section_id' = $1 AND relation->'dd543'->0->>'section_tipo' = 'dd128'`,
			[String(userId)],
		);
		await sql.unsafe(
			`DELETE FROM matrix_stats WHERE section_tipo = 'dd1521'
			   AND (relation @> $1::text::jsonb OR relation @> $2::text::jsonb)`,
			[
				JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: userId }] }),
				JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: String(userId) }] }),
			],
		);
		await sql.unsafe(`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`, [
			userId,
		]);
	}
}

beforeAll(async () => {
	await assertTestDatabase('user_stats_catchup_native');
	await sweep();
	for (const userId of scratchUsersSorted()) {
		await sql.unsafe(
			`INSERT INTO matrix_users (section_id, section_tipo, string) VALUES ($1, 'dd128', '{}'::jsonb)`,
			[userId],
		);
	}
	await insertSavedDay(BEHIND, 2019, 3, 4);
	await insertActivity(BEHIND, '2019-03-05');
	await insertSavedDay(CAUGHT_UP, 2019, 3, 9);
	await insertActivity(CAUGHT_UP, '2019-03-09');
	await insertActivity(NEVER, '2019-03-02');
	await insertSavedDay(ONLY_TODAY, 2019, 3, 4);
	await insertActivity(ONLY_TODAY, '2019-03-04');
	await insertActivity(ONLY_TODAY, '2019-03-10');
	await insertActivity(ONLY_TODAY, '2019-03-10', '00:00:00'); // today's first instant: not over
});

afterAll(async () => {
	await sweep();
});

const retention = childDriver('dedalo-user-stats-retention');
afterAll(() => retention.dispose());

/** The matrix_activity prune (dry) with a window set, its clock at 2019-03-20: one child, the key in its environment. */
async function dryPrune(): Promise<{ candidates: number; detail: Record<string, unknown> }> {
	const { stdout, stderr } = await retention.run(
		'retention_hold.ts',
		`import { runRetention } from ${repoModule('src/core/retention/registry.ts')};
import ${repoModule('src/core/retention/prune.ts')};
const report = await runRetention('matrix_activity', { apply: false, now: new Date(Date.UTC(2019, 2, 20)) });
console.log('RESULT ' + JSON.stringify(report));
process.exit(0);`,
		{ DEDALO_ACTIVITY_RETENTION_DAYS: '1' },
	);
	return driverResult(stdout, stderr);
}

/** A pass's population restricted to these scratch users — never the ambient database's. */
function only(...users: number[]): () => Promise<readonly number[]> {
	return async () => users;
}

/** Remove what a pass saved for one scratch user (the rows insertSavedDay did not plant). */
async function unsaveCaughtUpDays(userId: number): Promise<void> {
	await sql.unsafe(
		`DELETE FROM matrix_stats WHERE section_tipo = 'dd1521'
		   AND (relation @> $1::text::jsonb OR relation @> $2::text::jsonb)
		   AND section_id <> ALL(string_to_array($3, ',')::int[])`,
		[
			JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: userId }] }),
			JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: String(userId) }] }),
			statsIds.join(','),
		],
	);
}

function scratchUsersSorted(): number[] {
	return [...SCRATCH_USERS].sort((a, b) => a - b);
}

describe('1. the population: users with activity after their last saved day, before today', () => {
	test('behind and never-aggregated are picked; caught-up, today-only and silent are not', async () => {
		const picked = (await usersWithActivityToAggregate(NOW, 'UTC')).filter((id) =>
			SCRATCH_USERS.includes(id),
		);
		expect(picked).toEqual([BEHIND, NEVER]);
	});

	test('the same users a day later: today-only’s day is over and it is picked too', async () => {
		const nextDay = new Date(Date.UTC(2019, 2, 11, 12, 0, 0));
		const picked = (await usersWithActivityToAggregate(nextDay, 'UTC')).filter((id) =>
			SCRATCH_USERS.includes(id),
		);
		expect(picked).toEqual([BEHIND, NEVER, ONLY_TODAY]);
	});

	test('"today" is the STAMPING zone’s day, never the host’s: a day still in progress there is never picked', async () => {
		expect(await activityToday(SPLIT_INSTANT, 'Pacific/Kiritimati')).toBe('2019-03-11');
		expect(await activityToday(SPLIT_INSTANT, 'Pacific/Pago_Pago')).toBe('2019-03-09');
		const pickedIn = async (zone: string) =>
			(await usersWithActivityToAggregate(SPLIT_INSTANT, zone)).filter((id) =>
				SCRATCH_USERS.includes(id),
			);
		// Kiritimati: 2019-03-10 is over — today-only's day is picked
		expect(await pickedIn('Pacific/Kiritimati')).toEqual([BEHIND, NEVER, ONLY_TODAY]);
		// Pago Pago: it is still 2019-03-09 — caught-up's 03-09 is today, never picked
		expect(await pickedIn('Pacific/Pago_Pago')).toEqual([BEHIND, NEVER]);
	});
});

describe('1b. the activity prune waits for the statistics (RDA-1259)', () => {
	test('it stops at the first unsaved day, and goes on once that day is saved', async () => {
		const before = await dryPrune();
		expect(before.detail.held_from).toBe('2019-03-02');
		// BEHIND, NEVER: saved now. ONLY_TODAY still has 2019-03-10 unsaved.
		await runUserStatsCatchUp({ population: only(BEHIND, NEVER) });
		const after = await dryPrune();
		expect(after.detail.held_from).toBe('2019-03-10');
		// 03-02, 03-04, 03-05 and 03-09 are saved and past the window: now prunable
		expect(after.candidates - before.candidates).toBe(4);
		for (const userId of [BEHIND, NEVER]) await unsaveCaughtUpDays(userId);
	}, 60_000);
});

describe('2. the pass saves the missing days, authored by the system; a second pass saves none', () => {
	test('BEHIND gains 2019-03-05, NEVER gains 2019-03-02; nothing for the rest', async () => {
		const report = await runUserStatsCatchUp({ population: only(BEHIND, NEVER) });
		expect(report.errors).toEqual([]);
		expect(report).toMatchObject({ users: 2, days: 2, stopped: false });
		expect(await savedDays(BEHIND)).toEqual(['2019-03-04', '2019-03-05']);
		expect(await savedDays(NEVER)).toEqual(['2019-03-02']);
		// RCY-071: the system authors the incremental fill, named
		const authors = (await sql.unsafe(
			`SELECT DISTINCT relation->'${CREATED_BY_USER}'->0->>'section_id' AS author FROM matrix_stats
			  WHERE section_tipo = 'dd1521' AND relation @> $1::text::jsonb`,
			[JSON.stringify({ dd1522: [{ section_tipo: 'dd128', section_id: NEVER }] })],
		)) as { author: string | null }[];
		expect(authors.map((row) => row.author)).toEqual([String(SUPERUSER_ID)]);

		const again = await runUserStatsCatchUp({ population: only(BEHIND, NEVER) });
		expect(again).toMatchObject({ users: 2, days: 0, stopped: false });
		expect(again.errors).toEqual([]);
	});

	test('a pass stopped before it began reads no population and says so — with work waiting or none', async () => {
		const stop = new AbortController();
		stop.abort();
		for (const users of [[], [ONLY_TODAY]]) {
			let asked = 0;
			const report = await runUserStatsCatchUp({
				signal: stop.signal,
				population: async () => {
					asked += 1;
					return users;
				},
			});
			expect(report).toEqual({ users: 0, days: 0, errors: [], stopped: true });
			expect(asked).toBe(0);
		}
		expect(await savedDays(ONLY_TODAY)).toEqual(['2019-03-04']);
	});

	test('a pass stopped while one user fills ends BETWEEN users: the next is never filled', async () => {
		const stop = new AbortController();
		const filled: number[] = [];
		const report = await runUserStatsCatchUp({
			signal: stop.signal,
			population: only(SILENT, ONLY_TODAY),
			fill: async (userId) => {
				filled.push(userId);
				stop.abort();
				return { ok: true, value: [], msg: 'planted', errors: [] };
			},
		});
		expect(filled).toEqual([SILENT]);
		expect(report).toEqual({ users: 1, days: 0, errors: [], stopped: true });
	});

	test('an empty population with no stop is a finished pass, not a stopped one', async () => {
		const report = await runUserStatsCatchUp({
			signal: new AbortController().signal,
			population: only(),
		});
		expect(report).toEqual({ users: 0, days: 0, errors: [], stopped: false });
	});

	test('a failing user is reported and the pass goes on to the next', async () => {
		const report = await runUserStatsCatchUp({
			population: only(SILENT, CAUGHT_UP, ONLY_TODAY),
			fill: async (userId) => {
				if (userId === SILENT) throw new Error('planted fill failure');
				if (userId === CAUGHT_UP) {
					return { ok: false, value: false, msg: 'planted refusal', errors: [] };
				}
				return updateUserActivityStats(userId);
			},
		});
		expect(report.errors).toEqual([
			`user ${SILENT}: the fill failed (see the server log)`, // the exception text is the log's
			`user ${CAUGHT_UP}: planted refusal`,
		]);
		expect(report).toMatchObject({ users: 3, days: 1, stopped: false });
		// the user AFTER the failures still gained its day
		expect(await savedDays(ONLY_TODAY)).toEqual(['2019-03-04', '2019-03-10']);
	});
});

/** A job manager double: records submits; the gate sets each job's status. */
function fakeJobs(): {
	jobs: CatchUpJobs;
	submits: { kind: string; meta: unknown; worker: JobWorker }[];
	setStatus: (status: JobRecord['status']) => void;
} {
	const submits: { kind: string; meta: unknown; worker: JobWorker }[] = [];
	let status: JobRecord['status'] = 'queued';
	const jobs = {
		submit: (kind: string, worker: JobWorker, meta: unknown) => {
			submits.push({ kind, meta, worker });
			return { id: `fake_${submits.length}`, kind, status } as JobRecord;
		},
		status: (id: string) => ({ id, status }) as JobRecord,
	} as unknown as CatchUpJobs;
	return { jobs, submits, setStatus: (next) => (status = next) };
}

describe('3. the job: maintenance lane, the system actor, one at a time, the pass as worker', () => {
	test('submitted once; refused while live; submitted again once it ended', async () => {
		const { jobs, submits, setStatus } = fakeJobs();
		setStatus('done');
		submitUserStatsCatchUp(jobs); // clear any pass a sibling leg left recorded
		submits.length = 0;
		const first = submitUserStatsCatchUp(jobs);
		expect(first?.kind).toBe(USER_STATS_CATCHUP_JOB_KIND);
		expect(submits.map((s) => s.meta)).toEqual([{ lane: 'maintenance', userId: SUPERUSER_ID }]);
		setStatus('running');
		expect(submitUserStatsCatchUp(jobs)).toBeNull(); // live: no second pass
		setStatus('done');
		expect(submitUserStatsCatchUp(jobs)).not.toBeNull();
		expect(submits).toHaveLength(2);

		// its worker IS the pass: a stopped signal answers the pass's own report — stopped,
		// before any population is read, so the database's ambient activity cannot matter
		const stop = new AbortController();
		stop.abort();
		const result = await submits[0]?.worker({
			onProgress: () => undefined,
			onData: () => undefined,
			signal: stop.signal,
			jobId: 'fake_1',
		});
		expect(result).toEqual({ users: 0, days: 0, errors: [], stopped: true });
	});
});

describe('4. the schedule: the boot pass and the nightly pass submit; the server arms it', () => {
	test('msUntilNextNight: before, at and after the hour — on the STAMPING zone’s wall clock', () => {
		const HOUR = 60 * 60 * 1000;
		const at = (h: number, m = 0) => new Date(Date.UTC(2019, 0, 15, h, m, 0, 0));
		expect(msUntilNextNight(at(NIGHTLY_HOUR - 1), NIGHTLY_HOUR, 'UTC')).toBe(HOUR);
		expect(msUntilNextNight(at(NIGHTLY_HOUR), NIGHTLY_HOUR, 'UTC')).toBe(24 * HOUR);
		expect(msUntilNextNight(at(NIGHTLY_HOUR + 1), NIGHTLY_HOUR, 'UTC')).toBe(23 * HOUR);
		// the same instant, 14 h ahead: 03:00 UTC is 17:00 in Kiritimati — its 03:00 is 10 h away
		expect(msUntilNextNight(at(NIGHTLY_HOUR), NIGHTLY_HOUR, 'Pacific/Kiritimati')).toBe(10 * HOUR);
	});

	test('boot pass after its delay, the nightly pass at the hour', async () => {
		const { jobs, submits, setStatus } = fakeJobs();
		setStatus('done');
		stopUserStatsScheduler();
		const justBeforeNight = new Date(Date.UTC(2019, 0, 15, NIGHTLY_HOUR - 1, 59, 59, 960));
		const options = { now: () => justBeforeNight, timeZone: 'UTC', jobs };
		startUserStatsScheduler({ ...options, firstPassDelayMs: 0 });
		try {
			await new Promise((resolve) => setTimeout(resolve, 120));
			expect(submits.map((s) => s.kind)).toEqual([
				USER_STATS_CATCHUP_JOB_KIND, // boot
				USER_STATS_CATCHUP_JOB_KIND, // the night
			]);
		} finally {
			stopUserStatsScheduler();
		}
		// DISARMED, proved by outcome: arming again works (an armed handle left behind
		// would make start a no-op) — its boot pass arrives, and nothing else
		startUserStatsScheduler({
			...options,
			firstPassDelayMs: 0,
			now: () => new Date(Date.UTC(2019, 0, 15, 12)),
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 60));
			expect(submits).toHaveLength(3);
		} finally {
			stopUserStatsScheduler();
		}
	});

	test('src/server.ts arms it under the key and disarms it at shutdown', () => {
		const server = stripComments(readFileSync(join(REPO_ROOT, 'src/server.ts'), 'utf8'));
		const schedulers = stripComments(
			readFileSync(join(REPO_ROOT, 'src/core/boot/phases/schedulers.ts'), 'utf8'),
		);
		const armed =
			/readString\('DEDALO_USER_STATS_SCHEDULER_ENABLED'\) !== 'false'\)\s*\{\s*const \{ startUserStatsScheduler \} = await import\(\s*'\.\.\/\.\.\/area_maintenance\/user_stats_scheduler\.ts',?\s*\);\s*startUserStatsScheduler\(\);/;
		const disarmed =
			/const \{ stopUserStatsScheduler \} = await import\(\s*'\.\/core\/area_maintenance\/user_stats_scheduler\.ts',?\s*\);\s*stopUserStatsScheduler\(\);/;
		expect(server).toContain('await startUserStatsSchedulerAtBoot();');
		expect(schedulers).toMatch(armed);
		expect(server).toMatch(disarmed);
	});
});

/** Thrown to roll a leg's transaction back: nothing it wrote may stay. */
class RollBack extends Error {}

describe('5. the clock that stamps a row is the clock that closes its day (RDA-1789)', () => {
	// The two zones are 25 hours apart: at ANY instant their calendar days differ, so a "today"
	// taken from one fixed clock (this host's, DEDALO_TIMEZONE's) reds one of the two.
	// The third is two days ahead of UTC: ahead of every host clock at every hour.
	test.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago', '<AHEAD>-48'])(
		'database session in %s: an action logged now is of today, today is not saved, and the widget shows it',
		async (zone) => {
			const seen = { stamped: 'no row was logged', today: '', answer: '', shown: false };
			const run = withTransaction(async () => {
				await sql.unsafe(`SET LOCAL TimeZone = '${zone}'`, []);
				await logActivity({
					what: 'LOG IN',
					tipo: 'dd229',
					userId: SILENT,
					host: 'localhost',
					data: {},
				});
				const rows = (await sql.unsafe(
					`SELECT to_char("timestamp", 'YYYY-MM-DD') AS stamped FROM matrix_activity
					  WHERE section_tipo = 'dd542' AND relation->'dd543'->0->>'section_id' = $1`,
					[String(SILENT)],
				)) as { stamped: string }[];
				const outcome = await updateUserActivityStats(SILENT);
				if (rows[0] !== undefined) seen.stamped = rows[0].stamped;
				seen.today = await activityToday();
				const [item] = await widgetComputeData(user_activity)([{}], {
					sectionTipo: 'dd128',
					sectionId: SILENT,
					mode: 'edit',
					lang: 'lg-eng',
				});
				seen.shown = item?.value != null;
				seen.answer = outcome.msg;
				throw new RollBack();
			});
			await expect(run).rejects.toBeInstanceOf(RollBack);
			expect(seen.stamped).toBe(seen.today);
			expect(seen.answer, "today's rows are not a finished day").toBe('No activity records found');
			expect(seen.shown, 'the widget reads up to the same today').toBe(true);
		},
	);
});
