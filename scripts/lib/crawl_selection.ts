/**
 * What a browser run was asked to walk, and whether it walked it (RDA-220 / RDA-228).
 *
 * Pure halves of scripts/feature_crawl.ts and scripts/tool_viewport_check.ts, so a gate can
 * feed them without a browser: a narrowing flag switches the coverage floors off, so a
 * misspelled name selected nothing and exited 0 — read, on a staging audit, as a clean report.
 */

/** The flags one runner knows. */
export interface FlagSet {
	/** Flags followed by a value. */
	readonly valued: readonly string[];
	/** Flags on their own. */
	readonly bare: readonly string[];
}

/** Every word of `argv` that is no known flag, and every valued flag with no value. */
export function flagProblems(argv: readonly string[], flags: FlagSet): string[] {
	const problems: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const word = argv[index] as string;
		if (flags.bare.includes(word)) continue;
		if (!flags.valued.includes(word)) {
			problems.push(`unknown argument '${word}'`);
			continue;
		}
		const value = argv[index + 1];
		if (value === undefined || value.startsWith('--')) problems.push(`${word} needs a value`);
		else index++;
	}
	return problems;
}

/** The names a flag asked for that are not in the closed set it selects from. */
export function unknownNames(
	flag: string,
	asked: readonly string[] | undefined,
	known: readonly string[],
): string[] {
	if (asked === undefined) return [];
	if (asked.length === 0) return [`${flag} names nothing`];
	return asked
		.filter((name) => !known.includes(name))
		.map((name) => `${flag} '${name}' is none of: ${known.join(', ')}`);
}

/** What a run walked, against what it was asked for. */
export interface WalkedRun {
	readonly pages: number;
	readonly journeys: ReadonlySet<string>;
	/** Every tipo a walked persona's menu offered. */
	readonly offered: ReadonlySet<string>;
	readonly only: readonly string[] | undefined;
	readonly journey: readonly string[] | undefined;
}

/** Why a finished run proves nothing (all or part of what was asked): red in every mode. */
export function emptyWalkProblems(run: WalkedRun): string[] {
	const problems = (run.only ?? [])
		.filter((tipo) => !run.offered.has(tipo))
		.map((tipo) => `--only '${tipo}' is in no walked persona's menu: it was not visited`);
	for (const name of run.journey ?? []) {
		if (!run.journeys.has(name))
			problems.push(`--journey '${name}' was run by no walked persona: it was not checked`);
	}
	if (run.pages === 0 && run.journeys.size === 0)
		problems.push('no page was visited and no journey ran: this run checked nothing');
	return problems;
}

/** A live client instance as the crawl reads it in the page: its wire data item, untouched. */
export interface ServedInstance {
	readonly model: string;
	readonly section_id: string | number | null;
	readonly data: { readonly entries?: unknown } | null;
}

/**
 * The component instances that show a stored value. The value lives under `entries`, the
 * wire key of component data (src/core/resolve/component_data.ts buildDataItem): the oracle
 * read `value`, which no item carries, so "served a value it must refuse" could never fire.
 */
export function valuedComponents(instances: readonly ServedInstance[]): ServedInstance[] {
	return instances.filter(({ model, data }) => {
		const entries = data?.entries;
		return model.startsWith('component_') && Array.isArray(entries) && entries.length > 0;
	});
}
