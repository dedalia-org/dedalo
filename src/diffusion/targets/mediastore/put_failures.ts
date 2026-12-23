/**
 * THE PUTS A COPY ROUND PASSED OVER (RDA-554, RDA-781): what one round gives up, and what
 * the next one tries first.
 *
 * GIVING UP. A folder the agent cannot write fails file after file: after a few in a row the
 * rest of it is left for the next round, and when folder after folder fails with nothing
 * landing between, the round stops putting (it is the host). A file that lands clears both
 * counts. A file THIS machine cannot read says nothing about the host or its folder: it is
 * passed over and never counted.
 *
 * PROGRESS. The planner's order is fixed, so a give-up alone would stop at the same bad files
 * for ever. Every file that failed is remembered per host, in this process, until it lands or
 * leaves the plan, and is tried AFTER the files that never failed, the longest-untried first:
 * each round reaches files the last one did not. A restart forgets, and starts over.
 */

import path from 'node:path';
import type { DesiredFile } from './media_copy.ts';

/** Files of one directory that fail in a row before the rest of it waits for the next round. */
const PUT_FAILURES_PER_DIRECTORY = 3;
/** Directories that fail in a row, nothing landing between, before the round stops: it is the host. */
const PUT_FAILED_DIRECTORIES_IN_A_ROW = 10;

/** Host name → the paths whose last put failed, the longest-untried first. */
const failedBefore = new Map<string, Set<string>>();

export class PutFailures {
	private readonly byDirectory = new Map<string, number>();
	private readonly skipped = new Map<string, number>();
	private inARow = new Set<string>();
	private readonly remembered: Set<string>;

	constructor(private readonly host: string) {
		this.remembered = failedBefore.get(host) ?? new Set();
	}

	/** The plan's files in the order to try them; a remembered file no longer planned is forgotten. */
	order(files: readonly DesiredFile[]): DesiredFile[] {
		const planned = new Map(files.map((file) => [file.path, file]));
		const before: DesiredFile[] = [];
		for (const known of [...this.remembered]) {
			const file = planned.get(known);
			if (file === undefined) this.remembered.delete(known);
			else before.push(file);
		}
		return [...files.filter((file) => !this.remembered.has(file.path)), ...before];
	}

	/** Is this file's directory given up for this round? Counted when it is. */
	skips(file: string): boolean {
		const dir = path.dirname(file);
		if ((this.byDirectory.get(dir) ?? 0) < PUT_FAILURES_PER_DIRECTORY) return false;
		this.skipped.set(dir, (this.skipped.get(dir) ?? 0) + 1);
		return true;
	}

	/** This file did not fail: neither its folder nor the host is at fault. */
	landed(file: string): void {
		this.remembered.delete(file);
		this.byDirectory.delete(path.dirname(file));
		this.inARow = new Set();
	}

	/** Note one failure; true when the round must stop putting. `local`: it could not be read here. */
	noteFailure(file: string, local = false): boolean {
		this.remembered.delete(file); // back to the end: the longest-untried goes first
		this.remembered.add(file);
		failedBefore.set(this.host, this.remembered);
		if (local) return false;
		const dir = path.dirname(file);
		this.byDirectory.set(dir, (this.byDirectory.get(dir) ?? 0) + 1);
		this.inARow.add(dir);
		return this.inARow.size >= PUT_FAILED_DIRECTORIES_IN_A_ROW;
	}

	/** The folders given up in this round and how many files each left untried. */
	skippedFolders(): Record<string, number> {
		return Object.fromEntries(this.skipped);
	}
}
