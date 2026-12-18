// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/
'use strict';

/**
 * TEST_TOOL_IDENTIFY_CLUSTERS
 * The clusters panel while a promotion writes (RCZ-259): the REAL panel, driven
 * by its buttons. Only the tool's server calls are answered here; attach_members
 * is held open, which is what a 30-record run is.
 */

import { build_clusters_panel } from '../../../tools/tool_identify/js/render_tool_identify_clusters.js';

const member = (section_id) => ({ section_tipo: 'test3', section_id });
const TYPE = { section_tipo: 'test3', section_id: 9 };

const wait_for = async (check, what) => {
	for (let i = 0; i < 200; i++) {
		const found = check();
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
};

/** The panel over `groups` groups; every attach run waits in `runs` until settled. */
const situation = async (groups) => {
	const runs = [];
	const self = {
		cluster_cap: 200,
		grouped: 0,
		get_tool_label: () => null,
		open_record: () => {},
		resolve_labels: async () => ({}),
		cluster: async () => {
			self.grouped++;
			self.clusters = {
				clusters: Array.from({ length: groups }, (_, i) => ({
					id: `c${i}`,
					members: [member(i * 2 + 1), member(i * 2 + 2)],
				})),
				singletons: [],
			};
			return true;
		},
		resolve_type_link: async () => ({
			type_section: { section_tipo: 'test3' },
			links: [{ component_tipo: 'test80', writable: true }],
			existing_types: [{ ...TYPE, member_count: 1 }],
		}),
		attach_members: ({ members, on_progress }) =>
			new Promise((resolve) => {
				runs.push((status) => {
					const outcomes = members.map((el) => ({ ...el, status, detail: 'zz reason' }));
					outcomes.forEach((outcome, i) => {
						on_progress(i + 1, outcomes.length, outcome);
					});
					resolve(outcomes);
				});
			}),
	};
	const container = document.createElement('div');
	container.className = 'identify_clusters';
	document.body.appendChild(container);
	build_clusters_panel(self, container);

	const group_button = container.querySelector('.identify_cluster_run');
	const block = (i) => container.querySelectorAll('.identify_promote')[i];
	group_button.click();
	await wait_for(() => block(groups - 1), 'the groups');

	/** Presses through promote → review → confirm of group `i`. */
	const promote = async (i) => {
		const expected = runs.length + 1;
		block(i).querySelector('.identify_promote_button').click();
		(await wait_for(() => block(i).querySelector('.identify_promote_review'), 'the form')).click();
		block(i).querySelector('.identify_promote_confirm').click();
		await wait_for(() => runs.length === expected, 'the run');
	};
	return { self, container, group_button, block, runs, promote };
};

describe('TOOL_IDENTIFY clusters: a run keeps the place it reports into (RCZ-259)', function () {
	this.timeout(10000);

	it('"Group these records" is off during the run and its retry, and the failures stay on screen', async () => {
		const s = await situation(1);
		try {
			await s.promote(0);
			assert.isTrue(s.group_button.disabled, 'off while the run writes');
			s.group_button.click();
			assert.equal(s.self.grouped, 1, 'the press does nothing');

			s.runs[0]('failed');
			const retry = await wait_for(
				() => s.container.querySelector('.identify_promote_retry'),
				'the retry',
			);
			assert.equal(s.container.querySelectorAll('.identify_promote_result.failed').length, 2);
			assert.isFalse(s.group_button.disabled, 'back on after the run');

			retry.click();
			await wait_for(() => s.runs.length === 2, 'the retry run');
			assert.isTrue(s.group_button.disabled, 'a retry is a run');
			s.runs[1]('attached');
			await wait_for(() => !s.group_button.disabled, 'the end of the retry');
			s.group_button.click();
			await wait_for(() => s.self.grouped === 2, 'a new grouping');
		} finally {
			s.container.remove();
		}
	});

	it('the block being written takes no input; the other group does', async () => {
		const s = await situation(2);
		const locked = () => {
			const controls = [...s.block(0).querySelectorAll('button, input')];
			assert.isAbove(controls.length, 4);
			assert.deepEqual(
				controls.filter((el) => !el.disabled).map((el) => el.className),
				[],
			);
			s.block(0).querySelector('.identify_promote_button').click();
			s.block(0).querySelector('.identify_promote_review').click();
		};
		try {
			await s.promote(0);
			locked();
			assert.equal(s.runs.length, 1);
			assert.isFalse(s.block(1).querySelector('.identify_promote_button').disabled);
			s.runs[0]('failed');
			const retry = await wait_for(
				() => s.block(0).querySelector('.identify_promote_retry'),
				'the report, where it was written',
			);
			retry.click();
			await wait_for(() => s.runs.length === 2, 'the retry run');
			locked();
			s.runs[1]('attached');
			await wait_for(
				() => s.block(0).querySelector('.identify_promote_result.attached'),
				'its report',
			);
		} finally {
			s.container.remove();
		}
	});

	it('with two groups being written it comes back only after the last', async () => {
		const s = await situation(2);
		try {
			await s.promote(0);
			await s.promote(1);
			s.runs[0]('attached');
			await wait_for(
				() => s.block(0).querySelector('.identify_promote_open_type'),
				'the first report',
			);
			assert.isTrue(s.group_button.disabled, 'the second run is still writing');
			s.runs[1]('attached');
			await wait_for(() => !s.group_button.disabled, 'the last run');
		} finally {
			s.container.remove();
		}
	});
});

// @license-end
