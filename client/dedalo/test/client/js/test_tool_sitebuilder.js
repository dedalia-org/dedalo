// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_TOOL_SITEBUILDER
 * THE STREAM DOOR, CLIENT HALF (WIRE-MAP, WC-2026-10-11-site-builder-turn-error-frames).
 *
 * A turn's relayed error record carries the ONE converter's body (`body.error`: code, label_key,
 * message, retryable) and no daemon prose; `render_event('error')` renders the code's text
 * (`error_text(body.error)`) — never `body.message`, which the relayed frames no longer carry
 * (a revert prints "✖ undefined" for every turn error). An agent that exited non-zero adds its
 * own words (`agent_output`) as their own `sb_agent_output` line, never as the error.
 *
 * The controller is driven on a bare chat log: render_event and append_line need nothing else.
 */

import { ApiError, is_api_error } from '../../../core/common/js/api_error.js';
import { resolve_error_policy } from '../../../core/common/js/error_policy.js';
import { error_text } from '../../../core/common/js/render_api_error.js';
import { builder_stream } from '../../../tools/tool_sitebuilder/js/builder_stream.js';
import { render_tool_sitebuilder } from '../../../tools/tool_sitebuilder/js/render_tool_sitebuilder.js';
import { sitebuilder_controller } from '../../../tools/tool_sitebuilder/js/sitebuilder_controller.js';

describe('TOOL_SITEBUILDER CLIENT TEST', () => {
	/** A controller over a detached chat log, and the lines it rendered. */
	const controller = () => {
		const self = Object.create(sitebuilder_controller.prototype);
		self.chat_log = document.createElement('div');
		const lines = () =>
			[...self.chat_log.children].map((node) => ({
				cls: [...node.classList].filter((name) => name !== 'sb_line').join(' '),
				text: node.textContent,
			}));
		return { self, lines };
	};

	/** The converter's body as the relay sends it (toErrorBody's keys). */
	const converted = (code) => ({
		code,
		category: 'unavailable',
		label_key: code.replace('.', '_'),
		message: 'ZZ the registry message of ' + code,
		retryable: true,
	});

	/**
	 * A PUBLISH NAMES WHAT WAS PREVIEWED. Sites are shared: somebody else's build moves the draft
	 * while this preview stays open, and what goes live must be what this publisher saw.
	 */
	it('publish sends the previewed release, and a changed draft is loaded for review', async () => {
		const { self } = controller();
		const sent = [];
		let reloaded = 0;
		self.selected = 'zz-site';
		self.report = () => {};
		self.toast = () => {};
		self.load_preview = async () => {
			reloaded++;
		};
		self.request = async (action, options) => {
			sent.push({ action, options });
			return { ok: false, error: new ApiError({ code: 'site_builder.preview_changed' }) };
		};
		const native_confirm = window.confirm;
		let asked = '';
		window.confirm = (text) => {
			asked = text;
			return true;
		};
		try {
			await self.publish({
				release: 'r1',
				url: 'https://pre.zz.example/',
				production_url: 'https://zz.example/',
			});
		} finally {
			window.confirm = native_confirm;
		}
		assert.deepEqual(sent, [
			{ action: 'publish', options: { slug: 'zz-site', release: 'r1', confirm: true } },
		]);
		assert.include(asked, 'https://zz.example/', 'the dialog names the PUBLIC address');
		assert.notInclude(asked, 'pre.zz.example');
		assert.equal(reloaded, 1);
	});

	it('render_event is wired on the controller prototype', () => {
		assert.equal(typeof sitebuilder_controller.prototype.render_event, 'function');
	});

	it('an error record renders error_text(body.error) — the code’s text, never body.message', () => {
		const { self, lines } = controller();
		const error = converted('site_builder.turn_timeout');
		self.render_event({ type: 'error', error });
		const rendered = lines();
		assert.deepEqual(rendered, [{ cls: 'sb_error', text: '✖ ' + error_text(error) }]);
		assert.notInclude(
			rendered[0].text,
			'undefined',
			'the relayed frame carries no message: a body.message read prints undefined',
		);
		assert.isAbove(error_text(error).length, 0);
	});

	it('a daemon message that rides along is never what renders (the code is the message)', () => {
		const { self, lines } = controller();
		const error = converted('site_builder.failed');
		self.render_event({ type: 'error', error, message: 'ZZ_DAEMON_PROSE_c41 /srv/secret' });
		assert.notInclude(lines()[0].text, 'ZZ_DAEMON_PROSE');
	});

	it('agent_output renders as its OWN sb_agent_output line; an error without it renders one line', () => {
		const { self, lines } = controller();
		const error = converted('site_builder.agent_failed');
		self.render_event({ type: 'error', error, agent_output: 'ZZ the agent said this on stderr' });
		assert.deepEqual(lines(), [
			{ cls: 'sb_error', text: '✖ ' + error_text(error) },
			{ cls: 'sb_agent_output', text: 'ZZ the agent said this on stderr' },
		]);
		const bare = controller();
		bare.self.render_event({ type: 'error', error });
		assert.equal(bare.lines().length, 1);
	});
});

/**
 * THE CONTROLLER ACROSS SITES AND TURNS. Every answer belongs to the site it was asked for: the
 * user selects another site while requests are on their way. `request` is a stub whose answers the
 * test releases by hand; the session stream is served by a stubbed `fetch`.
 */
describe('TOOL_SITEBUILDER controller — sites, turns and builds', () => {
	const ok = (data) => ({ ok: true, request_id: 'zz', data });
	const refused = (code, extra = {}) => ({ ok: false, error: new ApiError({ code, ...extra }) });
	const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

	/** A controller over detached panes. `answer(action, options)` gives each request's answer. */
	const workspace = (answer) => {
		const nodes = Object.fromEntries(
			['root', 'sites', 'chat', 'preview'].map((name) => [name, document.createElement('div')]),
		);
		const self = new sitebuilder_controller({ get_tool_label: () => null }, nodes);
		const sent = [];
		const reported = [];
		self.can_publish = true;
		self.report = (res) => reported.push(res.error.code);
		self.request = (action, options) => {
			sent.push({ action, options });
			return Promise.resolve(answer(action, options));
		};
		return { self, nodes, sent, reported };
	};
	const quiet = (action) => (action === 'preview' ? ok({ url: 'about:blank' }) : ok({ data: [] }));

	/** Run `fn` with the browser's confirm answering `answers` in turn; the texts it asked. */
	const with_confirm = async (answers, fn) => {
		const native_confirm = window.confirm;
		const asked = [];
		window.confirm = (text) => {
			asked.push(text);
			return answers.shift() === true;
		};
		try {
			await fn();
		} finally {
			window.confirm = native_confirm;
		}
		return asked;
	};

	/** Run `fn` with fetch answering each session_stream from `events` after its cursor. */
	const with_stream = async (events, fn) => {
		const original = window.fetch;
		const cursors = [];
		window.fetch = async (url, init) => {
			const { options } = JSON.parse(init.body);
			cursors.push(options.after);
			const body = events
				.filter((stored) => stored.seq > options.after)
				.map((stored) => 'id: ' + stored.seq + '\ndata: ' + JSON.stringify(stored) + '\n\n')
				.join('');
			return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
		};
		try {
			await fn(cursors);
		} finally {
			window.fetch = original;
		}
	};
	const line = (seq, text) => ({ seq, ts: 't', body: { type: 'tool', summary: text } });
	const count = (self, text) => self.chat_log.textContent.split(text).length - 1;

	it('a follow-up shows only its own turn: the first is not printed again (RDA-287)', async () => {
		const events = [line(1, 'zz_first')];
		await with_stream(events, async (cursors) => {
			const { self } = workspace((action) =>
				action === 'session_start' ? ok({ session_id: 'zz-s1' }) : quiet(action),
			);
			await self.select_site('zz-a');
			self.prompt_input.value = 'one';
			await self.send();
			await tick();
			events.push(line(2, 'zz_second'));
			self.prompt_input.value = 'two';
			await self.send();
			await tick();
			assert.deepEqual(cursors, [-1, 1]);
			assert.equal(count(self, 'zz_first'), 1);
			assert.equal(count(self, 'zz_second'), 1);
		});
	});

	it('a late session answer of the site left is not bound to the site selected now (RDA-329)', async () => {
		let release;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		await with_stream([], async (cursors) => {
			const { self, sent } = workspace((action) =>
				action === 'session_start' ? held : quiet(action),
			);
			await self.select_site('zz-a');
			self.prompt_input.value = 'for A';
			const sending = self.send();
			await self.select_site('zz-b');
			release(ok({ session_id: 'zz-of-a' }));
			await sending;
			assert.equal(self.session_id, null, 'B has no session');
			assert.equal(cursors.length, 0, 'A is not streamed into B');
			assert.isFalse(sent.some(({ action }) => action === 'session_message'));
		});
	});

	it('a late preview of the site left does not replace the one selected, and Publish names its own site', async () => {
		let release;
		const held = new Promise((resolve) => {
			release = resolve;
		});
		const { self, nodes } = workspace((action, { slug }) => {
			if (action !== 'preview') return quiet(action);
			return slug === 'zz-a' ? held : ok({ url: 'about:blank#b', release: 'rb' });
		});
		const first = self.select_site('zz-a');
		await self.select_site('zz-b');
		const published = [];
		self.publish = (preview, slug) => published.push([slug, preview.release]);
		release(ok({ url: 'about:blank#a', release: 'ra' }));
		await first;
		assert.include(nodes.preview.querySelector('.sb_preview_bar a').href, '#b');
		nodes.preview.querySelector('.sb_publish').click();
		assert.deepEqual(published, [['zz-b', 'rb']]);
	});

	it('a running agent is joined on selection, and a refused stop keeps Stop available (RDA-330)', async () => {
		let stop = refused('site_builder.unreachable');
		const { self, reported } = workspace((action) => {
			if (action === 'session_history') {
				return ok({
					data: [
						{ session_id: 'zz-old', state: 'idle' },
						{ session_id: 'zz-run', state: 'running' },
					],
				});
			}
			return action === 'session_stop' ? stop : quiet(action);
		});
		const original = window.fetch;
		window.fetch = () => new Promise(() => {}); // a stream that stays open
		try {
			await self.select_site('zz-a');
			assert.equal(self.session_id, 'zz-run');
			assert.isFalse(self.stop_btn.disabled);
			await self.stop();
			assert.deepEqual(reported, ['site_builder.unreachable']);
			assert.isFalse(self.stop_btn.disabled, 'the agent still runs');
			stop = refused('site_builder.not_running');
			await self.stop();
			assert.equal(reported.length, 1, 'nothing left to stop is not a failure');
			assert.isTrue(self.stop_btn.disabled);
		} finally {
			window.fetch = original;
		}
	});

	it('the next message continues this user’s newest conversation, never another user’s (RDA-577)', async () => {
		const idle = [
			{ session_id: 'zz-theirs', state: 'idle', own: false },
			{ session_id: 'zz-mine', state: 'idle', own: true },
			{ session_id: 'zz-older', state: 'idle', own: true },
		];
		await with_stream(
			[{ seq: 1, body: { type: 'turn_start', turn: 1, prompt: 'zz_asked' } }],
			async () => {
				const { self, sent } = workspace((action) =>
					action === 'session_history' ? ok({ data: idle, other_running: true }) : quiet(action),
				);
				await self.select_site('zz-a');
				await tick();
				assert.equal(self.session_id, 'zz-mine');
				assert.isTrue(self.stop_btn.disabled, 'nothing runs');
				assert.equal(count(self, 'zz_asked'), 1, 'a conversation read again shows what was asked');
				assert.equal(self.chat_log.querySelectorAll('.sb_notice').length, 1, 'the site is busy');
				self.prompt_input.value = 'go on';
				await self.send();
				assert.deepEqual(sent.at(-1), {
					action: 'session_message',
					options: { session_id: 'zz-mine', message: 'go on' },
				});
				self.new_conversation();
				self.prompt_input.value = 'afresh';
				await self.send();
				assert.equal(sent.at(-1).action, 'session_start');
			},
		);
	});

	it('an administrator watches and stops another user’s turn, and does not write into it', async () => {
		const theirs = [{ session_id: 'zz-theirs', state: 'running', own: false }];
		await with_stream([], async () => {
			const { self, sent } = workspace((action) =>
				action === 'session_history' ? ok({ data: theirs, other_running: false }) : quiet(action),
			);
			await self.select_site('zz-a');
			assert.equal(self.session_id, 'zz-theirs');
			self.prompt_input.value = 'mine';
			await self.send();
			assert.isTrue(sent.some(({ action }) => action === 'session_start'));
			assert.isFalse(sent.some(({ action }) => action === 'session_message'));
		});
	});

	it('a start with no answer is looked for: the agent it may have started is joined (RDA-442)', async () => {
		let history = [];
		await with_stream([], async () => {
			const { self, reported } = workspace((action) => {
				if (action === 'session_history') return ok({ data: history });
				if (action !== 'session_start') return quiet(action);
				history = [{ session_id: 'zz-late', state: 'running', own: true }];
				return refused('site_builder.outcome_unknown');
			});
			await self.select_site('zz-a');
			self.prompt_input.value = 'slow';
			await self.send();
			assert.deepEqual(reported, ['site_builder.outcome_unknown']);
			assert.equal(self.session_id, 'zz-late');
		});
	});

	it('a follow-up with no answer is looked for too: its turn is watched and stoppable (RDA-716)', async () => {
		const events = [line(1, 'zz_first')];
		const history = [{ session_id: 'zz-s1', state: 'idle', own: true }];
		await with_stream(events, async (cursors) => {
			const { self } = workspace((action) => {
				if (action === 'session_history') return ok({ data: history });
				if (action !== 'session_message') return quiet(action);
				history[0].state = 'running';
				return refused('site_builder.outcome_unknown');
			});
			await self.select_site('zz-a');
			await tick();
			assert.isTrue(self.stop_btn.disabled);
			window.fetch = (url, init) => {
				cursors.push(JSON.parse(init.body).options.after);
				return new Promise(() => {}); // the turn goes on
			};
			self.prompt_input.value = 'slow';
			await self.send();
			assert.deepEqual(cursors, [-1, 1], 'followed after the last event on screen');
			assert.isFalse(self.stop_btn.disabled, 'the agent it started can be stopped');
			assert.equal(count(self, 'zz_first'), 1);
			self.abort_stream();
		});
	});

	it('a stream that breaks leaves Stop available, clean close included (RDA-693)', async () => {
		const running = [{ session_id: 'zz-run', state: 'running', own: true }];
		for (const code of ['site_builder.stream_lost', 'site_builder.replay_failed']) {
			const original = window.fetch;
			window.fetch = async () =>
				new Response('event: error\ndata: ' + JSON.stringify({ code }) + '\n\n', {
					status: 200,
					headers: { 'Content-Type': 'text/event-stream' },
				});
			try {
				const { self } = workspace((action) =>
					action === 'session_history' ? ok({ data: running }) : quiet(action),
				);
				const shown = [];
				self.show_error = (error) => shown.push(error.code);
				await self.select_site('zz-a');
				await tick();
				assert.equal(shown.length, 1, code);
				assert.isFalse(self.stop_btn.disabled, code + ': the agent may still run');
			} finally {
				window.fetch = original;
			}
		}
	});

	it('the first prompt is drawn once after leaving for an empty site and coming back (RDA-762)', async () => {
		let history = [];
		const events = [{ seq: 1, ts: 't', body: { type: 'turn_start', turn: 1, prompt: 'zz_mine' } }];
		await with_stream(events, async () => {
			const { self } = workspace((action, { slug }) => {
				if (action === 'session_history') return ok({ data: slug === 'zz-a' ? history : [] });
				return action === 'session_start' ? new Promise(() => {}) : quiet(action);
			});
			await self.select_site('zz-a');
			self.prompt_input.value = 'zz_mine';
			self.send();
			history = [{ session_id: 'zz-s1', state: 'running', own: true }];
			await self.select_site('zz-b');
			await self.select_site('zz-a');
			await tick();
			assert.equal(count(self, 'zz_mine'), 1);
		});
	});

	it('a publish is followed to its end, and production shown after it (RDA-442/543)', async () => {
		const outcomes = [
			ok({ outcome: 'running' }),
			ok({ outcome: 'success', url: 'https://zz.example/' }),
		];
		let current = null;
		const { self, nodes, sent } = workspace((action) => {
			if (action === 'publish') return ok({ publish_id: 'zz-p' });
			if (action === 'get_publish') {
				const answer = outcomes.shift();
				if (outcomes.length === 0) current = 'r2';
				return answer;
			}
			return action === 'releases'
				? ok({ releases: ['r2', 'r1'], current, url: 'https://zz.example/' })
				: quiet(action);
		});
		await self.select_site('zz-a');
		assert.isNull(nodes.preview.querySelector('.sb_rollback'), 'nothing is public yet');
		const native_timeout = window.setTimeout;
		const later = [];
		window.setTimeout = (fn) => later.push(fn);
		try {
			await with_confirm([true], () => self.publish({ release: 'r2' }, 'zz-a'));
			for (let i = 0; i < 20; i++) {
				later.shift()?.();
				await Promise.resolve();
			}
		} finally {
			window.setTimeout = native_timeout;
		}
		await tick();
		assert.equal(sent.filter(({ action }) => action === 'get_publish').length, 2);
		assert.include(self.chat_log.textContent, 'https://zz.example/');
		assert.include(nodes.preview.querySelector('.sb_production_state').textContent, 'r2');
		// the earlier release can be brought back, by name
		const asked = await with_confirm([true], async () => {
			nodes.preview.querySelector('.sb_rollback button').click();
			await tick();
		});
		assert.include(asked[0], 'r1');
		assert.deepEqual(sent.find(({ action }) => action === 'rollback').options, {
			slug: 'zz-a',
			release: 'r1',
			confirm: true,
		});
	});

	/**
	 * ONE PLACE. Every failed request is heard by the page's own listener too, which acts on the
	 * same policy row: `silent` there, because the conversation is where the failure is written.
	 */
	it('a failure is written once, in the conversation, with or without a site open', async () => {
		assert.equal(resolve_error_policy('site_builder.outcome_unknown').action, 'silent');
		const answers = (action) =>
			action === 'get_status'
				? ok({ configured: true, reachable: true, can_publish: true })
				: action === 'create_site' || action === 'preview'
					? refused('site_builder.outcome_unknown')
					: quiet(action);
		const { self } = workspace(answers);
		self.report = sitebuilder_controller.prototype.report; // the real one
		const written = () =>
			[...self.chat_log.querySelectorAll('.sb_error')].map((n) => n.textContent);
		const expected = '✖ ' + error_text(refused('site_builder.outcome_unknown').error);
		await self.boot();
		await self.create_site('zz-a', 'ZZ', 'zz.example');
		assert.deepEqual(written(), [expected], 'no site is open yet');
		await self.select_site('zz-a');
		assert.deepEqual(written(), [expected], 'a pane that could not be read says so');
	});

	it('the panes stand in the standard tool wrapper; a content refresh returns them alone', async () => {
		const tool = Object.assign(Object.create(render_tool_sitebuilder.prototype), {
			model: 'tool_sitebuilder',
			type: 'tool',
			mode: 'edit',
			context: { label: 'zz_title' },
			controller: { nodes: null, boot: () => {} },
		});
		const wrapper = await tool.edit({});
		assert.isTrue(wrapper.matches('.wrapper_tool.tool_sitebuilder'));
		assert.include(wrapper.querySelector('.tool_header .label').textContent, 'zz_title');
		assert.equal(wrapper.querySelectorAll('.content_data > .sb_pane').length, 3);
		assert.equal(tool.controller.nodes.root, wrapper.content_data);
		const content = await tool.edit({ render_level: 'content' });
		assert.isTrue(content.matches('.content_data'));
	});

	describe('deleting a site says what stays public (RDA-544)', () => {
		const url = 'https://zz.example/';
		/** Delete 'zz-a' answering the dialogs with `answers`. */
		const remove = async (answers, { current = 'r1', problem, result = {} } = {}) => {
			const { self, sent } = workspace((action) => {
				if (action === 'releases') return ok({ releases: ['r1'], current, url });
				return action === 'delete_site' ? ok(result) : quiet(action);
			});
			self.sites = [{ slug: 'zz-a', manifest: null, problem }];
			await self.select_site('zz-a');
			const asked = await with_confirm(answers, () => self.delete_site());
			const call = sent.find(({ action }) => action === 'delete_site');
			return { asked, options: call?.options, text: self.chat_log.textContent };
		};

		it('the public pages are named, and taking them down is its own question', async () => {
			const kept = await remove([true, false], { result: { purged_prod: false } });
			assert.equal(kept.asked.length, 2);
			assert.include(kept.asked[0], url);
			assert.deepEqual(kept.options, { slug: 'zz-a' });
			assert.include(kept.text, url, 'the answer says it is still online');

			const purged = await remove([true, true], { result: { purged_prod: true } });
			assert.deepEqual(purged.options, { slug: 'zz-a', purge_prod: true, confirm: true });
			assert.notInclude(purged.text, url);

			assert.isUndefined((await remove([false])).options);
			assert.equal((await remove([true], { current: null })).asked.length, 1);
		});

		it('a surface left behind is shown with its reason', async () => {
			const { text } = await remove([true, true], {
				result: { purged_prod: true, skipped_surfaces: [{ surface: 'prod', reason: 'zz_marker' }] },
			});
			assert.include(text, 'zz_marker');
			assert.include(text, url);
		});

		it('a site already deleted is listed for its public pages, and only they are asked about', async () => {
			const { asked, options } = await remove([true], { problem: 'workspace_missing' });
			assert.equal(asked.length, 1);
			assert.deepEqual(options, { slug: 'zz-a', purge_prod: true, confirm: true });
		});
	});

	it('a build is polled on its own site; an unanswered poll is not a failed build (RDA-288)', async () => {
		const native_timeout = window.setTimeout;
		const later = [];
		const answers = [
			refused('client.network', { transport: true }),
			ok({ outcome: 'running' }),
			ok({ outcome: 'success' }),
		];
		const { self, sent } = workspace((action) => {
			if (action === 'build') return ok({ build_id: 'zz-1' });
			return action === 'get_build' ? answers.shift() : quiet(action);
		});
		await self.select_site('zz-a');
		window.setTimeout = (fn) => later.push(fn);
		try {
			await self.run_build();
			await Promise.resolve();
			await self.select_site('zz-b');
			while (later.length > 0) {
				later.shift()();
				for (let i = 0; i < 10; i++) await Promise.resolve();
			}
		} finally {
			window.setTimeout = native_timeout;
		}
		const polled = sent
			.filter(({ action }) => action === 'get_build')
			.map(({ options }) => options.slug);
		assert.deepEqual(polled, ['zz-a', 'zz-a', 'zz-a']);
		assert.equal(self.chat_log.querySelectorAll('.sb_error').length, 0);
		assert.include(self.chat_log.textContent, 'zz-a', 'the notice names the site built');
		assert.equal(self.building.size, 0);
	});

	/** Run `fn` with the 1.5 s poll timer held; `later()` runs what is due. */
	const with_held_poll = async (fn) => {
		const native_timeout = window.setTimeout;
		const due = [];
		window.setTimeout = (callback) => due.push(callback);
		const settle = async () => {
			for (let i = 0; i < 10; i++) await Promise.resolve();
		};
		try {
			await fn(async () => {
				due.shift()();
				await settle();
			}, settle);
		} finally {
			window.setTimeout = native_timeout;
		}
	};
	const waiting = (place) => ok({ outcome: 'queued', queue_position: place });

	it('a build that waits says its place, in one line, and then that it runs (RDA-860)', async () => {
		const answers = [
			waiting(2),
			waiting(1),
			ok({ outcome: 'running' }),
			ok({ outcome: 'success' }),
		];
		const { self } = workspace((action) => {
			if (action === 'build') return ok({ build_id: 'zz-1' });
			return action === 'get_build' ? answers.shift() : quiet(action);
		});
		await self.select_site('zz-a');
		await with_held_poll(async (later, settle) => {
			await self.run_build();
			await settle();
			const lines = () => [...self.chat_log.querySelectorAll('.sb_build_status')];
			assert.equal(lines().length, 1);
			assert.include(lines()[0].textContent, 'place 2');
			assert.isNotNull(lines()[0].querySelector('button'));
			await later();
			assert.equal(lines().length, 1);
			assert.include(lines()[0].textContent, 'place 1');
			await later();
			assert.equal(lines()[0].textContent, 'Building…', 'no Cancel once it runs');
			await later();
			assert.include(lines()[1].textContent, 'Built');
		});
		assert.equal(self.building.size, 0);
	});

	it('a refused build leaves no "Building…" behind, and the next accepted one says it', async () => {
		let refuse = true;
		const { self, reported } = workspace((action) => {
			if (action === 'build') {
				return refuse ? refused('site_builder.build_queue_full') : ok({ build_id: 'zz-1' });
			}
			return action === 'get_build' ? ok({ outcome: 'running' }) : quiet(action);
		});
		await self.select_site('zz-a');
		const lines = () =>
			[...self.chat_log.querySelectorAll('.sb_build_status')].map((line) => line.textContent);
		await with_held_poll(async (later, settle) => {
			await self.run_build();
			assert.deepEqual([lines(), reported], [[], ['site_builder.build_queue_full']]);
			self.append_line('sb_error', 'zz said meanwhile');
			refuse = false;
			await self.run_build();
			await settle();
			assert.deepEqual(lines(), ['Building…']);
			assert.equal(self.chat_log.lastElementChild.textContent, 'Building…', 'below what was said');
		});
	});

	it('a waiting build is cancelled from its line, and is not called a failure', async () => {
		let cancelled = false;
		const { self, sent, reported } = workspace((action) => {
			if (action === 'build') return ok({ build_id: 'zz-1' });
			if (action === 'cancel_build') cancelled = true;
			if (action === 'cancel_build' || (action === 'get_build' && cancelled)) {
				return ok({ outcome: 'cancelled' });
			}
			return action === 'get_build' ? waiting(1) : quiet(action);
		});
		await self.select_site('zz-a');
		await with_held_poll(async (later, settle) => {
			await self.run_build();
			await settle();
			const button = self.chat_log.querySelector('.sb_build_status button');
			button.click();
			await settle();
			assert.isTrue(
				button.disabled,
				'cancelled: there is nothing more to ask until the poll says so',
			);
			await later();
		});
		const asked = sent.find(({ action }) => action === 'cancel_build');
		assert.deepEqual(asked.options, { slug: 'zz-a', build_id: 'zz-1' });
		assert.include(self.chat_log.textContent, 'cancelled');
		assert.isNull(self.chat_log.querySelector('.sb_build_status button'));
		assert.equal(self.chat_log.querySelectorAll('.sb_error').length, 0);
		assert.deepEqual([self.building.size, reported.length], [0, 0]);
	});

	it('a cancel that came too late is reported, and the build is followed to its end', async () => {
		const answers = [waiting(1), ok({ outcome: 'running' }), ok({ outcome: 'success' })];
		const { self, reported } = workspace((action) => {
			if (action === 'build') return ok({ build_id: 'zz-1' });
			if (action === 'cancel_build') return refused('site_builder.build_not_waiting');
			return action === 'get_build' ? answers.shift() : quiet(action);
		});
		await self.select_site('zz-a');
		await with_held_poll(async (later, settle) => {
			await self.run_build();
			await settle();
			const button = self.chat_log.querySelector('.sb_build_status button');
			button.click();
			await settle();
			assert.isFalse(button.disabled, 'refused: it can be asked again');
			await later();
			await later();
		});
		assert.deepEqual(reported, ['site_builder.build_not_waiting']);
		assert.include(self.chat_log.textContent, 'Built');
	});

	it('a page that opens a site whose build waits follows it, once', async () => {
		const answers = [waiting(1), ok({ outcome: 'success' })];
		const { self, sent } = workspace((action) =>
			action === 'get_build' ? answers.shift() : quiet(action),
		);
		self.sites = [{ slug: 'zz-a', last_build: { id: 'zz-9', outcome: 'queued' } }];
		await with_held_poll(async (later, settle) => {
			await self.select_site('zz-a');
			await self.select_site('zz-a');
			await settle();
			assert.include(self.chat_log.textContent, 'place 1');
			await later();
			await self.select_site('zz-a');
			await settle();
		});
		const polled = sent.filter(({ action }) => action === 'get_build');
		assert.deepEqual(
			polled.map(({ options }) => options.build_id),
			['zz-9', 'zz-9'],
		);
	});

	it('a failed build shows the end of its log, as text, after the step that failed (RDA-1440)', async () => {
		const log = '[9 earlier bytes are not shown]\nsrc/zz.astro:3 <b>zz is not defined</b>';
		const { self } = workspace((action) => {
			if (action === 'build') return ok({ build_id: 'zz-1' });
			return action === 'get_build'
				? ok({ outcome: 'failed', error: 'build failed', log })
				: quiet(action);
		});
		await self.select_site('zz-a');
		await self.run_build();
		for (let i = 0; i < 10; i++) await Promise.resolve();
		const [error, output] = [...self.chat_log.children].slice(-2);
		assert.include(error.textContent, 'build failed');
		assert.isTrue(error.classList.contains('sb_error'));
		assert.equal(output.textContent, log);
		assert.equal(output.children.length, 0);
	});
});

/**
 * G3 — THE WIRE CLIENT ITSELF (builder_stream): the request it sends and what it does with the
 * relayed bytes. Before, only render_event was driven; the fetch + SSE-parse path that feeds it
 * (records split across reads, comments, the `event: error` frame, the refusal envelope) had no
 * client gate at all. `fetch` is stubbed on window and restored in `finally`; the responses are
 * built in-page.
 */
describe('TOOL_SITEBUILDER builder_stream — the session stream, end to end in the page', () => {
	const with_stubbed_fetch = async (impl, fn) => {
		const original = window.fetch;
		window.fetch = impl;
		try {
			await fn();
		} finally {
			window.fetch = original;
		}
	};

	/** A text/event-stream Response whose body arrives in exactly these chunks. */
	const sse_response = (chunks) =>
		new Response(
			new ReadableStream({
				start(controller) {
					const encoder = new TextEncoder();
					for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
					controller.close();
				},
			}),
			{ status: 200, headers: { 'Content-Type': 'text/event-stream' } },
		);

	/** Run builder_stream until IT returns, not until its first callback; what each received. */
	const run = async (options = { session_id: 'zz-s1', after: -1 }) => {
		const seen = { events: [], errors: [], done: 0 };
		await builder_stream({
			options,
			on_event: (stored) => seen.events.push(stored),
			on_error: (error) => seen.errors.push(error),
			on_done: () => seen.done++,
		});
		return seen;
	};

	const record = (stored) => 'id: ' + stored.seq + '\ndata: ' + JSON.stringify(stored) + '\n\n';

	it('POSTs ONE session_stream tool_request, and parses records split ACROSS reads (comments skipped)', async () => {
		const text = { seq: 0, ts: 't', body: { type: 'text', text: 'ZZ hello' } };
		const error = {
			seq: 1,
			ts: 't',
			body: {
				type: 'error',
				error: {
					code: 'site_builder.turn_timeout',
					label_key: 'site_builder_turn_timeout',
					retryable: true,
				},
			},
		};
		const end = { seq: 2, ts: 't', body: { type: 'turn_end', state: 'idle' } };
		const bytes = ': ping\n\n' + record(text) + record(error) + record(end);
		// every record cut mid-way: no read holds one whole
		const chunks = [];
		for (let at = 0; at < bytes.length; at += 7) chunks.push(bytes.slice(at, at + 7));
		let sent = null;
		await with_stubbed_fetch(
			async (url, init) => {
				sent = init;
				return sse_response(chunks);
			},
			async () => {
				const seen = await run({ session_id: 'zz-s1', after: 4 });
				assert.deepEqual(seen.events, [text, error, end]);
				assert.deepEqual({ errors: seen.errors.length, done: seen.done }, { errors: 0, done: 1 });
			},
		);
		assert.equal(sent.method, 'POST');
		assert.equal(sent.headers.Accept, 'text/event-stream');
		assert.deepEqual(JSON.parse(sent.body), {
			dd_api: 'dd_tools_api',
			action: 'tool_request',
			source: { model: 'tool_sitebuilder', action: 'session_stream' },
			options: { session_id: 'zz-s1', after: 4 },
		});
	});

	it('a TRAILING record with no blank line after it is still delivered', async () => {
		const end = { seq: 0, ts: 't', body: { type: 'turn_end', state: 'idle' } };
		await with_stubbed_fetch(
			async () => sse_response(['data: ' + JSON.stringify(end)]),
			async () => {
				const seen = await run();
				assert.deepEqual(seen.events, [end]);
			},
		);
	});

	it('an `event: error` frame is ONE ApiError carrying the frame’s code — never an event, never on_done', async () => {
		const body = {
			code: 'site_builder.stream_lost',
			category: 'unavailable',
			label_key: 'site_builder_stream_lost',
			message: 'x',
			retryable: true,
		};
		await with_stubbed_fetch(
			async () => sse_response(['event: error\ndata: ' + JSON.stringify(body) + '\n\n']),
			async () => {
				const seen = await run();
				assert.deepEqual(
					{ events: seen.events.length, done: seen.done, errors: seen.errors.length },
					{ events: 0, done: 0, errors: 1 },
				);
				assert.isTrue(is_api_error(seen.errors[0]));
				assert.equal(seen.errors[0].code, 'site_builder.stream_lost');
			},
		);
	});

	it('a refusal BEFORE the stream opens (a JSON envelope) is ONE ApiError with the server’s code', async () => {
		const envelope = {
			ok: false,
			error: {
				code: 'site_builder.not_session_owner',
				category: 'forbidden',
				label_key: 'site_builder_not_session_owner',
				message: 'x',
				retryable: false,
			},
		};
		await with_stubbed_fetch(
			async () =>
				new Response(JSON.stringify(envelope), {
					status: 403,
					headers: { 'Content-Type': 'application/json' },
				}),
			async () => {
				const seen = await run();
				assert.deepEqual(
					{ events: seen.events.length, done: seen.done, errors: seen.errors.length },
					{ events: 0, done: 0, errors: 1 },
				);
				assert.equal(seen.errors[0].code, 'site_builder.not_session_owner');
			},
		);
	});

	it('a transport failure is a client.* ApiError (never a hung promise, never a thrown error)', async () => {
		await with_stubbed_fetch(
			async () => {
				throw new TypeError('Failed to fetch');
			},
			async () => {
				const seen = await run();
				assert.equal(seen.errors.length, 1);
				assert.equal(seen.errors[0].code, 'client.network');
			},
		);
	});
});

// @license-end
