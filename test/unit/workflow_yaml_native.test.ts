/**
 * test/helpers/workflow_yaml.ts — the ONE reader the CI trust rules stand on (RCZ-297).
 *
 * Every rule of the shape "no workflow does X" passes over what its reader cannot see, so
 * this gate holds the reader itself: every YAML spelling GitHub honours reads the same, and
 * what cannot be read throws. That each RULE sees them is planted in ci_workflow_tripwire,
 * on both secret-bearing workflows.
 */

import { describe, expect, test } from 'bun:test';
import {
	jobEnvironment,
	parseWorkflow,
	runnerLabels,
	valuesOfKey,
	workflowJobs,
	workflowTriggers,
} from '../helpers/workflow_yaml.ts';

const job = (body: string): string => `on: push\njobs:\n  a:\n    ${body}\n`;

describe('workflow_yaml — one reading for every spelling', () => {
	test('triggers: block, quoted, spaced, four-space, flow mapping, list, scalar', () => {
		for (const on of [
			'on:\n  push:\n  workflow_run:',
			'on:\n  "push":\n  \'workflow_run\':',
			'on:\n  push :\n  workflow_run : {workflows: [x]}',
			'"on":\n    push:\n    workflow_run:\n        workflows: [x]',
			'on: {push: , workflow_run: {workflows: [x]}}',
			'on: [push, workflow_run]',
			'on:\n- push\n- workflow_run # last',
		])
			expect(workflowTriggers(`${on}\njobs: {}\n`), on).toEqual(['push', 'workflow_run']);
		expect(workflowTriggers('on: workflow_run\n')).toEqual(['workflow_run']);
	});

	test('what cannot be read throws, never reads as "no trigger" / "no job"', () => {
		for (const src of [
			'jobs: {}\n',
			'on:\njobs: {}\n',
			'on: []\n',
			'on: [1]\n',
			'on: {}\n',
			'- a\n',
		])
			expect(() => workflowTriggers(src), src).toThrow('workflow_yaml');
		expect(() => workflowTriggers('on: [\n')).toThrow();
		expect(() => workflowJobs('on: push\n')).toThrow('`jobs` is not a mapping');
		expect(() => workflowJobs('on: push\njobs:\n  a: x\n')).toThrow("job 'a'");
	});

	test('jobs, environments, runners and nested values', () => {
		expect([
			...workflowJobs('on: push\njobs:\n  "a": # c\n    x: 1\n  b: {y: 2}\n').keys(),
		]).toEqual(['a', 'b']);
		const environmentOf = (body: string) =>
			[...workflowJobs(job(body)).values()].map(jobEnvironment);
		expect(environmentOf('environment: live')).toEqual(['live']);
		expect(environmentOf('environment: {name: live, url: u}')).toEqual(['live']);
		expect(environmentOf('x: 1')).toEqual([null]);
		expect(runnerLabels(job('runs-on: [self-hosted, linux]'))).toEqual(['self-hosted', 'linux']);
		expect(
			runnerLabels(
				job('runs-on: ${{ matrix.r }}\n    strategy: {matrix: {r: [x], include: [{r: y, z: w}]}}'),
			),
		).toEqual(['x', 'y']);
		expect(runnerLabels(job('runs-on: ${{ vars.R }}'))).toEqual(['${{ vars.R }}']);
		expect(
			valuesOfKey(
				parseWorkflow(job('steps: [{uses: a@b}, {"uses": c@d, with: {uses: e}}]')),
				'uses',
			),
		).toEqual(['a@b', 'c@d', 'e']);
	});
});
