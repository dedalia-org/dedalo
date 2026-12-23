/**
 * A field whose DEFINITION can never resolve anything on the data it meets (RDA-118: an
 * iconography ddo whose inner component is one of NO linked section; when one of them holds it, the
 * records of the others only add nothing, RDA-812).
 *
 * Told apart from every other field failure because its consequence differs (coordinator ruling
 * 2026-12-23): any other failure holds the whole record back (RCY-091 — the value may resolve next
 * run, and an empty column would erase it), while a misconfigured field has never published a value
 * and no retry gives it one. So the record PUBLISHES with that field empty, and the run result names
 * the field on every run until the ontology is corrected.
 */

import { DedaloError } from '../../core/errors/dedalo_error.ts';

export class MisconfiguredFieldError extends DedaloError {}

/** The report suffix: what the run did with the record. */
export const MISCONFIGURED_FIELD_SUFFIX =
	' — the record is published with this field EMPTY until its definition is corrected';
