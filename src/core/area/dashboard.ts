/**
 * Dashboard engine — the statistics an area serves for the sections inside it
 * (PHP area_common::get_dashboard_data / metric_total / metric_activity_30d,
 * class.area_common.php). Built for every dashboard-behavior area (plain `area`
 * + the no-special-behavior stubs). engineering/AREA_SPEC.md §4.
 *
 * Payload:
 *   { area_tipo, area_label, generated_at, metrics, sections:[{section_tipo,
 *     label, model, color, <metric>, recent_7d}], activity_30d }
 *   activity_30d = { date_from, date_to, days:[{date, by_section, by_user}],
 *     users:[{id,label}], available_ranges }
 */

import { config } from '../../config/config.ts';
import { AREA_CHILD_INCLUDE_MODELS, DASHBOARD_CHILD_EXCLUDE_MODELS } from '../concepts/area.ts';
import { ACTIVITY_SECTION_TIPO } from '../concepts/section.ts';
import { sql } from '../db/postgres.ts';
import { labelByTipo } from '../ontology/labels.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import { countSectionRecords } from '../search/count.ts';
import { globalAdminAllowList } from '../security/filter_records.ts';
import type { Principal } from '../security/permissions.ts';
import { getPermissions } from '../security/permissions.ts';
import { principalCanAccessRecord, scopeRecords } from '../security/record_scope.ts';
import { dashboardColor } from './color.ts';

// Activity component tipos (PHP logger_backend_activity::$_COMPONENT_WHO/WHERE).
const ACTIVITY_WHO_TIPO = 'dd543'; // component_portal — the user
const ACTIVITY_WHERE_TIPO = 'dd546'; // component_input_text — the target section tipo
const DATA_NOLAN = 'lg-nolan';
const USERNAME_TIPO = 'dd132';

interface DashboardSectionItem {
	section_tipo: string;
	label: string;
	model: string;
	color: string;
	total?: number | null;
	recent_7d?: number;
}

interface ActivityDay {
	date: string;
	by_section: Record<string, number>;
	by_user: Record<string, number>;
}

interface ActivityPayload {
	date_from: string;
	date_to: string;
	days: ActivityDay[];
	users: { id: number | string; label: string }[];
	available_ranges: { key: string; label: string; days: number }[];
}

/**
 * The section tipos inside an area (PHP get_dashboard_child_sections): a
 * pre-order walk that ACCEPTS section, DESCENDS area+section, EXCLUDES
 * login/tools/section_list/filter/section_tool, with a cycle guard and
 * order-preserving dedup. Ordering = order_number then id (ontology tree order).
 */
export async function getDashboardChildSections(areaTipo: string): Promise<string[]> {
	// Faithful port of the PHP recursive walker (get_dashboard_child_sections):
	// per node, read its direct children with the SAME query PHP uses
	// (get_ar_children_of_this → ORDER BY order_number ASC, no tie-break — ties
	// fall to DB heap order). Running the identical query against the same DB
	// reproduces PHP's sibling order exactly, including ties (a JS re-sort on
	// order_number/id would diverge on ties). accept section / descend
	// area+section / exclude login|tools|section_list|filter|section_tool /
	// visited-set cycle guard / order-preserving dedup.
	const result: string[] = [];
	const visited = new Set<string>();
	const walk = async (tipo: string): Promise<void> => {
		if (visited.has(tipo)) return; // ontology cycle guard
		visited.add(tipo);
		const children = (await sql.unsafe(
			'SELECT tipo, model FROM dd_ontology WHERE parent = $1 ORDER BY order_number ASC',
			[tipo],
		)) as { tipo: string; model: string }[];
		for (const child of children) {
			const model = child.model;
			if (DASHBOARD_CHILD_EXCLUDE_MODELS.has(model)) continue;
			if (model === 'section') result.push(child.tipo);
			// descend into area + section (AREA_CHILD_INCLUDE_MODELS minus
			// section_tool, which the exclude set already dropped above)
			if (AREA_CHILD_INCLUDE_MODELS.has(model) && model !== 'section_tool') await walk(child.tipo);
		}
	};
	await walk(areaTipo);

	// dedup preserving first-seen order (PHP array_unique)
	return [...new Set(result)];
}

/** nolan-lang username of a user (PHP login::logged_user_username → dd132 values joined). */
async function resolveUsername(userId: number, principal?: Principal): Promise<string> {
	if (userId <= 0) return '';
	if (principal !== undefined && !principal.isGlobalAdmin) {
		const usersSection = config.usersSectionTipo ?? 'dd128';
		if ((await getPermissions(principal, usersSection, USERNAME_TIPO)) < 1) return '';
		if (!(await principalCanAccessRecord(usersSection, userId, principal, 'read'))) return '';
	}
	const rows = (await sql.unsafe(
		`SELECT COALESCE(data->'${USERNAME_TIPO}', string->'${USERNAME_TIPO}') AS items
		 FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1 AND section_id > 0`,
		[userId],
	)) as { items: { lang?: string; value?: unknown }[] | null }[];
	const items = rows[0]?.items ?? [];
	return items
		.filter((item) => item?.lang === DATA_NOLAN)
		.map((item) => (typeof item?.value === 'string' ? item.value : ''))
		.join(' ');
}

/**
 * Date-window helpers — DEDALO_TIMEZONE wall-clock, NOT host/runner local
 * (PHP DateTime->format('Y-m-d') under date_default_timezone_set). The old
 * `new Date().getFullYear()/getMonth()/getDate()` derivation used the
 * PROCESS timezone: `bun test` forces TZ=UTC, so between 00:00 and 02:00
 * CEST the TS window lagged PHP's by one day and the area_dashboard
 * differential went red with zero code change. Deriving via Intl in
 * config.timezone matches PHP on any runner TZ (matrix_activity timestamps
 * are stamped in the same zone — db_timestamp.ts, S1-03).
 */
const zonedDateFormatter = new Intl.DateTimeFormat('en-CA', {
	timeZone: config.timezone,
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
});

/** Today's 'YYYY-MM-DD' in DEDALO_TIMEZONE (en-CA locale formats ISO-style). */
function zonedToday(): string {
	return zonedDateFormatter.format(new Date());
}

/** Pure calendar-day arithmetic on a 'YYYY-MM-DD' string (DST-immune). */
function addDays(ymd: string, delta: number): string {
	const [year, month, day] = ymd.split('-').map(Number);
	return new Date(Date.UTC(year as number, (month as number) - 1, (day as number) + delta))
		.toISOString()
		.slice(0, 10);
}

/**
 * Who the activity metric is computed FOR (RCX-108). `perUser` = the reader may
 * see WHO did the work (the Activity log's own content: usernames + per-user
 * counts); without it the metric carries per-section volume only.
 */
export interface ActivityAudience {
	readonly perUser: boolean;
}

/**
 * The reader's slice of an area's activity (RCX-108): the area grant alone
 * served every child section's write volume and every writer's name. Only the
 * child sections the reader can READ (the countSectionRecords predicate) are
 * counted, and the per-user split goes only to a reader of the Activity
 * section itself (or a global admin) — anyone else gets section volume only.
 */
export async function activityAudienceOf(
	principal: Principal,
	childSections: readonly string[],
): Promise<{ sections: string[]; audience: ActivityAudience }> {
	const readable = await Promise.all(
		childSections.map(async (tipo) => (await getPermissions(principal, tipo, tipo)) >= 1),
	);
	const perUser =
		principal.isGlobalAdmin ||
		(await getPermissions(principal, ACTIVITY_SECTION_TIPO, ACTIVITY_SECTION_TIPO)) >= 1;
	return {
		sections: childSections.filter((_tipo, index) => readable[index] === true),
		audience: { perUser },
	};
}

/** One aggregated activity bucket: `n` audit rows of one day, WHERE section and user. */
export interface ActivityBucketRow {
	day: string;
	where_tipo: string;
	/** Null when the reader gets section volume only (no per-user split). */
	user_id: string | null;
	n: number;
}

/**
 * THE ONE ACTIVITY READ, aggregated IN SQL (RC delta re-audit RCY-220). The
 * old read pulled every matrix_activity row of the window into JS — one object
 * per audit row, for every section and user — and only then kept the reader's
 * sections: a 365-day window after a bulk import materialized the year's audit
 * log per request. Now the statement keeps only the reader's `sections` and
 * answers one row per (day, WHERE section, user) with its count, so what
 * reaches JS is bounded by days × readable sections × users, never by the
 * number of audit rows. The WHERE value is normalized in SQL the way the
 * legacy writer stored it: an array-encoded value (`["rsc167"]`) counts as its
 * first element (read by pattern — no jsonb cast, so a malformed legacy value
 * can never abort the statement); anything else stays as-is (and matches no
 * section unless it IS one).
 * `perUser` false groups without the user (the user id never leaves the
 * statement). Exported for its gate (area_activity_metric.test.ts).
 */
type ScopedActivityBucketRow = ActivityBucketRow & { raw_id: string | null };

function positiveRecordId(rawId: string | null): number | null {
	if (rawId === null) return null;
	const sid = Number(rawId);
	return Number.isInteger(sid) && sid > 0 ? sid : null;
}

function collectActivityCandidates(
	rows: readonly ScopedActivityBucketRow[],
): Map<string, { section_tipo: string; section_id: number }> {
	const candidates = new Map<string, { section_tipo: string; section_id: number }>();
	for (const row of rows) {
		const sid = positiveRecordId(row.raw_id);
		if (sid !== null) {
			candidates.set(`${row.where_tipo}:${sid}`, {
				section_tipo: row.where_tipo,
				section_id: sid,
			});
		}
	}
	return candidates;
}

function mergeAdmittedActivityRows(
	rows: readonly ScopedActivityBucketRow[],
	admittedKeys: ReadonlySet<string>,
): ActivityBucketRow[] {
	const merged = new Map<string, ActivityBucketRow>();
	for (const row of rows) {
		const sid = positiveRecordId(row.raw_id);
		if (sid !== null && !admittedKeys.has(`${row.where_tipo}:${sid}`)) {
			continue;
		}
		const key = [row.day, row.where_tipo, row.user_id ?? ''].join('\0');
		const existing = merged.get(key);
		if (existing !== undefined) existing.n += row.n;
		else
			merged.set(key, {
				day: row.day,
				where_tipo: row.where_tipo,
				user_id: row.user_id,
				n: row.n,
			});
	}
	return [...merged.values()];
}

async function readScopedActivityAggregate(
	sections: readonly string[],
	dateFrom: string,
	dateTo: string,
	perUser: boolean,
	principal: Principal,
): Promise<ActivityBucketRow[]> {
	const rows = (await sql.unsafe(
		`WITH window_rows AS (
		   SELECT date_trunc('day', "timestamp")::date::text AS day,
		          CASE WHEN $5 THEN relation->'${ACTIVITY_WHO_TIPO}'->0->>'section_id' END AS user_id,
		          string->'${ACTIVITY_WHERE_TIPO}'->0->>'value' AS raw_where,
		          NULLIF(string->'${ACTIVITY_WHERE_TIPO}'->0->>'section_id', '') AS raw_id
		   FROM "matrix_activity"
		   WHERE section_tipo = $1
		     AND "timestamp" >= date($2)
		     AND "timestamp" <  date($3)
		 ), normalized AS (
		   SELECT day, user_id, raw_id,
		          CASE
		            WHEN raw_where ~ '^\\["[^"]*"'
		            THEN substring(raw_where FROM '^\\["([^"]*)"')
		            ELSE raw_where
		          END AS where_tipo
		   FROM window_rows
		 )
		 SELECT day, where_tipo, user_id, raw_id, count(*)::int AS n
		 FROM normalized
		 WHERE where_tipo = ANY($4::text[])
		 GROUP BY day, where_tipo, user_id, raw_id
		 ORDER BY day, where_tipo, user_id NULLS FIRST`,
		[ACTIVITY_SECTION_TIPO, dateFrom, dateTo, [...sections], perUser],
	)) as ScopedActivityBucketRow[];
	const candidates = collectActivityCandidates(rows);
	const admittedKeys = new Set<string>();
	if (candidates.size > 0) {
		const kept = await scopeRecords(principal, [...candidates.values()]);
		for (const item of kept) {
			admittedKeys.add(`${item.section_tipo}:${Number(item.section_id)}`);
		}
	}
	return mergeAdmittedActivityRows(rows, admittedKeys);
}

export async function readActivityAggregate(
	sections: readonly string[],
	dateFrom: string,
	dateTo: string,
	perUser: boolean,
	principal?: Principal,
): Promise<ActivityBucketRow[]> {
	if (sections.length === 0) return [];
	// SEC7-083: when a scoped principal (non-admin or restricted dd478) asks,
	// keep only activity rows whose target record (when recorded) is in scope.
	if (principal !== undefined) {
		const adminList = await globalAdminAllowList(principal);
		if (adminList === null || !adminList.unrestricted) {
			return readScopedActivityAggregate(sections, dateFrom, dateTo, perUser, principal);
		}
	}
	return (await sql.unsafe(
		`WITH window_rows AS (
		   SELECT date_trunc('day', "timestamp")::date::text AS day,
		          CASE WHEN $5 THEN relation->'${ACTIVITY_WHO_TIPO}'->0->>'section_id' END AS user_id,
		          string->'${ACTIVITY_WHERE_TIPO}'->0->>'value' AS raw_where
		   FROM "matrix_activity"
		   WHERE section_tipo = $1
		     AND "timestamp" >= date($2)
		     AND "timestamp" <  date($3)
		 ), normalized AS (
		   SELECT day, user_id,
		          CASE
		            WHEN raw_where ~ '^\\["[^"]*"'
		            THEN substring(raw_where FROM '^\\["([^"]*)"')
		            ELSE raw_where
		          END AS where_tipo
		   FROM window_rows
		 )
		 SELECT day, where_tipo, user_id, count(*)::int AS n
		 FROM normalized
		 WHERE where_tipo = ANY($4::text[])
		 GROUP BY day, where_tipo, user_id
		 ORDER BY day, where_tipo, user_id NULLS FIRST`,
		[ACTIVITY_SECTION_TIPO, dateFrom, dateTo, [...sections], perUser],
	)) as ActivityBucketRow[];
}

/** The day buckets and the users (first-seen order) of the aggregated rows. */
function bucketActivity(rows: readonly ActivityBucketRow[]): {
	dayBuckets: Map<string, { by_section: Record<string, number>; by_user: Record<string, number> }>;
	userIds: string[];
} {
	const dayBuckets = new Map<
		string,
		{ by_section: Record<string, number>; by_user: Record<string, number> }
	>();
	const seenUsers = new Set<string>();
	for (const row of rows) {
		let bucket = dayBuckets.get(row.day);
		if (bucket === undefined) {
			bucket = { by_section: {}, by_user: {} };
			dayBuckets.set(row.day, bucket);
		}
		bucket.by_section[row.where_tipo] = (bucket.by_section[row.where_tipo] ?? 0) + row.n;
		const userId = row.user_id;
		if (userId === null || userId === '') continue;
		bucket.by_user[userId] = (bucket.by_user[userId] ?? 0) + row.n;
		seenUsers.add(userId);
	}
	return { dayBuckets, userIds: [...seenUsers] };
}

/**
 * Area-level activity aggregated by day/section/user over a rolling window
 * (PHP metric_activity_30d). Only rows whose WHERE value is one of this area's
 * child sections are counted, aggregated in SQL (readActivityAggregate); empty
 * days are filled for a continuous chart. Returns null when the area has no
 * sections.
 */
export async function metricActivity(
	childSections: string[],
	rangeDays: number,
	audience: ActivityAudience = { perUser: true },
	principal?: Principal,
): Promise<ActivityPayload | null> {
	if (childSections.length === 0) return null;

	const dateToStr = zonedToday();
	const dateFromStr = addDays(dateToStr, -rangeDays);

	const rows = await readActivityAggregate(
		childSections,
		dateFromStr,
		dateToStr,
		audience.perUser,
		principal,
	);
	const { dayBuckets, userIds } = bucketActivity(rows);

	const users = await Promise.all(
		userIds.map(async (uid) => {
			const label = await resolveUsername(Number(uid), principal);
			// PHP array-key coercion turns a numeric-string user id into an int
			// (so the JSON carries a number, e.g. -1 not "-1").
			const id: number | string = /^-?\d+$/.test(uid) ? Number(uid) : uid;
			return { id, label: label !== '' ? label : `User #${uid}` };
		}),
	);

	// Fill every calendar day in [date_from, date_to) for continuous rendering
	// (pure YYYY-MM-DD arithmetic — ISO strings compare lexicographically).
	const days: ActivityDay[] = [];
	for (let dateStr = dateFromStr; dateStr < dateToStr; dateStr = addDays(dateStr, 1)) {
		const bucket = dayBuckets.get(dateStr);
		days.push({
			date: dateStr,
			by_section: bucket ? bucket.by_section : {},
			by_user: bucket ? bucket.by_user : {},
		});
	}

	return {
		date_from: dateFromStr,
		date_to: dateToStr,
		days,
		users,
		available_ranges: [
			{ key: '1m', label: '1 month', days: 30 },
			{ key: '3m', label: '3 months', days: 90 },
			{ key: '6m', label: '6 months', days: 180 },
			{ key: '1y', label: '1 year', days: 365 },
		],
	};
}

/**
 * Allowed activity windows (days) — mirrors the `available_ranges` the dashboard
 * serves (client dashboard.js `ranges`). Bounds the matrix_activity scan so an
 * on-demand fetch can only ask for a range the UI actually offers, never an
 * unbounded window against the 1.8M-row audit log.
 */
export const ACTIVITY_RANGE_DAYS: ReadonlySet<number> = new Set([30, 90, 180, 365]);

/**
 * On-demand activity dataset for one area over `rangeDays` (dd_core_api
 * get_activity_metric — the dashboard timeline range switch to 3m/6m/1y). Same
 * aggregation as the activity_30d served inline with the dashboard, over a wider
 * window. Returns null when the area has no sections (metricActivity contract).
 */
export async function getAreaActivityMetric(
	principal: Principal,
	areaTipo: string,
	rangeDays: number,
): Promise<ActivityPayload | null> {
	return readerActivityMetric(principal, await getDashboardChildSections(areaTipo), rangeDays);
}

/**
 * The activity metric as THIS reader may see it (activityAudienceOf). An area
 * with no child sections answers null (metricActivity contract); an area whose
 * sections the reader cannot read answers null too — nothing of it is theirs.
 */
async function readerActivityMetric(
	principal: Principal,
	childSections: string[],
	rangeDays: number,
): Promise<ActivityPayload | null> {
	if (childSections.length === 0) return null;
	const { sections, audience } = await activityAudienceOf(principal, childSections);
	return metricActivity(sections, rangeDays, audience, principal);
}

/** The full dashboard payload for an area (PHP get_dashboard_data). */
export async function getDashboardData(
	principal: Principal,
	areaTipo: string,
	metricNames: string[],
): Promise<Record<string, unknown>> {
	const childSections = await getDashboardChildSections(areaTipo);

	// Per-section items — metrics are independent, so resolve them concurrently
	// (PHP loops sequentially; the walk order is preserved by Promise.all).
	const sections: DashboardSectionItem[] = await Promise.all(
		childSections.map(async (sectionTipo): Promise<DashboardSectionItem> => {
			const model = (await getModelByTipo(sectionTipo)) ?? 'section';
			const item: DashboardSectionItem = {
				section_tipo: sectionTipo,
				label: (await labelByTipo(sectionTipo)) ?? sectionTipo,
				model,
				color: dashboardColor(sectionTipo),
			};
			// metric_<name> dispatch — 'total' is the only built-in metric.
			for (const name of metricNames) {
				if (name === 'total') item.total = await countSectionRecords(principal, sectionTipo);
			}
			return item;
		}),
	);

	const activity30d = await readerActivityMetric(principal, childSections, 30);

	// recent_7d badge — accumulate the last 7 days of activity by section.
	if (activity30d !== null && activity30d.days.length > 0) {
		const recentBySection: Record<string, number> = {};
		for (const day of activity30d.days.slice(-7)) {
			for (const [tipo, count] of Object.entries(day.by_section)) {
				recentBySection[tipo] = (recentBySection[tipo] ?? 0) + Number(count);
			}
		}
		for (const item of sections) {
			item.recent_7d = recentBySection[item.section_tipo] ?? 0;
		}
	}

	return {
		area_tipo: areaTipo,
		area_label: (await labelByTipo(areaTipo)) ?? areaTipo,
		generated_at: Math.floor(Date.now() / 1000),
		metrics: metricNames,
		sections,
		activity_30d: activity30d,
	};
}
