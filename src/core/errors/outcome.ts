/**
 * THE READOUT of an AUTHORITATIVE reader (engineering/CONVENTIONS.md §1, plan
 * CODE_QUALITY_PLAN.md Q1.3).
 *
 * A reader is authoritative when what it reads is durable state that feeds a write, a
 * delete, a prune, a refusal or a report. When it cannot read, it never answers with an
 * empty value its caller would take as "there is nothing": it THROWS a DedaloError, or it
 * returns `unavailable` CARRYING the caught error. `Readout<T>` is that second form, for a
 * reader whose caller must go on (a panel that renders the rest, a sweep that skips one
 * store) and therefore needs the failure as a value it cannot mistake for an answer.
 *
 * The local unions that predate this type and already have its shape (`LegacyDirProbe`,
 * `TileOutcome`, the robots probe, `StatusOutcome`) stay as they are. A reader registered
 * with `answer: 'unavailable'` declares a return type naming `Readout` (gated, below).
 *
 * THE REGISTRY. Every reader declared authoritative is listed in
 * `engineering/authoritative_readers.json` with the `*_native` FAULT-INJECTION test that
 * proves it: the fs / DB call under it throws, and the test asserts a throw or
 * `unavailable` — never an empty answer. Gate: test/unit/authoritative_reader_registry.test.ts
 * (each entry's door exports the name; its `*_native` test imports and uses it and asserts in
 * the answer's shape; the registry is pinned by identity). The type itself:
 * test/unit/readout_native.test.ts.
 */

import { DedaloError } from './dedalo_error.ts';
import type { ErrorCode } from './registry.ts';

/** What an authoritative reader read, or why it could not: never an empty stand-in. */
export type Readout<T> =
	| { readonly kind: 'ok'; readonly value: T }
	| { readonly kind: 'unavailable'; readonly code: ErrorCode; readonly cause: unknown };

/** The `ok` arm. */
export function readOk<T>(value: T): Readout<T> {
	return { kind: 'ok', value };
}

/** The `unavailable` arm: the registered code the caller reports, and the error itself. */
export function readUnavailable<T = never>(code: ErrorCode, cause: unknown): Readout<T> {
	return { kind: 'unavailable', code, cause };
}

/**
 * The value, or the failure THROWN as a typed DedaloError (its code, the error as cause) —
 * for a caller that cannot go on without the answer.
 */
export function readValueOrThrow<T>(readout: Readout<T>): T {
	if (readout.kind === 'ok') return readout.value;
	throw new DedaloError(readout.code, { cause: readout.cause });
}
