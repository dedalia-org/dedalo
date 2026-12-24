/**
 * reconcile_status widget — the ONE maintenance door onto the reconcile
 * registry (core/reconcile/registry.ts, audit 2026-08-26 S-10).
 *
 * Lists every registered cross-store reconcile (name, the two stores, schedule,
 * last run + drift from this process's gauge) and runs one — DRY BY DEFAULT.
 * `apply:true` repairs; the widget never decides that, the operator does, with
 * the dry report in view. The per-subsystem doors that predate the registry
 * (counters_status.reconcile_media_counters, media_control's index status, the
 * CLI shells) keep working; they wrap the same definitions.
 */

import { DedaloError } from '../../errors/dedalo_error.ts';
import { listProjectedTlds } from '../../ontology/ontology_state.ts';
import { getModelByTipo } from '../../ontology/resolver.ts';
import { loadRegistry } from '../../publication_host/registry.ts';
import { registerAllReconciles } from '../../reconcile/catalog.ts';
import {
	applyPolicyOf,
	applyPolicyReason,
	getReconcile,
	lastReconcileRun,
	type ReconcileApplyPolicy,
	type ReconcileDefinition,
	type ReconcileScope,
	runReconcile,
} from '../../reconcile/registry.ts';
import { type Principal, SUPERUSER_ID } from '../../security/permissions.ts';
import { runMessage } from '../run_message.ts';
import type { WidgetModule, WidgetResponse } from './support.ts';

/** One listing row — the wire shape the client renders. */
export interface ReconcileStatusRow {
	name: string;
	stores: [string, string];
	description: string;
	scope_label: string | null;
	schedule: ReconcileDefinition['schedule'];
	auto_apply: string | null;
	/** Who may APPLY through this door (registry.ts applyPolicyOf). */
	apply: ReconcileApplyPolicy;
	/** Why `apply` is not `'admin'` (the definition's declared reason), else null. */
	apply_reason: string | null;
	/** THIS viewer may apply it here — the client offers APPLY only when true. */
	can_apply: boolean;
	last_run: ReturnType<typeof lastReconcileRun>;
}

/** May `principal` apply a definition of this policy through the widget? */
function principalMayApply(policy: ReconcileApplyPolicy, principal: Principal): boolean {
	if (policy === 'refused') return false;
	return policy === 'admin' || principal.userId === SUPERUSER_ID;
}

function rowOf(definition: ReconcileDefinition, principal: Principal): ReconcileStatusRow {
	const apply = applyPolicyOf(definition);
	return {
		name: definition.name,
		stores: [definition.stores[0], definition.stores[1]],
		description: definition.description,
		scope_label: definition.scopeLabel,
		schedule: definition.schedule,
		auto_apply: definition.autoApply?.reason ?? null,
		apply,
		apply_reason: applyPolicyReason(definition),
		can_apply: principalMayApply(apply, principal),
		last_run: lastReconcileRun(definition.name),
	};
}

async function reconcileRows(principal: Principal): Promise<ReconcileStatusRow[]> {
	return (await registerAllReconciles()).map((definition) => rowOf(definition, principal));
}

async function reconcileStatusGetValue(
	_options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	return { data: { reconciles: await reconcileRows(principal) } };
}

/**
 * A definition declaring `applyRootOnly` (e.g. media_copy: it puts and deletes files on a
 * public machine, E10) refuses an APPLY from any principal but root, before it runs. A dry
 * run stays admin-level. The listing says so first (`can_apply: false`), so the client never
 * offers that APPLY: this `perm.denied` answers a request no rendered button sends. (An
 * `applyRefused` definition is refused by the registry itself, `request.invalid`.)
 */
function requireApplyPrincipal(
	definition: ReconcileDefinition,
	apply: boolean,
	principal: Principal,
): void {
	if (!apply || applyPolicyOf(definition) !== 'root') return;
	if (principal.userId === SUPERUSER_ID) return;
	throw new DedaloError('perm.denied', {
		message: `only the root user can apply the '${definition.name}' reconcile`,
	});
}

/** Does this scope value name something? By what the definition says a scope entry is. */
const SCOPE_KNOWS: Readonly<Record<string, (value: string) => Promise<boolean>>> = {
	'section tipo': isSection,
	'host section tipo': isSection,
	'portal component tipo': async (value) => (await getModelByTipo(value)) !== null,
	// the `ontology` reconcile's own list: a tld that lost every node but its root is drift, not a typo
	tld: async (value) => (await listProjectedTlds()).includes(value.trim().toLowerCase()),
	'publication host name': async (value) =>
		loadRegistry().hosts.some((host) => host.name === value),
};

async function isSection(value: string): Promise<boolean> {
	return (await getModelByTipo(value)) === 'section';
}

/**
 * The scope values that name nothing: the definitions filter by them, so a mistyped one
 * reads no record and answers drift 0 (RDA-1167). Named in the message, not refused: a
 * section that has left the ontology is still a legitimate scope for its leftovers.
 */
async function unknownScopeValues(
	definition: ReconcileDefinition,
	scope: ReconcileScope | undefined,
): Promise<string[]> {
	const knows = SCOPE_KNOWS[definition.scopeLabel ?? ''];
	if (scope === undefined || knows === undefined) return [];
	const known = await Promise.all(scope.map(knows));
	return scope.filter((_value, index) => known[index] === false);
}

/** `options.scope` as sent: absent, or a list of strings; anything else is refused. */
function scopeOption(raw: unknown): ReconcileScope | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (Array.isArray(raw) && raw.every((value) => typeof value === 'string')) return raw;
	throw new DedaloError('request.invalid', {
		publicMessage: 'scope must be an array of strings',
		coordinates: { widget_action: 'reconcile_status.run_reconcile' },
	});
}

/**
 * reconcile_status.run_reconcile — run ONE registered reconcile.
 * options: { name, apply?: boolean (default false), scope?: string[] }.
 */
async function reconcileStatusRunReconcile(
	options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	await registerAllReconciles();
	const name = typeof options.name === 'string' ? options.name : '';
	const apply = options.apply === true;
	// Judged by NAME, before the run: a `resource.not_found` thrown INSIDE a run (a mistyped
	// publication host in the scope) is that run's own refusal and reaches the client as such.
	const definition = getReconcile(name);
	if (definition === null) return { data: false, msg: `Error. Unknown reconcile '${name}'` };
	requireApplyPrincipal(definition, apply, principal);
	const scope = scopeOption(options.scope);
	// The operator who pressed it is the run's actor (RCY-070): a writing apply is
	// authored by them and judged under their grants, never the superuser's.
	const { report, record } = await runReconcile(name, {
		apply,
		actorUserId: principal.userId,
		...(scope === undefined ? {} : { scope }),
	});
	return {
		data: true,
		msg: runMessage(name, apply, report, {
			policy: applyPolicyOf(definition),
			policyReason: applyPolicyReason(definition),
			unknownScope: await unknownScopeValues(definition, scope),
		}),
		extend: { report, record, reconciles: await reconcileRows(principal) },
	};
}

export const widget: WidgetModule = {
	spec: {
		id: 'reconcile_status',
		category: 'integrity',
		label: { kind: 'literal', text: 'Reconcile' },
	},
	apiActions: {
		run_reconcile: reconcileStatusRunReconcile,
	},
	// A reconcile walks every mirror of its stores: maintenance (PERF-11).
	unboundedActions: ['run_reconcile'],
	getValue: reconcileStatusGetValue,
};
