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

/** A `container:` / one `services:` entry, as an image reference; `''` = none that can be read. */
function declaredImage(container: unknown): string {
	const image = isYamlMap(container) ? container.image : container;
	return typeof image === 'string' ? image : '';
}

/** One job's `container:` and `services:` images. */
function jobImages(job: unknown): string[] {
	if (!isYamlMap(job)) return [];
	const services = isYamlMap(job.services) ? Object.values(job.services) : [job.services];
	return [job.container, ...services].filter((value) => value !== undefined).map(declaredImage);
}

/** The `docker run` / `docker pull` options that take their value as the NEXT word. */
const DOCKER_VALUE_OPTIONS = new Set(
	'-v --volume -e --env --env-file --entrypoint --name --network -u --user -w --workdir -p --publish --platform --mount --tmpfs -h --hostname -l --label --add-host'.split(
		' ',
	),
);

/** The image word of a docker command's arguments: the first that is neither an option nor its value. */
function dockerImageWord(words: readonly string[]): string {
	for (let at = 0; at < words.length; at++) {
		const word = words[at] as string;
		if (!word.startsWith('-')) return word;
		if (DOCKER_VALUE_OPTIONS.has(word)) at++;
	}
	return '';
}

/** A shell word: quoted parts (a `$(…)` in double quotes included) glued to bare ones. */
const SHELL_WORD = /(?:"[^"]*"|'[^']*'|[^\s"'])+/g;

/** Every value `env:` gives a name, at any level of the workflow. */
function envValues(node: unknown, name: string): string[] {
	if (Array.isArray(node)) return node.flatMap((item) => envValues(item, name));
	if (!isYamlMap(node)) return [];
	const own = isYamlMap(node.env) && typeof node.env[name] === 'string' ? [node.env[name]] : [];
	return [...(own as string[]), ...Object.values(node).flatMap((value) => envValues(value, name))];
}

/**
 * The images a workflow's own scripts run (`docker run|pull|create <image>` in a `run:`), an
 * `"$NAME"` read as the value `env:` gives it. Only a value that is a workflow expression (an image
 * this run built, addressed by the runner) is left out. A shell variable no `env:` declares comes
 * back as written, so the caller reads it as unpinned. RDA-1781 — the secret scanner's pin is one of these.
 */
export function scriptImages(src: string): string[] {
	const doc = parseWorkflow(src);
	const images = valuesOfKey(doc, 'run').flatMap((script) =>
		[
			...script
				.replace(/\\\n/g, ' ')
				.replace(/^[ \t]*#.*$/gm, '')
				.matchAll(/\bdocker (?:run|pull|create)[ \t]([^\n]*)/g),
		].flatMap((match) => {
			const word = dockerImageWord((match[1] as string).match(SHELL_WORD) ?? []);
			const bare = word.replace(/["']/g, '');
			const variable = /^\$\{?(\w+)\}?$/.exec(bare)?.[1];
			const declared = variable === undefined ? [] : envValues(doc, variable);
			return declared.length === 0 ? [bare] : declared;
		}),
	);
	return [...new Set(images)].filter((image) => image !== '' && !image.includes('${{'));
}

/**
 * Every container image the runner pulls for a workflow, in whatever spelling GitHub honours:
 * `jobs.<id>.container` (a string or its `.image`), `jobs.<id>.services.<name>.image`, a step
 * `uses: docker://<image>`, and any other `image:` input. A container or service whose image is
 * not a readable string (absent, null, an expression in place of the whole mapping) is returned
 * as `''` or as written, so a rule "every image is pinned" is red on it, never blind to it.
 */
export function containerImages(src: string): string[] {
	const doc = parseWorkflow(src);
	const declared = Object.values(isYamlMap(doc.jobs) ? doc.jobs : {}).flatMap(jobImages);
	const steps = valuesOfKey(doc, 'uses')
		.filter((value) => /^docker:\/\//i.test(value))
		.map((value) => value.slice('docker://'.length));
	return [...new Set([...declared, ...valuesOfKey(doc, 'image'), ...steps])];
}

/** Every string leaf of a YAML value. */
function stringLeaves(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	if (Array.isArray(value)) return value.flatMap(stringLeaves);
	return isYamlMap(value) ? Object.values(value).flatMap(stringLeaves) : [];
}

/** A `${{ … }}` body; a `}}` inside one of its quoted strings does not end it. */
const EXPRESSION = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/g;

/**
 * Every `${{ … }}` expression body under `node`, in values and in mapping keys, read from the
 * decoded strings: GitHub evaluates an expression across line ends, and serialized text
 * (`JSON.stringify`) turns that line end into a `\\n` that glues to the next word.
 */
export function expressions(node: unknown): string[] {
	if (typeof node === 'string')
		return [...node.matchAll(EXPRESSION)].map((match) => match[1] as string);
	if (Array.isArray(node)) return node.flatMap(expressions);
	return isYamlMap(node) ? Object.entries(node).flatMap((entry) => entry.flatMap(expressions)) : [];
}

/**
 * The values a job's matrix gives one key: its own list, plus every `include` row's (a label,
 * a list, or a `{group, labels}` mapping). `null` when part of the matrix is an expression:
 * the values that CAN be read are then not all of them.
 */
function matrixValues(job: YamlMap, key: string): string[] | null {
	const matrix = isYamlMap(job.strategy) ? job.strategy.matrix : undefined;
	if (!isYamlMap(matrix)) return null;
	const include = matrix.include ?? [];
	if (!Array.isArray(include) || !include.every(isYamlMap)) return null;
	const values = [matrix, ...include].flatMap((row) => stringLeaves(row[key]));
	return values.length > 0 ? values : null;
}

/**
 * Every runner label a workflow's jobs ask for (`runs-on:` scalar, list, or `{group, labels}`),
 * a `${{ matrix.<key> }}` replaced by the values that matrix gives it. Any other expression, and
 * a matrix that is not fully readable, is returned as written: the caller cannot know what it
 * resolves to.
 */
export function runnerLabels(src: string): string[] {
	return [...workflowJobs(src).values()].flatMap(jobRunnerLabels);
}

/** One job's labels (see {@link runnerLabels}); `[]` = it names no runner a reader can see. */
export function jobRunnerLabels(job: YamlMap): string[] {
	return stringLeaves(job['runs-on']).flatMap((label) => {
		const key = /^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/.exec(label)?.[1];
		return (key === undefined ? null : matrixValues(job, key)) ?? [label];
	});
}
