/**
 * THE NESTED-EMISSION DOOR — a nested child cell is admitted at the section its
 * data is READ from (RC delta re-audit C1: RCY-005 / RCY-007 / RCY-009;
 * REMEDIATION §0.3 "judge where you emit").
 *
 * THE DEFECT CLASS. A nested element (a portal's child column, a frame's slot)
 * was admitted by a judgement made at a section OTHER than the one its value is
 * read from: the parent's DECLARED section (a self-referencing portal declared at
 * the rule-granted dd1324 made its children "readable at dd1324" while they were
 * read from the linked rows' section — RCY-007), the portal's configured targets
 * while a client chip pointed elsewhere (resolve_data — RCY-009), or no judgement
 * at all (a get_ddo_map directive skipped stage 1 — RCY-005). The builders judged;
 * the emitter — the only place that knows where the value really comes from —
 * trusted them.
 *
 * THE RULE (one door, the emitter holds it): a child emitted at section T under a
 * parent node N is admitted when
 *   - N's children are the ONTOLOGY's (node.childOrigin 'ontology'): decision (d),
 *     exact PHP — a component caller's server-derived children are raised to read
 *     (section/node_permissions.ts); nothing to judge here;
 *   - otherwise (a CLIENT map) the child is one the SERVER derives for N at T
 *     (ElementNode.serverChildren: its own config plus an ontology caller's
 *     injection, at the sections the server declares — an undeclared one at N's
 *     own configured targets): decision (d) again, the client merely repeated it
 *     (page 2 of tch197's rsc1400 keeps the read-only columns page 1 showed);
 *   - or the principal's OWN grant on (T, child) is ≥ 1 (ddoIsAuthorized).
 * Anything else is not emitted — no value, no context (the emitter skips it, as
 * every other column-gate drop). No principal (an internal read) = admitted.
 *
 * BY CONSTRUCTION (the JudgedSections invariant). Every verdict this door gives is
 * recorded on the emission; section/read.ts emitDdoData — the one function every
 * nested value passes — refuses (internal.invariant) a client-map child at a
 * section this door never ADMITTED it at, under that same parent, in this emission. ARMED in a test process / dev
 * server (scope_ledger.scopeGuardArmed), inert in production: a door added later
 * that emits client children without asking here goes red in every gate run,
 * never in front of a user. Gate: test/unit/nested_emission_judged_native.test.ts.
 */

import type { GoverningDdo } from '../concepts/governing_ddo.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import type { EmissionContext } from '../resolve/component_data.ts';
import { ddoIsAuthorized, isFrameWithheld } from '../security/permissions.ts';
import { currentPrincipal } from '../security/request_context.ts';
import type { ElementNode } from './element_registry.ts';

/** The emission scratch slot of this door's verdicts (EmissionContext.scratch). */
const VERDICTS = Symbol('nested_admission.verdicts');

/** One emission's verdicts: `${parentKey}|${tipo}|${section}` → admitted; plus every ADMITTED key (the invariant's set). */
interface VerdictBook {
	readonly byKey: Map<string, Promise<boolean>>;
	readonly admitted: Set<string>;
}

function verdictBook(emission: EmissionContext): VerdictBook {
	const held = emission.scratch.get(VERDICTS) as VerdictBook | undefined;
	if (held !== undefined) return held;
	const book: VerdictBook = { byKey: new Map(), admitted: new Set() };
	emission.scratch.set(VERDICTS, book);
	return book;
}

/**
 * The verdict key: (parent node, child, section) — the invariant checks an
 * ADMITTED verdict under the SAME parent, never a bare "(section, tipo) was asked
 * somewhere" (review fold: a door that asked, ignored a refusal and emitted stayed
 * green, and an admission under one parent covered another).
 */
function verdictKey(parentNode: ElementNode, tipo: string, sectionTipo: string): string {
	return `${parentNode.key}|${tipo}|${sectionTipo}`;
}

/**
 * THE DOOR (module header): may `child`, a child of `parentNode`, be emitted at
 * `emittedSection` — the section its value is read from? Memoised per emission.
 */
export async function admitNestedChild(
	emission: EmissionContext,
	parentNode: ElementNode,
	child: GoverningDdo,
	emittedSection: string,
): Promise<boolean> {
	if (parentNode.childOrigin !== 'client') return true;
	return recordedVerdict(emission, parentNode, child.tipo, emittedSection, () =>
		clientChildAdmitted(parentNode, child.tipo, emittedSection),
	);
}

/**
 * THE DOOR for a FRAME at its main (relation_core emitDataframeItem): `mainNode` is
 * the node of the element the frame pairs with, `mainSection` the main record's
 * section the frame is read from. A FIXED dataframe slot (dd560, the IRI label
 * frame) has no grant of its own by design — its level is its main's, never lower
 * (security/permissions.ts getRecordComponentPermission, owner decision
 * 2026-11-10) — so it is admitted, verdict recorded like any other, ONLY where
 * that law holds for THIS instance: the main's MODEL declares the slot (the write
 * door's isValidFrameMain rule — a client map naming dd560 under a select or an
 * open literal is no IRI label frame) and the bag is the MAIN record's own (no
 * sibling section the client names: a frame read from another section is judged
 * there). Every other frame is a client child judged as admitNestedChild judges one —
 * at the section its bag is read from (a client-named sibling: there, RCZ-026; the
 * sibling RECORD is then put through the record scope by relation_core frameBagRecord).
 */
export async function admitFrameAtMain(
	emission: EmissionContext,
	mainNode: ElementNode,
	frameDdo: GoverningDdo,
	main: { readonly componentTipo: string; readonly section: string },
): Promise<boolean> {
	if (mainNode.childOrigin !== 'client') return true;
	if (!(await fixedFrameOfMain(frameDdo, main))) {
		// A frame the client declares at a SIBLING section is read from that
		// section's record, so it is judged THERE (RCZ-026), never at the main's.
		return admitNestedChild(emission, mainNode, frameDdo, frameReadSection(frameDdo, main));
	}
	return recordedVerdict(emission, mainNode, frameDdo.tipo, main.section, async () => true);
}

/** The request's actor holds no access on the slot, where its frames are read from (permissions.ts). */
export async function frameWithheldFromActor(
	frameDdo: GoverningDdo,
	main: { readonly section: string },
): Promise<boolean> {
	return isFrameWithheld(currentPrincipal(), frameReadSection(frameDdo, main), frameDdo.tipo);
}

/** The section a frame's bag is read from: the ddo's declared section, else the main's. */
function frameReadSection(frameDdo: GoverningDdo, main: { readonly section: string }): string {
	const declared = Array.isArray(frameDdo.section_tipo)
		? frameDdo.section_tipo[0]
		: frameDdo.section_tipo;
	return typeof declared === 'string' && declared !== 'self' ? declared : main.section;
}

/** Is `frameDdo` a fixed slot the main's model declares, read from the main record's own section? */
async function fixedFrameOfMain(
	frameDdo: GoverningDdo,
	main: { readonly componentTipo: string; readonly section: string },
): Promise<boolean> {
	const declared = Array.isArray(frameDdo.section_tipo)
		? frameDdo.section_tipo[0]
		: frameDdo.section_tipo;
	const ownBag = declared === undefined || declared === 'self' || declared === main.section;
	if (!ownBag) return false;
	const { modelDeclaresFixedSlot } = await import('../security/permissions.ts');
	const { getModelByTipo } = await import('../ontology/resolver.ts');
	return modelDeclaresFixedSlot(await getModelByTipo(main.componentTipo), frameDdo.tipo);
}

/** One memoised verdict per (parent, child, section) in this emission; an admission joins the invariant's set. */
async function recordedVerdict(
	emission: EmissionContext,
	parentNode: ElementNode,
	tipo: string,
	section: string,
	judge: () => Promise<boolean>,
): Promise<boolean> {
	const book = verdictBook(emission);
	const key = verdictKey(parentNode, tipo, section);
	const held = book.byKey.get(key);
	if (held !== undefined) return held;
	const verdict = judge();
	book.byKey.set(key, verdict);
	if (await verdict) book.admitted.add(key);
	return verdict;
}

/** A CLIENT-map child: server-derived at the section, or the principal's own grant there. */
async function clientChildAdmitted(
	parentNode: ElementNode,
	tipo: string,
	emittedSection: string,
): Promise<boolean> {
	if (serverDerivesAt(parentNode, tipo, emittedSection)) return true;
	return ddoIsAuthorized(currentPrincipal(), emittedSection, tipo);
}

/** Does the SERVER derive `tipo` as a child of the node at `section` (ElementNode.serverChildren)? */
export function serverDerivesAt(parentNode: ElementNode, tipo: string, section: string): boolean {
	const { byTipo, targets } = parentNode.serverChildren;
	if (!byTipo.has(tipo)) return false;
	const sections = byTipo.get(tipo) ?? null;
	return (sections ?? targets).includes(section);
}

/**
 * The JudgedSections invariant (module header): a nested value of a CLIENT map,
 * emitted at `sectionTipo`, must have been ADMITTED by admitNestedChild (same parent) in this
 * emission. Called by section/read.ts emitDdoData for every nested (depth > 0)
 * emission with a scope; a no-op unless armed.
 */
export async function assertNestedEmissionJudged(
	emission: EmissionContext,
	parentNode: ElementNode | undefined,
	sectionTipo: string,
	tipo: string,
): Promise<void> {
	if (parentNode === undefined || parentNode.childOrigin !== 'client') return;
	const { scopeGuardArmed } = await import('../security/scope_ledger.ts');
	if (!scopeGuardArmed()) return;
	if (verdictBook(emission).admitted.has(verdictKey(parentNode, tipo, sectionTipo))) return;
	throw new DedaloError('internal.invariant', {
		message: `nested emission of '${tipo}' at section '${sectionTipo}' (client map under '${parentNode.tipo}') was never admitted there by relations/nested_admission.ts admitNestedChild — every door that emits a client map's child must ask it`,
		coordinates: { tipo, section_tipo: sectionTipo },
	});
}
