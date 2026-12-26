/**
 * CHANGE PLAN — the propose→confirm→apply write protocol (plan decision D2).
 *
 * The agent loop NEVER writes. In write mode the model proposes a ChangePlan:
 * an ordered list of ops, each op exactly one registry WRITE tool call
 * (`{op_id, tool, args, summary}`), with `{ref: <op_id>}` chaining later ops
 * onto records created earlier in the same plan. The plan is:
 *
 *   1. VALIDATED here (dry-run: tool exists+write, section allowlist, args the
 *      tool's own input schema accepts, field labels resolved AND STAMPED to
 *      tipos, refs point at earlier create-ops,
 *      and every op authorized by THE WRITE DOOR its tool asks at apply —
 *      security/write_door.ts, closure Step 3 req 7: grammar, section floor,
 *      the dd128-aware pair, the write scope with the non-positive-id refusal
 *      ahead of the admin bypass — and every value it writes judged by the
 *      write tool's own rules: a link's allowed and reachable target, a date
 *      that is one, a raw item of the shape its field stores) — the human confirms the RESOLVED plan, and
 *      never one its own apply would refuse;
 *   2. HASHED over canonical JSON (sorted keys) — apply recomputes the hash,
 *      so what executes is byte-what was confirmed (plan_hash_mismatch else);
 *   3. APPLIED statelessly: the client resends the full plan; every gate
 *      re-runs; ops execute sequentially THROUGH runTool (never engines
 *      directly — the write-scope tripwire counts on that), stop-on-first-
 *      error with an {applied, failed, skipped} report (D7). Each engine call
 *      is its own transaction and TM audit, exactly like a human edit.
 *
 * No server-held plan state exists between propose and apply
 * (module_state_tripwire): re-validation at apply is the security boundary,
 * the hash only protects the HUMAN's confirmation from accidental drift.
 */

import { z } from 'zod';
import { canonicalJson } from '../../core/concepts/canonical_json.ts';
import { toStructuredErr } from '../../core/errors/convert.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import {
	authorizeRecordAccess,
	authorizeRecordCreate,
	authorizeSectionRecord,
	authorizeSectionTarget,
} from '../../core/security/write_door.ts';
import type { Structured } from '../mcp/envelope.ts';
import {
	getToolSpec,
	type RegistryGates,
	type RegistryPrincipal,
	runTool,
	sectionOutsideAllowlist,
} from '../mcp/registry.ts';
import { parseToolInput, type ToolSpec } from '../mcp/tool_spec.ts';
import { resolveFieldReference } from '../mcp/tools/discovery.ts';
import {
	assertFieldValue,
	assertSavedChange,
	assertTakesLinks,
} from '../mcp/tools/fields_write.ts';
import { assertUploadableField } from '../mcp/tools/media.ts';

/** One op: exactly one registry write-tool call (+ ref chaining). */
export interface ChangeOp {
	/** Unique id within the plan; later ops reference it as {ref: op_id}. */
	op_id: string;
	/** A registry WRITE tool name, e.g. 'dedalo_find_or_create'. */
	tool: string;
	/** The tool's input; {ref: <op_id>} allowed wherever a section_id goes. */
	args: Record<string, unknown>;
	/** Human-readable one-liner shown in the confirmation UI. */
	summary: string;
}

export interface ChangePlan {
	plan_version: 1;
	/** What the whole plan does, for the confirmation dialog. */
	summary: string;
	ops: ChangeOp[];
}

export interface ValidatedChangePlan extends ChangePlan {
	/** SHA-256 over the canonical JSON of {plan_version, summary, ops}. */
	plan_hash: string;
}

export interface ApplyReport {
	applied: { op_id: string; result: unknown }[];
	failed?: { op_id: string; error: Structured };
	skipped: string[];
	/** section_ids of the records this apply CREATED, keyed by op_id. */
	created: Record<string, number>;
	/** section_ids of the records a find_or_create op found already there, keyed by op_id. */
	found: Record<string, number>;
}

const changeOpSchema = z.object({
	op_id: z.string().min(1),
	tool: z.string().min(1),
	args: z.record(z.string(), z.unknown()),
	summary: z.string().min(1),
});

export const changePlanSchema = z.object({
	plan_version: z.literal(1),
	summary: z.string().min(1),
	ops: z.array(changeOpSchema).min(1).max(64),
});

/** Tools whose result mints a record other ops may {ref}. */
const CREATE_TOOLS: ReadonlySet<string> = new Set([
	'dedalo_create_record',
	'dedalo_find_or_create',
]);

// ---------------------------------------------------------------------------
// Canonical hash
// ---------------------------------------------------------------------------

/** SHA-256 hex of the plan's canonical JSON (plan_hash itself excluded). */
export function hashChangePlan(plan: ChangePlan): string {
	const hasher = new Bun.CryptoHasher('sha256');
	hasher.update(
		canonicalJson({ plan_version: plan.plan_version, summary: plan.summary, ops: plan.ops }),
	);
	return hasher.digest('hex');
}

// ---------------------------------------------------------------------------
// Ref plumbing
// ---------------------------------------------------------------------------

function isRef(value: unknown): value is { ref: string } {
	return (
		value !== null &&
		typeof value === 'object' &&
		typeof (value as { ref?: unknown }).ref === 'string' &&
		Object.keys(value as object).length === 1
	);
}

/**
 * THE REF ADDRESSES ITS OWN RECORD (RCY-237). A {ref} stands for the section_id
 * a create-op minted IN ITS SECTION: it is only ever a `section_id` beside a
 * `section_tipo` naming that same section (the op's own target, a link target,
 * a locator in a value). Anywhere else — another section's `section_tipo`
 * beside it (A's counter value addressing an existing record of B), no
 * section beside it, a key that is not `section_id`, an element of an array
 * (RCZ-222: `[{ref}]` was never asked) — the plan is refused, before a human is asked to confirm "the record created above".
 */
function assertRefsAddressTheirRecord(
	value: unknown,
	createdIn: ReadonlyMap<string, string>,
	opId: string,
): void {
	// Reached as anything but a `section_id` property (an array element, the whole
	// argument): the one legal place is judged where its sibling is in hand, below.
	if (isRef(value)) throw misplacedRef(value.ref, createdIn, opId);
	if (value === null || typeof value !== 'object') return;
	const section = (value as { section_tipo?: unknown }).section_tipo;
	for (const [key, entry] of Object.entries(value)) {
		const namesItsRecord =
			isRef(entry) &&
			key === 'section_id' &&
			typeof section === 'string' &&
			section === createdIn.get(entry.ref);
		if (!namesItsRecord) assertRefsAddressTheirRecord(entry, createdIn, opId);
	}
}

function misplacedRef(
	ref: string,
	createdIn: ReadonlyMap<string, string>,
	opId: string,
): DedaloError {
	const createdSection = createdIn.get(ref);
	return new DedaloError('request.invalid', {
		publicMessage:
			`Op '${opId}': {ref:'${ref}'} is a record of section '${createdSection}' — ` +
			`use it only as a section_id beside section_tipo '${createdSection}'.`,
	});
}

/** Collect every {ref} inside a value (deep). */
function collectRefs(value: unknown, into: string[]): void {
	if (isRef(value)) {
		into.push(value.ref);
		return;
	}
	if (Array.isArray(value)) {
		for (const entry of value) collectRefs(entry, into);
		return;
	}
	if (value !== null && typeof value === 'object') {
		for (const entry of Object.values(value)) collectRefs(entry, into);
	}
}

/** Deep-substitute {ref: op_id} with the created section_id. */
function substituteRefs(value: unknown, created: Record<string, number>): unknown {
	if (isRef(value)) {
		const resolved = created[value.ref];
		if (resolved === undefined) {
			throw new DedaloError('request.invalid', {
				publicMessage: `Unresolved ref '${value.ref}' at apply time.`,
			});
		}
		return resolved;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => substituteRefs(entry, created));
	}
	if (value !== null && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			out[key] = substituteRefs(entry, created);
		}
		return out;
	}
	return value;
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

/**
 * WHAT EACH WRITE TOOL'S OP TOUCHES — the component its value lands in (`field`,
 * stamped to a tipo above, or save_component's `tipo`), or the whole record
 * (`record`), or a new record (`create`; find_or_create adds every match/set
 * field's pair, exactly its tool's own pre-flight), or a record AND the new copy
 * it births (`duplicate`: the record door, then the New-button predicate —
 * exactly what dedalo_duplicate_record asks at apply, T0-2 / D4). A write tool with no row is
 * REFUSED: a plan the validator cannot authorize is never confirmed (fail closed,
 * so a new registry write tool must be taught its target here first —
 * agent_change_plan's "every write tool has a plan target" leg).
 */
const OP_TARGET: Readonly<Record<string, 'field' | 'tipo' | 'record' | 'create' | 'duplicate'>> = {
	dedalo_set_field: 'field',
	dedalo_portal_link: 'field',
	dedalo_portal_unlink: 'field',
	dedalo_upload_media: 'field',
	dedalo_save_component: 'tipo',
	dedalo_delete_record: 'record',
	dedalo_duplicate_record: 'duplicate',
	dedalo_create_record: 'create',
	dedalo_find_or_create: 'create',
};

/** The write door's question for one op, at write level 2 (the door the tool itself asks at apply). */
async function authorizeOp(
	principal: RegistryPrincipal,
	op: ChangeOp,
	sectionTipo: string,
): Promise<void> {
	const door = `agent.change_plan.${op.tool}`;
	const shape = OP_TARGET[op.tool];
	if (shape === undefined) {
		throw new DedaloError('request.invalid', {
			publicMessage: `Op '${op.op_id}': '${op.tool}' has no plan target rule.`,
		});
	}
	if (shape === 'create') {
		await authorizeCreateOp(principal, op, sectionTipo, door);
		return;
	}
	const component = shape === 'record' || shape === 'duplicate' ? undefined : op.args[shape];
	await authorizeTargetOp(principal, sectionTipo, component, op.args.section_id, door);
	// A duplicate BIRTHS a record: the SAME New-button predicate its executor
	// (fields_write.ts duplicateRecord) asks, so a validated plan cannot
	// half-apply on it (T0-2 / D4).
	if (shape === 'duplicate') await authorizeRecordCreate(principal, sectionTipo, { door });
}

/**
 * A record-addressed op. A {ref} id is a record THIS plan creates: it does not
 * exist yet, so its section / pair is the question now and the full door
 * (scope included) is re-asked by the tool at apply. Any other id — a string, a
 * non-integer, 0, a negative — goes to the door as given: grammar, the section
 * floor, the dd128-aware pair, the scope with the non-positive-id refusal ahead
 * of the admin bypass.
 */
async function authorizeTargetOp(
	principal: RegistryPrincipal,
	sectionTipo: string,
	component: unknown,
	sectionId: unknown,
	door: string,
): Promise<void> {
	if (isRef(sectionId)) {
		await authorizeSectionTarget(
			principal,
			{ section_tipo: sectionTipo, tipo: component },
			{ level: 2, door },
		);
		return;
	}
	if (component === undefined) {
		await authorizeSectionRecord(
			principal,
			{ section_tipo: sectionTipo, section_id: sectionId },
			{ level: 2, door },
		);
		return;
	}
	await authorizeRecordAccess(
		principal,
		{ section_tipo: sectionTipo, component_tipo: component, section_id: sectionId },
		{ mode: 'write', level: 2, sectionFloor: 1, door },
	);
}

/**
 * A create (create_record / find_or_create): THE NEW-BUTTON PREDICATE
 * (write_door.ts authorizeRecordCreate — section ≥ 2 AND its button_new ≥ 2),
 * the SAME predicate the MCP create executors ask (records_write.ts createRecord,
 * fields_write.ts findOrCreate; T0-2 / D4), plus every match/set field's pair.
 * A section-level-only dry-run here would validate a plan its own apply
 * refuses half-way (review finding F3).
 */
async function authorizeCreateOp(
	principal: RegistryPrincipal,
	op: ChangeOp,
	sectionTipo: string,
	door: string,
): Promise<void> {
	await authorizeRecordCreate(principal, sectionTipo, { door });
	// each DISTINCT field once; the rules name tipos by now (stampFields)
	const tipos = new Set([...ruleFields(op.args.match), ...ruleFields(op.args.set)]);
	for (const tipo of tipos) {
		await authorizeSectionTarget(
			principal,
			{ section_tipo: sectionTipo, tipo },
			{ level: 2, door },
		);
	}
}

/** The `field` of every {field, …} rule of a find_or_create match/set list. */
function ruleFields(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.map((rule) => (rule as { field?: unknown } | null)?.field)
		.filter((field): field is string => typeof field === 'string');
}

/** A refusal re-thrown with WHICH op it refused, as the extension key the model reads. */
function withOpId(error: unknown, opId: string): unknown {
	if (!(error instanceof DedaloError)) return error;
	return new DedaloError(error.code, {
		message: error.message,
		details: error.details,
		coordinates: error.coordinates,
		publicMessage: error.publicMessage,
		extend: { ...error.extend, op_id: opId },
		cause: error,
	});
}

function assertValidOpRefs(
	opId: string,
	args: Record<string, unknown>,
	createOps: ReadonlyMap<string, string>,
): void {
	const refs: string[] = [];
	collectRefs(args, refs);
	for (const ref of refs) {
		if (!createOps.has(ref)) {
			throw new DedaloError('request.invalid', {
				publicMessage: `Op '${opId}' references '${ref}', which is not an earlier create-op.`,
			});
		}
	}
	assertRefsAddressTheirRecord(args, createOps, opId);
}

/**
 * The op's args judged by ITS TOOL's own input schema, as runTool judges them at apply
 * (RDA-485): an op the tool would refuse is refused before a human is asked to confirm.
 * An earlier op's record stands for its id as a placeholder. Which op it was rides as the
 * refusal's `op_id`.
 */
function assertOpInput(op: ChangeOp, spec: ToolSpec, createOps: ReadonlyMap<string, string>): void {
	const placeholders = Object.fromEntries([...createOps.keys()].map((id) => [id, 1]));
	parseToolInput(spec, substituteRefs(op.args, placeholders));
}

/** The section an op addresses, inside the surface's write allowlist. */
function writableOpSection(op: ChangeOp, gates: RegistryGates): string {
	const sectionTipo = op.args.section_tipo;
	if (typeof sectionTipo !== 'string' || sectionTipo === '') {
		throw new DedaloError('request.invalid', {
			publicMessage: `Op '${op.op_id}' needs args.section_tipo.`,
		});
	}
	// The SAME predicate runTool asks (RCX-156: an empty allowlist was open here).
	// perm.* codes are operator-disclosure: the model gets the registry message + hint;
	// WHICH op failed rides as an extension key (withOpId).
	if (sectionOutsideAllowlist(gates, sectionTipo)) {
		throw new DedaloError('perm.section_not_writable', {
			coordinates: { section_tipo: sectionTipo },
		});
	}
	return sectionTipo;
}

/**
 * Stamp every field an op names to its tipo: `field`, and each match/set rule of a
 * find_or_create (RDA-462). What the human confirms, and apply runs, is the resolved field.
 */
async function stampFields(
	principal: RegistryPrincipal,
	op: ChangeOp,
	sectionTipo: string,
): Promise<void> {
	// each DISTINCT reference once (RCZ-024): it resolves the same every time
	const tipos = new Map<string, string>();
	const stamp = async (rule: unknown): Promise<unknown> => {
		const field = (rule as { field?: unknown } | null)?.field;
		if (typeof field !== 'string') return rule;
		const tipo = tipos.get(field) ?? (await resolveFieldReference(principal, sectionTipo, field));
		tipos.set(field, tipo);
		return { ...(rule as object), field: tipo };
	};
	op.args = (await stamp(op.args)) as Record<string, unknown>;
	for (const key of ['match', 'set'] as const) {
		const rules = op.args[key];
		if (!Array.isArray(rules)) continue;
		const stamped: unknown[] = [];
		for (const rule of rules) stamped.push(await stamp(rule));
		op.args[key] = stamped;
	}
}

/** One value an op writes, and the field (a stamped tipo) it lands in. */
interface WrittenValue {
	field: string;
	value: unknown;
}

/**
 * Every value an op's tool conforms at apply (RDA-833): what it sets, links or fills.
 * dedalo_save_component conforms nothing: assertSavedChange judges its raw item.
 */
function writtenValues({ tool, args }: ChangeOp): WrittenValue[] {
	switch (tool) {
		case 'dedalo_set_field':
			return [{ field: args.field as string, value: args.value }];
		case 'dedalo_portal_link':
			return [{ field: args.field as string, value: args.target }];
		case 'dedalo_find_or_create':
			return [args.match, args.set ?? []].flat() as WrittenValue[];
		default:
			return [];
	}
}

/** The tools that make or remove a link: their field must be one that takes links. */
const LINK_TOOLS: ReadonlySet<string> = new Set(['dedalo_portal_link', 'dedalo_portal_unlink']);

/** What an op writes or takes out, judged by its own tool's rules; nothing written. */
async function assertOpValues(
	principal: RegistryPrincipal,
	op: ChangeOp,
	sectionTipo: string,
): Promise<void> {
	if (LINK_TOOLS.has(op.tool)) await assertTakesLinks(op.args.field as string);
	if (op.tool === 'dedalo_upload_media') {
		await assertUploadableField(sectionTipo, op.args.field as string);
	}
	for (const { field, value } of writtenValues(op)) {
		await assertFieldValue(principal, sectionTipo, field, value, isRef);
	}
	if (op.tool === 'dedalo_save_component') {
		// its schema (assertOpInput) typed these args
		const { action, item_id, value } = op.args as {
			action: string;
			item_id?: number;
			value?: unknown;
		};
		await assertSavedChange(sectionTipo, op.args.tipo as string, { action, item_id, value });
	}
}

/** One op, judged as apply will run it; its field labels are stamped to tipos. */
async function validateOp(
	principal: RegistryPrincipal,
	op: ChangeOp,
	gates: RegistryGates,
	createOps: Map<string, string>,
): Promise<void> {
	const spec = getToolSpec(op.tool);
	if (spec === undefined || !spec.write) {
		throw new DedaloError('request.invalid', {
			publicMessage: `Op '${op.op_id}': '${op.tool}' is not a write tool.`,
		});
	}
	// Refs may only point at EARLIER create-ops (no cycles, no forward refs).
	assertValidOpRefs(op.op_id, op.args, createOps);
	const sectionTipo = writableOpSection(op, gates);
	assertOpInput(op, spec, createOps);
	await stampFields(principal, op, sectionTipo);
	// THE WRITE DOOR (closure Step 3 req 7): the op is authorized by the SAME
	// door its tool asks at apply — never a weaker preview of it.
	await authorizeOp(principal, op, sectionTipo);
	await assertOpValues(principal, op, sectionTipo);
	if (CREATE_TOOLS.has(op.tool)) createOps.set(op.op_id, sectionTipo);
}

/**
 * Dry-run the plan under the principal + gates: every failure throws a
 * DedaloError the caller envelopes (toStructuredErr). Returns the RESOLVED plan (field labels
 * stamped to tipos) with its hash — that is what the human confirms.
 */
export async function validateChangePlan(
	principal: RegistryPrincipal,
	rawPlan: unknown,
	gates: RegistryGates,
): Promise<ValidatedChangePlan> {
	if (gates.allowWrite !== true) {
		throw new DedaloError('mcp.write_disabled');
	}
	const parsed = changePlanSchema.safeParse(rawPlan);
	if (!parsed.success) {
		throw new DedaloError('request.invalid', {
			publicMessage: `Malformed change plan: ${parsed.error.message}`,
		});
	}
	const plan = parsed.data as ChangePlan;

	const seenOps = new Set<string>();
	// create-op id → the section its record is born in (RCY-237).
	const createOps = new Map<string, string>();
	for (const op of plan.ops) {
		if (seenOps.has(op.op_id)) {
			throw new DedaloError('request.invalid', { publicMessage: `Duplicate op_id '${op.op_id}'.` });
		}
		seenOps.add(op.op_id);
		try {
			await validateOp(principal, op, gates, createOps);
		} catch (error) {
			throw withOpId(error, op.op_id);
		}
	}

	return { ...plan, plan_hash: hashChangePlan(plan) };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/** Name the record a create-op answered with: `found` when it was there already (RDA-1452). */
function recordOpRecord(report: ApplyReport, opId: string, data: unknown): void {
	const { section_id: id, created } = Object(data) as { section_id?: unknown; created?: unknown };
	if (typeof id !== 'number') return;
	const record = created === false ? report.found : report.created;
	record[opId] = id;
}

/**
 * Apply a confirmed plan: hash recheck → full re-validation → sequential
 * execution through the registry write handlers. Stop-on-first-error; the
 * report names what ran, what failed, and what never started.
 */
export async function applyChangePlan(
	principal: RegistryPrincipal,
	rawPlan: unknown,
	planHash: string,
	gates: RegistryGates,
): Promise<ApplyReport> {
	const validated = await validateChangePlan(principal, rawPlan, gates);
	if (validated.plan_hash !== planHash) {
		throw new DedaloError('mcp.plan_hash_mismatch', {
			publicMessage: 'The plan differs from the one that was confirmed.',
		});
	}

	const report: ApplyReport = { applied: [], skipped: [], created: {}, found: {} };
	for (let index = 0; index < validated.ops.length; index++) {
		const op = validated.ops[index] as ChangeOp;
		const spec = getToolSpec(op.tool);
		if (spec === undefined) {
			// Unreachable after validation; belt for the type system.
			report.failed = {
				op_id: op.op_id,
				error: toStructuredErr(
					new DedaloError('request.invalid', { publicMessage: 'unknown tool' }),
				),
			};
			report.skipped = validated.ops.slice(index + 1).map((rest) => rest.op_id);
			return report;
		}
		let envelope: Structured;
		try {
			const args = substituteRefs(op.args, { ...report.found, ...report.created }) as Record<
				string,
				unknown
			>;
			envelope = await runTool(spec, principal, args, gates);
		} catch (error) {
			envelope = toStructuredErr(error);
		}
		if (!envelope.ok) {
			report.failed = { op_id: op.op_id, error: envelope };
			report.skipped = validated.ops.slice(index + 1).map((rest) => rest.op_id);
			return report;
		}
		report.applied.push({ op_id: op.op_id, result: envelope.data });
		if (CREATE_TOOLS.has(op.tool)) recordOpRecord(report, op.op_id, envelope.data);
	}
	return report;
}
