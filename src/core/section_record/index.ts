/**
 * section_record — the TS expression of the PHP section_record concept.
 *
 * PHP wraps one matrix row in a stateful middleware object
 * (core/section_record/class.section_record.php): JSONB parsing, model→column
 * routing, uniform read/write API, and on-the-fly column substitution (the
 * matrix_time_machine/dd15 case). TS keeps the CONTRACTS but not the class
 * shape. The mapping:
 *
 *   uniform record interface → the MatrixRecord struct (db/matrix.ts),
 *                              threaded explicitly through the call tree
 *   write chokepoint         → record_write.ts persistRecordKeys /
 *                              persistRecordColumns / persistRecordBirth and
 *                              their named siblings (audit merge, PHP
 *                              key-removal semantics, the derived
 *                              relation_search index) ending in the ONE
 *                              post-write hook afterRecordWrite (save event,
 *                              security reaction, RAG seam, the observer
 *                              obligation ledger — obligation_ledger.ts)
 *   substitution API         → virtual_record.ts makeVirtualRecord /
 *                              cloneRecord / injectComponentData
 *   post-write fan-out       → save_event.ts (cache invalidation + RAG seam)
 *   dd15 materializer        → src/core/tm_record/ (built on the above)
 *
 * INTENTIONALLY NOT PORTED: per-column lazy JSON decode (Bun's driver parses
 * jsonb natively — laziness lives at the row level: read once, pass down); the
 * per-request instance singleton (explicit record passing replaces it — no
 * ambient request state); section_record_temp / the temp table; delete_column()
 * (a PHP no-op stub). The counter law lives with its allocators
 * (db/matrix_write.ts allocateComponentItemId / absorbComponentItemIds); the
 * delete order with its engine (section/record/delete_record.ts).
 */

export { assertAddedLocatorTargetsLive, lockLocatorTargets } from './locator_targets.ts';
export {
	type KeyChange,
	type ObservedDeclaration,
	removedLocators,
	type WriteReceipt,
} from './obligation_ledger.ts';
export {
	type AuditStamp,
	afterRecordWrite,
	applyKeySaveRules,
	assertNotCoveredSlot,
	bornComponentKeys,
	buildModifiedAuditWrites,
	type ChangedKeysDoor,
	dropCoveredObserverUnits,
	hiIndexDisagrees,
	type ModifiedAuditTipo,
	persistAppendedKeyItems,
	persistModifiedStamp,
	persistObserverMirrorKeys,
	persistObserverResaveKeys,
	persistRecordBirth,
	persistRecordColumns,
	persistRecordKeys,
	persistRefreshedMirrorKeys,
	persistRelationRemovalKeys,
	persistRestoredKeys,
	prepareBirthColumns,
	type RecordWriteObligations,
	type RecordWriteTarget,
	requestCoveredSlotRecompute,
	type SavePathItem,
	type WriteDerivation,
} from './record_write.ts';
export {
	fireRagRecordEvent,
	fireSaveEvent,
	type RagRecordEvent,
	registerRagRecordHook,
} from './save_event.ts';
export {
	cloneRecord,
	injectColumnData,
	injectComponentData,
	isVirtualRecord,
	makeVirtualRecord,
	VIRTUAL_RECORD_ID,
} from './virtual_record.ts';
