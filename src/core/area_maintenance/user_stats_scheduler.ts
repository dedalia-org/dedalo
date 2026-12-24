/**
 * USER-STATS CATCH-UP SCHEDULER (RCZ-143, owner ruling 2026-12-18) — the production
 * door of the incremental user-activity fill.
 *
 * WHY IT EXISTS. The user_activity widget reads a user's history from the saved dd1521
 * day rows and aggregates the raw activity log only for the tail after the last saved
 * day (WC-2026-08-12-user-activity-full-history). Nothing in production wrote those
 * rows: on a fresh install every user stayed in the widget's "no saved history" branch
 * for ever (the last year only), and on a migrated one the raw tail grew from the
 * migration date onward, each widget open re-aggregating it.
 *
 * WHAT IT DOES. Every night at NIGHTLY_HOUR on DEDALO_TIMEZONE's wall clock (the quiet
 * hour of the people who use it; which day is over is decided by the clock that stamps
 * matrix_activity, activity_clock.ts activityToday, whatever the hour) and
 * once shortly after boot (a night missed while the server was down is caught up at
 * the next start), it submits ONE background job on the MAINTENANCE lane: for every
 * user with activity since their last saved day, updateUserActivityStats saves the
 * missing days up to yesterday (user_stats.ts runUserStatsCatchUp).
 *
 * THE ACTOR IS NAMED (RCY-071): the job is owned by the superuser — the system — and
 * every row it saves is authored by SUPERUSER_ID (saveDayUnlessPresent). Owned by the
 * superuser it is not subject to the per-user maintenance cap; it does not take the
 * operator slot (RCZ-142) — it is not an operator door, it waits its turn.
 *
 * ONE AT A TIME: a pass is not submitted while the previous one is still live.
 * The job's stop control (stop_process) and a shutdown stop the pass between users;
 * every day already saved stands, and the next pass resumes from it.
 *
 * DEDALO_USER_STATS_SCHEDULER_ENABLED=false turns it off — REQUIRED on an instance that
 * shares a database it does not own (a maintenance or smoke copy of the live one),
 * which would otherwise write the live install's stats rows.
 *
 * Fire-and-forget and NON-FATAL, like every boot chore.
 */

import { config } from '../../config/config.ts';
import { type JobRecord, mediaJobs } from '../media/jobs.ts';
import { SUPERUSER_ID } from '../security/superuser.ts';
import { runUserStatsCatchUp } from './user_stats.ts';

/** The job kind (the pfile's name prefix and the process list's label). */
export const USER_STATS_CATCHUP_JOB_KIND = 'user_stats_catchup';

/** The DEDALO_TIMEZONE hour the nightly pass runs at: a quiet one. The fill decides which day is over. */
export const NIGHTLY_HOUR = 3;
const DAILY_MS = 24 * 60 * 60 * 1000;
/** Let the server finish booting before the first pass touches the database. */
const FIRST_PASS_DELAY_MS = 120_000;

/** The subset of the job manager this module uses — a gate passes a private one. */
export type CatchUpJobs = Pick<typeof mediaJobs, 'submit' | 'status'>;

/**
 * Milliseconds from `now` to the next `hour`:00 on `timeZone`'s wall clock (tomorrow's
 * when today's has passed). Wall-clock arithmetic: across a DST change the pass runs up
 * to an hour early or late that one night, which only shifts when yesterday is saved.
 */
export function msUntilNextNight(
	now: Date,
	hour: number = NIGHTLY_HOUR,
	timeZone: string = config.timezone,
): number {
	const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
	const wall = new Intl.DateTimeFormat('en-GB', {
		timeZone,
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hourCycle: 'h23',
	});
	for (const part of wall.formatToParts(now)) parts[part.type] = part.value;
	const wallMs =
		((Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second)) * 1000 +
		now.getMilliseconds();
	const ahead = hour * 3600 * 1000 - wallMs;
	return ahead > 0 ? ahead : ahead + DAILY_MS;
}

// Process-lifetime handle (module_state_tripwire allowlisted): the id of the pass this
// process last submitted — what keeps a second pass from being queued behind a live one.
let lastPassId: string | null = null;

/** Whether a job record is still live (queued or running). */
function isLive(record: JobRecord | null): boolean {
	return record !== null && (record.status === 'queued' || record.status === 'running');
}

/**
 * Submit ONE catch-up pass as a maintenance-lane job owned by the system actor, or
 * nothing (null) while the previous pass is still live.
 */
export function submitUserStatsCatchUp(jobs: CatchUpJobs = mediaJobs): JobRecord | null {
	if (lastPassId !== null && isLive(jobs.status(lastPassId))) return null;
	const record = jobs.submit(
		USER_STATS_CATCHUP_JOB_KIND,
		async ({ signal }) => {
			const report = await runUserStatsCatchUp({ signal });
			const line = `[user_stats] catch-up: ${report.days} day(s) saved for ${report.users} user(s)`;
			if (report.errors.length > 0) {
				console.warn(`${line}; ${report.errors.length} failed: ${report.errors.join(' | ')}`);
			} else if (report.users > 0) {
				console.log(line);
			}
			return report;
		},
		// The maintenance lane: stored-data work, never a media slot (PERF-11). The
		// system actor owns it (RCY-071); its stop and frames are owner-scoped (RCX-140).
		{ lane: 'maintenance', userId: SUPERUSER_ID },
	);
	lastPassId = record.id;
	return record;
}

// Process-lifetime timer handles (module_state_tripwire allowlisted): armed by
// startUserStatsScheduler, released by stopUserStatsScheduler (SIGTERM).
let firstTimer: ReturnType<typeof setTimeout> | null = null;
let nightTimer: ReturnType<typeof setTimeout> | null = null;
let nightly: ReturnType<typeof setInterval> | null = null;

/** Submit a pass, never throwing into a timer (a refused submit is logged, the schedule goes on). */
function pass(jobs: CatchUpJobs): void {
	try {
		submitUserStatsCatchUp(jobs);
	} catch (error) {
		console.warn('[user_stats] catch-up pass could not be submitted', error);
	}
}

/** Test seam: the server passes nothing. */
export interface UserStatsSchedulerOptions {
	/** Delay before the boot pass (default FIRST_PASS_DELAY_MS). */
	firstPassDelayMs?: number;
	/** The clock the nightly hour is computed from (default the wall clock). */
	now?: () => Date;
	/** The zone of the nightly hour (default DEDALO_TIMEZONE). */
	timeZone?: string;
	jobs?: CatchUpJobs;
}

/** Arm the boot pass and the nightly pass. Idempotent. */
export function startUserStatsScheduler(options: UserStatsSchedulerOptions = {}): void {
	if (firstTimer !== null || nightTimer !== null) return;
	const jobs = options.jobs ?? mediaJobs;
	firstTimer = unrefTimer(
		setTimeout(() => pass(jobs), options.firstPassDelayMs ?? FIRST_PASS_DELAY_MS),
	);
	nightTimer = unrefTimer(setTimeout(() => armNightly(jobs), firstNightDelay(options)));
}

/** Milliseconds to the first night, on the options' clock and zone (default: now, DEDALO_TIMEZONE). */
function firstNightDelay(options: UserStatsSchedulerOptions): number {
	const now = options.now?.() ?? new Date();
	return msUntilNextNight(now, NIGHTLY_HOUR, options.timeZone ?? config.timezone);
}

/** The first night: run the pass, then every DAILY_MS after it. */
function armNightly(jobs: CatchUpJobs): void {
	pass(jobs);
	nightly = unrefTimer(setInterval(() => pass(jobs), DAILY_MS));
}

/** A timer that never keeps the process alive by itself. */
function unrefTimer<Timer extends { unref?: () => unknown }>(timer: Timer): Timer {
	timer.unref?.();
	return timer;
}

/** Disarm every timer (SIGTERM). A pass already running is the job manager's: its shutdown interrupt stops it. */
export function stopUserStatsScheduler(): void {
	if (firstTimer !== null) clearTimeout(firstTimer);
	if (nightTimer !== null) clearTimeout(nightTimer);
	if (nightly !== null) clearInterval(nightly);
	firstTimer = null;
	nightTimer = null;
	nightly = null;
}
