/**
 * A CI WORKFLOW, READ AS GITHUB READS IT — from the parsed YAML, never from its lines.
 *
 * WHY (RCZ-297, the class RCY-404 opened for `permissions:`). The trust rules over the
 * workflows — which triggers may reach a secret, which job may hold one, what a job runs on,
 * what it runs — were keyed on one spelling: two-space, unquoted, block form. GitHub honours
 * `"pull_request_target":`, `on: [push, workflow_run]`, `on: push`, a four-space block and a
 * `runs-on:` list just the same, and each of them walked past every rule. One reader, used by
 * every such rule (ci_workflow_tripwire, image_registries_tripwire, tier_wiring_tripwire).
 *
 * FAIL-CLOSED. A rule of the shape "no workflow does X" passes over what it cannot read, so
 * an unparseable file, a missing or non-readable `on`, or a job that is not a mapping THROWS.
 *
 * Gate: test/unit/workflow_yaml_native.test.ts.
 */

export type YamlMap = Record<string, unknown>;

export const isYamlMap = (value: unknown): value is YamlMap =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseWorkflow(src: string): YamlMap {
	const doc = Bun.YAML.parse(src);
	if (!isYamlMap(doc)) throw new Error('workflow_yaml: the workflow is not a mapping');
	return doc;
}

/** The events of `on:` → each event's own configuration (`{}` for an event given by name only). */
export function workflowEvents(src: string): Map<string, YamlMap> {
	const on = parseWorkflow(src).on;
	const names = typeof on === 'string' ? [on] : on;
	if (Array.isArray(names) && names.length > 0 && names.every((n) => typeof n === 'string'))
		return new Map(names.map((name) => [name as string, {}]));
	if (isYamlMap(on) && Object.keys(on).length > 0)
		return new Map(
			Object.entries(on).map(([name, config]) => [name, isYamlMap(config) ? config : {}]),
		);
	throw new Error(`workflow_yaml: unreadable \`on\`: ${JSON.stringify(on) ?? 'absent'}`);
}

export function workflowTriggers(src: string): string[] {
	return [...workflowEvents(src).keys()];
}

/** `jobs.<id>` → the job's mapping. */
export function workflowJobs(src: string): Map<string, YamlMap> {
	const { jobs } = parseWorkflow(src);
	if (!isYamlMap(jobs)) throw new Error('workflow_yaml: `jobs` is not a mapping');
	return new Map(
		Object.entries(jobs).map(([id, job]) => {
			if (!isYamlMap(job)) throw new Error(`workflow_yaml: job '${id}' is not a mapping`);
			return [id, job];
		}),
	);
}

/** The environment a job is bound to: `environment: x` or `environment: {name: x}`. */
export function jobEnvironment(job: YamlMap): string | null {
	const declared = isYamlMap(job.environment) ? job.environment.name : job.environment;
	return typeof declared === 'string' ? declared : null;
}

/** Every string VALUE under `node` held by the key `key`, at any depth (a step's `run`, a `uses`). */
export function valuesOfKey(node: unknown, key: string): string[] {
	if (Array.isArray(node)) return node.flatMap((item) => valuesOfKey(item, key));
	if (!isYamlMap(node)) return [];
	return Object.entries(node).flatMap(([name, value]) =>
		name === key && typeof value === 'string' ? [value] : valuesOfKey(value, key),
	);
}

/** Every string leaf of a YAML value. */
function stringLeaves(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (Array.isArray(value)) return value.flatMap(stringLeaves);
	return isYamlMap(value) ? Object.values(value).flatMap(stringLeaves) : [];
}

/** The values a job's matrix gives one key: its own list, plus every `include` row's. */
function matrixValues(job: YamlMap, key: string): string[] {
	const matrix = isYamlMap(job.strategy) ? job.strategy.matrix : undefined;
	return [
		...stringLeaves(isYamlMap(matrix) ? matrix[key] : undefined),
		...valuesOfKey(matrix, key),
	];
}

/**
 * Every runner label a workflow's jobs ask for (`runs-on:` scalar, list, or `{group, labels}`),
 * a `${{ matrix.<key> }}` replaced by the values that matrix gives it. Any other expression is
 * returned as written: the caller cannot know what it resolves to.
 */
export function runnerLabels(src: string): string[] {
	return [...workflowJobs(src).values()].flatMap((job) =>
		stringLeaves(job['runs-on']).flatMap((label) => {
			const key = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(label)?.[1];
			const values = key === undefined ? [] : matrixValues(job, key);
			return values.length > 0 ? values : [label];
		}),
	);
}
