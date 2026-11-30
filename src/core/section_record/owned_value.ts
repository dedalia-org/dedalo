/**
 * THE COPY-ON-WRITE LAW OF THE WRITE DOORS (RCX-026; generalises "never mutate
 * the caller's SQO" to every record-write door).
 *
 * A write door is handed VALUES it does not own: a bulk door (propagate, CSV
 * import, update_cache) builds one value object and hands the SAME object to
 * every record's save. The engine then stamps that object in place — an item id
 * allocated for record A, a lang, a date `time` — and record B stores A's id.
 * Every door therefore works on its OWN deep copy, taken once at entry, before
 * any branch can stamp it. The caller's object is never written.
 *
 * Gate: test/unit/write_door_frozen_input_native.test.ts — every
 * RECORD_WRITE_CHOKEPOINTS door is driven to success with DEEP-FROZEN inputs
 * (a write into a frozen object throws in module code), the door list derived
 * from the chokepoint registry, never restated.
 */

/**
 * A deep copy the door owns. `structuredClone`: a write value is JSON-shaped
 * data (plus the odd Date), never a function — a value that is not cloneable is
 * no value a matrix column can store, and the clone throws loudly here rather
 * than letting a shared reference through.
 */
export function ownedCopy<T>(value: T): T {
	if (value === null || typeof value !== 'object') return value;
	return structuredClone(value);
}
