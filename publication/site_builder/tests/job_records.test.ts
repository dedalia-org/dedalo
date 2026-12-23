/**
 * A job's end is told once it has SETTLED (its site free again), not when its record is written: a
 * caller that acted on "it ended" in between was refused as busy (seen in CI, 2026-12-23: a finished
 * publish whose site still said 'site_publishing').
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { JobRecords } from '../src/build/job_records';
import { createSite } from '../src/sites/workspace';
import { provisionSite, resetInstance } from './fixtures/instance';

beforeEach(resetInstance);
afterEach(resetInstance);

async function makeSite(): Promise<void> {
	const { domain } = await provisionSite('jobs');
	await createSite({
		slug: 'jobs',
		name: 'Jobs',
		domain,
		actor: { user_id: 5, username: 'publisher' },
	});
}

const ENDED = { outcome: 'success', release: 'r1', error: null } as const;

test('a job whose end is written still reads as running until it settles', async () => {
	await makeSite();
	const jobs = new JobRecords('publishes', 'interrupted');
	const record = await jobs.begin('jobs', 'job-1');
	expect(await jobs.read('jobs', 'job-1')).toMatchObject({ outcome: 'running' });

	await jobs.finish('jobs', record, ENDED);
	expect(await jobs.read('jobs', 'job-1')).toMatchObject({
		outcome: 'running',
		finished_at: null,
		release: null,
	});

	jobs.settled('job-1');
	expect(await jobs.read('jobs', 'job-1')).toMatchObject(ENDED);
});

test('a running record with no job behind it reads as interrupted', async () => {
	await makeSite();
	await new JobRecords('publishes', 'interrupted').begin('jobs', 'job-1');
	const restarted = new JobRecords('publishes', 'interrupted');
	expect(await restarted.read('jobs', 'job-1')).toMatchObject({
		outcome: 'failed',
		error: 'interrupted',
	});
});
