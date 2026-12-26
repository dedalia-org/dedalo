/**
 * THE SHARED LIMIT OF A MUSEUM'S AGENT RUNS (RDA-860): what root renders, that nothing but root
 * decides it, and that the daemon starts no run while PID 1 does not hold it.
 *
 * The limit itself is the kernel's; what only a real PID 1 can show (the sum is held, a run is
 * inside the slice, a changed file reaches a live slice) is `deploy/probes/lead1b_pid1_probe.sh` P11.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
	agentSliceDirectives,
	agentSliceNames,
	MAX_RUNNING_BUILDS,
} from '../src/drivers/agent_slice';
import { conformance } from '../src/drivers/confinement';
import type { InstanceLayout } from '../src/provision/layout';
import { AGENT_RUN_CAPS } from '../src/provision/layout';
import { observeForRemoval, type RemovalStep, removalPlan } from '../src/provision/remove';
import { renderAll } from '../src/provision/render/index';
import { workspacePath } from './fixtures/instance';
import {
	caught,
	DOORS,
	type GateInstance,
	gateInstance,
	hasConfinementCode,
	loadRule,
	renderAgentRule,
	renderAgentUnits,
	sweepScratch,
	unitNamesFor,
	unitValues,
} from './support/lead1b_contract';
import {
	conformingShow,
	conformingSlices,
	lead1bPolicy,
	plantShow,
	sliceNamesOf,
} from './support/lead1b_host';

afterEach(sweepScratch);

const SITES = ['alpha', 'beta'] as const;

/** The slice a slice is inside of, as systemd reads a name: everything before the last dash. */
function parentOf(slice: string): string {
	const stem = slice.replace(/\.slice$/, '');
	const dash = stem.lastIndexOf('-');
	return dash === -1 ? '-.slice' : `${stem.slice(0, dash)}.slice`;
}

describe('the names', () => {
	test('a museum has one slice under the root and one inside it, whatever dashes its name holds', () => {
		for (const instance of ['museo', 'ab', 'ab-runs', 'a-b-c', 'ab--c']) {
			const names = agentSliceNames(instance);
			expect(names).toEqual(sliceNamesOf(instance));
			expect({ instance, machine: parentOf(names.machine), runs: parentOf(names.runs) }).toEqual({
				instance,
				machine: '-.slice',
				runs: names.machine,
			});
		}
	});

	test("no museum's slice is another's, or inside another's", () => {
		const instances = ['ab', 'ab-runs', 'ab-c', 'a-bc', 'abc', 'ab-agent', 'a-b', 'a--b'];
		const all = instances.flatMap((instance) => Object.values(agentSliceNames(instance)));
		expect(new Set(all).size).toBe(all.length);
		for (const instance of instances) {
			const own = agentSliceNames(instance);
			const inside = all.filter((name) => parentOf(name) === own.machine);
			expect({ instance, inside }).toEqual({ instance, inside: [own.runs] });
		}
	});

	test('a name outside the instance grammar is refused', () => {
		for (const bad of ['a_b', 'A', '', 'a/b', 'a.slice'])
			expect(() => agentSliceNames(bad)).toThrow(/not an instance name/);
	});
});

describe('what root renders', () => {
	const museo = (): GateInstance => gateInstance('mu-seo', SITES);

	test('every run of every site, whatever its door, is in the runs slice', async () => {
		const gate = museo();
		const files = await renderAgentUnits(gate, 255);
		for (const [, k] of gate.identities) {
			for (const door of DOORS) {
				const { template } = await unitNamesFor(gate.layout.agentUnitPrefix, k, door);
				expect({
					template,
					slice: unitValues(files.get(template)!.body, 'Slice', 'Service'),
				}).toEqual({ template, slice: ['dedalo_site_agents_mu_seo-runs.slice'] });
			}
		}
	});

	test('room for two builds and one turn at their own caps, and at most half of the machine', async () => {
		const files = await renderAgentUnits(museo(), 255);
		const values = (name: string, key: string) =>
			unitValues(files.get(name)?.body ?? '', key, 'Slice');
		expect({ builds: MAX_RUNNING_BUILDS, perRun: AGENT_RUN_CAPS.memoryMax }).toEqual({
			builds: 2,
			perRun: '2G',
		});
		expect(values('dedalo_site_agents_mu_seo-runs.slice', 'MemoryMax')).toEqual(['6G']);
		expect(values('dedalo_site_agents_mu_seo-runs.slice', 'CPUQuota')).toEqual(['600%']);
		expect(values('dedalo_site_agents_mu_seo.slice', 'MemoryMax')).toEqual(['50%']);
		expect(values('dedalo_site_agents_mu_seo.slice', 'CPUWeight')).toEqual(['50']);
		// On the outer slice: it holds for everything inside, so memory at its limit is not moved to swap.
		expect(values('dedalo_site_agents_mu_seo.slice', 'MemorySwapMax')).toEqual(['0']);
	});

	test('the per-run caps stay on every unit, and the daemon is in no slice of ours', async () => {
		const gate = museo();
		for (const file of (await renderAgentUnits(gate, 255)).values()) {
			if (file.name.endsWith('.service'))
				expect(unitValues(file.body, 'MemoryMax', 'Service')).toEqual(['2G']);
		}
		const daemon = renderAll(gate.layout, gate.manifest, {
			agentIdentities: gate.identities,
			systemdVersion: 255,
		}).find((a) => a.path === gate.layout.unitPath);
		expect(unitValues(daemon!.body, 'Slice', 'Service')).toEqual([]);
	});

	test("the slices are root's files, beside the units", async () => {
		const gate = museo();
		const slices = [...(await renderAgentUnits(gate, 255)).values()].filter((file) =>
			file.name.endsWith('.slice'),
		);
		expect(slices.map((file) => file.name).sort()).toEqual(
			Object.values(agentSliceNames('mu-seo')).sort(),
		);
		for (const file of slices) {
			expect({
				dir: dirname(file.path),
				owner: file.owner,
				group: file.group,
				mode: file.mode,
			}).toEqual({ dir: gate.layout.unitDir, owner: 'root', group: 'root', mode: 0o644 });
		}
	});

	test('the daemon may do nothing to a slice: the rule answers for its runs only', async () => {
		const gate = museo();
		const ask = await loadRule(await renderAgentRule(gate));
		const user = gate.layout.identity.user;
		const run = `${(await unitNamesFor(gate.layout.agentUnitPrefix, 1, 'build')).template.replace('@.service', '@1-2-3.service')}`;
		expect(ask({ user, unit: run, verb: 'stop' })).toBe('YES'); // control: the rule grants something
		for (const unit of Object.values(agentSliceNames('mu-seo'))) {
			for (const verb of ['start', 'stop', 'kill', 'set-property', 'restart', 'freeze']) {
				expect({ unit, verb, answer: ask({ user, unit, verb }) }).toEqual({
					unit,
					verb,
					answer: 'NOT_HANDLED',
				});
			}
		}
	});
});

describe('the daemon starts no run without the shared limit', () => {
	/** One site's build door as a conforming host answers it, with `edit` applied to what PID 1 says. */
	async function hostWithShows(
		edit: (shows: Map<string, string>, names: { machine: string; runs: string }) => void,
	) {
		const host = await lead1bPolicy({ identities: new Map([['alpha', 1]]), version: 255 });
		plantShow(host, 1, 'build', conformingShow(host, workspacePath('alpha'), 1, 'build', 255));
		edit(host.standIn.showFixtures, sliceNamesOf(host.facts.instance));
		return host.policy as never;
	}

	test('control: a host as provisioned is accepted', async () => {
		expect(await conformance(1, 'build', await hostWithShows(() => {}))).toEqual({ warnings: [] });
	});

	const refusals: Readonly<
		Record<string, (shows: Map<string, string>, names: { machine: string; runs: string }) => void>
	> = {
		// What PID 1 answers for a slice it has no file for: an instance provisioned before the slices.
		'the museum slice has no file': (shows, names) =>
			shows.set(names.machine, 'MemoryMax=infinity\nMemorySwapMax=infinity\nCPUWeight=[not set]'),
		'the runs slice has no file': (shows, names) =>
			shows.set(names.runs, 'MemoryMax=infinity\nCPUQuotaPerSecUSec=infinity'),
		'the museum slice lets its runs swap': (shows, names) =>
			shows.set(
				names.machine,
				shows.get(names.machine)!.replace('MemorySwapMax=0', 'MemorySwapMax=infinity'),
			),
		'the runs slice allows more memory': (shows, names) =>
			shows.set(
				names.runs,
				shows.get(names.runs)!.replace(/MemoryMax=\d+/, 'MemoryMax=99999999999'),
			),
		'the runs slice allows more CPU': (shows, names) =>
			shows.set(names.runs, shows.get(names.runs)!.replace(/USec=.*/, 'USec=60s')),
		'the museum slice weighs as much as the database': (shows, names) =>
			shows.set(names.machine, shows.get(names.machine)!.replace('=50', '=100')),
		'PID 1 does not answer for a slice': (shows, names) => void shows.delete(names.runs),
	};
	for (const [what, edit] of Object.entries(refusals)) {
		test(`refused, and it says to re-run provision apply: ${what}`, async () => {
			const policy = await hostWithShows(edit);
			const refused = await caught(() => conformance(1, 'build', policy));
			expect({ what, code: hasConfinementCode(refused, 'unit_nonconformant') }).toEqual({
				what,
				code: true,
			});
			expect(String((refused as Error).message)).toContain('provision apply');
			expect(String((refused as Error).message)).toContain('.slice');
		});
	}

	test('refused: a unit still in the slice systemd gives it by default (provisioned before)', async () => {
		const host = await lead1bPolicy({ identities: new Map([['alpha', 1]]), version: 255 });
		const shown = conformingShow(host, workspacePath('alpha'), 1, 'build', 255);
		for (const service of [
			shown.service.replace(/^Slice=.*$/m, 'Slice=system-dedalo.slice'),
			shown.service.replace(/^Slice=.*\n?/m, ''),
		]) {
			plantShow(host, 1, 'build', { ...shown, service });
			const refused = await caught(() => conformance(1, 'build', host.policy as never));
			expect(String((refused as Error)?.message)).toMatch(/Slice.*provision apply/s);
		}
	});

	test('the conforming answers are the rendered numbers', async () => {
		const host = await lead1bPolicy({ identities: new Map([['alpha', 1]]), version: 255 });
		expect([...conformingSlices(host).keys()]).toEqual(
			Object.values(agentSliceNames(host.facts.instance)),
		);
	});
});

describe('removing a museum', () => {
	test('its slices are stopped after its runs and before their files go; no other museum is named', () => {
		const gate = gateInstance('ab', SITES);
		const layout: InstanceLayout = gate.layout;
		const artifacts = renderAll(layout, gate.manifest, {
			agentIdentities: gate.identities,
			systemdVersion: 255,
		});
		const bodies = new Map(artifacts.map((artifact) => [artifact.path, artifact.body]));
		const host = observeForRemoval(layout, artifacts, {
			stat: () => null,
			readLink: () => null,
			readDir: () => null,
			readInstanceMarker: () => null,
			readFile: (path: string) => bodies.get(path) ?? null,
		} as never);
		const steps: readonly RemovalStep[] = removalPlan(layout, artifacts, host, new Date(0));
		const at = (find: (step: RemovalStep) => boolean) => steps.findIndex(find);
		const names = agentSliceNames('ab');
		const stopRuns = at(
			(step) =>
				step.kind === 'exec' &&
				step.argv[1] === 'stop' &&
				step.argv.some((arg) => arg.includes('@*')),
		);
		const stopSlices = at(
			(step) =>
				step.kind === 'exec' &&
				step.argv[1] === 'stop' &&
				step.argv.some((arg) => arg.endsWith('.slice')),
		);
		const unlinked = Object.values(names).map((name) =>
			at((step) => step.kind === 'unlink' && basename(step.path) === name),
		);
		expect({
			runs: stopRuns >= 0,
			afterRuns: stopSlices > stopRuns,
			unlinkedAfter: unlinked.every((index) => index > stopSlices),
		}).toEqual({ runs: true, afterRuns: true, unlinkedAfter: true });
		const step = steps[stopSlices] as Extract<RemovalStep, { kind: 'exec' }>;
		expect(step.argv).toEqual(['systemctl', 'stop', names.runs, names.machine]);
		expect(step.onFailure).toBe('tolerate');
	});
});

describe('the live probe measures what is rendered', () => {
	test('P11 loads the directives of both slices, and those of no other', () => {
		const probe = readFileSync(
			join(import.meta.dir, '..', 'deploy', 'probes', 'lead1b_pid1_probe.sh'),
			'utf8',
		);
		const body = (file: string) =>
			probe
				.split(`cat > /etc/systemd/system/${file} <<EOF\n[Slice]\n`)[1]
				?.split('\nEOF\n')[0]
				?.split('\n');
		const rendered = agentSliceDirectives(AGENT_RUN_CAPS);
		expect(body('${P}_a_b.slice')).toEqual([...rendered.machine]);
		expect(body('${P}_a_b-runs.slice')).toEqual([...rendered.runs]);
	});
});
