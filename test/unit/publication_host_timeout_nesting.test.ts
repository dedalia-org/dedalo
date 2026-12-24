/**
 * WHO WAITS FOR WHOM when media rules are applied on a publication host.
 *
 * panel → engine → agent → root's systemd oneshot → the web server. Each one must wait LONGER than
 * the next can take: a shorter wait reports a failure for work that then succeeds. That was the
 * defect — the agent killed its `systemctl start` at 60 s, the engine gave up at 60 s, the rules
 * unit was stopped at 300 s below its own worst case (385 s).
 */
import { describe, expect, test } from 'bun:test';
import {
	PUSH_WAIT_MAX_MS,
	RULES_WAIT_MAX_MS,
} from '../../client/dedalo/core/area_maintenance/widgets/publication_hosts/js/push_wait.js';
import {
	ACTIVE_CHECK_TIMEOUT_MS,
	COMMAND_TIMEOUT_MS,
	HOST_MAP_STARTS,
	ROOT_UNIT_START_WAIT_MS,
} from '../../publication/host_agent/src/exec.ts';
import { LOCK_WAIT_MS } from '../../publication/host_agent/src/provision/lock.ts';
import { HOST_MAP_TIMEOUT_START_SEC } from '../../publication/host_agent/src/provision/render/host_map_unit.ts';
import { RULES_APPLY_TIMEOUT_START_SEC } from '../../publication/host_agent/src/provision/render/rules_apply_unit.ts';
import { INSTALL_TIMING_MS } from '../../publication/host_agent/src/releases/timing.ts';
import { RELOAD_ACTIVE_POLL } from '../../publication/host_agent/src/rules/txn.ts';
import {
	BODY_IDLE_MS,
	BUNDLE_BODY_MS,
	JSON_BODY_MS,
	mediaBodyMs,
} from '../../publication/host_agent/src/util/body.ts';
import { AGENT_TIMEOUTS_MS } from '../../src/core/publication_host/agent_client.ts';
import { V2_DEPS_INSTALL_TIMEOUT_MS } from '../../src/core/publication_host/api_bundles.ts';
import {
	AGENT_MEDIA_FILE_MAX_BYTES,
	MAX_TIMEOUT_MS,
	mediaPutDeadlineMs,
	__test as transportTest,
} from '../../src/core/publication_host/transport.ts';

/** systemd's DefaultTimeoutStopSec: what a unit killed by TimeoutStartSec= may still take to stop. */
const UNIT_STOP_MS = 90_000;

/**
 * The longest run of either oneshot: the web lock, then runTxn's longest path (four commands, the
 * whole active poll, one check after the restart). host_agent's host_map_unit_sandbox.test.ts
 * derives this same sum by driving runTxn.
 */
const WORST_RUN_MS =
	LOCK_WAIT_MS.web +
	4 * COMMAND_TIMEOUT_MS +
	(RELOAD_ACTIVE_POLL.count + 2) * ACTIVE_CHECK_TIMEOUT_MS +
	RELOAD_ACTIVE_POLL.count * RELOAD_ACTIVE_POLL.intervalMs;

describe('applying media rules: every caller waits longer than what it waits for', () => {
	const units = {
		rules: RULES_APPLY_TIMEOUT_START_SEC * 1000,
		map: HOST_MAP_TIMEOUT_START_SEC * 1000,
	};

	test('unit > its own worst run', () => {
		expect(units.rules).toBeGreaterThan(WORST_RUN_MS);
		expect(units.map).toBeGreaterThan(WORST_RUN_MS);
	});

	test('agent > unit, the time systemd gives it to stop included', () => {
		expect(ROOT_UNIT_START_WAIT_MS).toBeGreaterThan(
			Math.max(units.rules, units.map) + UNIT_STOP_MS,
		);
	});

	test('engine > agent, every start of the map renderer included, within the door’s ceiling', () => {
		expect(AGENT_TIMEOUTS_MS.rules).toBeGreaterThan(ROOT_UNIT_START_WAIT_MS);
		expect(AGENT_TIMEOUTS_MS.rules_map).toBeGreaterThan(HOST_MAP_STARTS * ROOT_UNIT_START_WAIT_MS);
		expect(AGENT_TIMEOUTS_MS.rules_map).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
	});

	// RDA-435: the agent stops waiting for a body exactly when its sender has given up — sooner refuses a
	// slow upload that would have arrived, later holds the API's lock for nobody. A bundle is the one
	// body with long work after it: see the install below.
	test('agent’s wait for a body = the engine’s deadline to send it', () => {
		const { rules, rules_map, media } = AGENT_TIMEOUTS_MS;
		expect(JSON_BODY_MS).toBe(Math.min(rules, rules_map, media));
		for (const size of [0, 1, 5 * 1024 ** 3, AGENT_MEDIA_FILE_MAX_BYTES]) {
			expect(mediaBodyMs(size)).toBe(mediaPutDeadlineMs(size));
		}
	});

	// Owner decision 2026-12-23: each side calls the other gone after the same silence.
	test('agent’s limit on a silent sender = the engine’s limit on a silent answer, below every deadline', () => {
		expect(BODY_IDLE_MS).toBe(transportTest.IDLE_CEILING_MS);
		expect(BODY_IDLE_MS).toBeLessThan(Math.min(BUNDLE_BODY_MS, JSON_BODY_MS, mediaBodyMs(0)));
	});

	// RDA-838: the target is proved in scratch, then the live unit is restarted and, when it is not
	// healthy, restarted again on the release put back.
	const scratchCommands = 4; // list the leftovers, stop one, start, stop
	const WORST_SWAP_MS =
		(scratchCommands + 2) * COMMAND_TIMEOUT_MS +
		INSTALL_TIMING_MS.scratchHealthMs +
		2 * INSTALL_TIMING_MS.restartHealthMs;
	test('engine > agent on a rollback: scratch, then two restarts, each proved healthy', () => {
		expect(AGENT_TIMEOUTS_MS.rollback).toBeGreaterThan(WORST_SWAP_MS);
		expect(RULES_WAIT_MAX_MS).toBeGreaterThan(AGENT_TIMEOUTS_MS.rollback);
	});

	// RDA-1603: the engine's deadline is one, from connect to the answer. A bundle that arrives just
	// within the agent's limit is still installed after it.
	test('engine > agent on an install: the slowest upload, then the work of a rollback', () => {
		expect(INSTALL_TIMING_MS.bodyMs).toBe(BUNDLE_BODY_MS);
		expect(AGENT_TIMEOUTS_MS.install).toBeGreaterThan(BUNDLE_BODY_MS + WORST_SWAP_MS);
		expect(AGENT_TIMEOUTS_MS.install).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
		expect(PUSH_WAIT_MAX_MS).toBeGreaterThanOrEqual(
			V2_DEPS_INSTALL_TIMEOUT_MS + AGENT_TIMEOUTS_MS.install,
		);
	});

	test('panel > engine: an nginx apply is the map, then the include', () => {
		expect(RULES_WAIT_MAX_MS).toBeGreaterThan(
			AGENT_TIMEOUTS_MS.rules + AGENT_TIMEOUTS_MS.rules_map,
		);
	});
});
