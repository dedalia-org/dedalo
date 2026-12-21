/**
 * THE ONE JUDGE of an element's `properties.diffusion.service_name` (plan CODE_QUALITY_PLAN.md
 * Q5.2; defect P2-15).
 *
 * A file element's service name becomes a FILESYSTEM DIRECTORY segment —
 * `<files root>/<type>/<service_name>/` — on every side that touches it: the publish
 * compiler (src/diffusion/plan/compile.ts) and its writers, the record-delete door
 * (diffusion_delete.ts resolvePublishedFile, which UNLINKS there) and the public-tier
 * reconcile (which scans and unlinks ghosts there). Before this module only the compiler
 * checked the grammar; the delete side took the ontology value as it stood, so a
 * `service_name` edited to `../../x` made a record delete unlink outside the root.
 *
 * Every side now reads the value through `elementServiceName`, so the grammar is judged
 * ONCE and identically: absent, invalid (present but not a safe segment) or valid. The
 * grammar is a segment, not a path: letters, digits, `_`, `-`, 1–64 characters — no `.`,
 * so `.` / `..` / a hidden name cannot pass, and no separator of any platform.
 * Gate: test/unit/diffusion_service_name_native.test.ts (the truth table + each door).
 */

/** The service-name grammar: one safe directory segment. */
export const SERVICE_NAME_GRAMMAR = /^[A-Za-z0-9_-]{1,64}$/;

/** What an element declares as its service name. */
export type ServiceNameVerdict =
	| { readonly kind: 'absent' }
	| { readonly kind: 'invalid'; readonly raw: unknown }
	| { readonly kind: 'valid'; readonly name: string };

/**
 * The verdict on `properties.diffusion.service_name` of an element's EFFECTIVE properties
 * (the alias rule is the caller's: diffusion_graph.ts resolveElementIdentity on the delete
 * side, plan/virtual_tree.ts on the publish side). `null` / `undefined` / `''` is absent;
 * anything else that is not a grammar-valid string is invalid.
 */
export function elementServiceName(properties: unknown): ServiceNameVerdict {
	const raw = rawServiceName(properties);
	if (raw === undefined || raw === null || raw === '') return { kind: 'absent' };
	if (typeof raw !== 'string' || !SERVICE_NAME_GRAMMAR.test(raw)) return { kind: 'invalid', raw };
	return { kind: 'valid', name: raw };
}

/** `properties.diffusion.service_name` as stored, whatever it is (undefined when not an object path). */
function rawServiceName(properties: unknown): unknown {
	if (!isObject(properties) || !isObject(properties.diffusion)) return undefined;
	return properties.diffusion.service_name;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
