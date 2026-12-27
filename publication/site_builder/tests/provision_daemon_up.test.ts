/** RDA-859: a unit that started and then refused its configuration is not a daemon that runs. */

import { describe, expect, test } from 'bun:test';
import { daemonDownReason, type ServedDaemon } from '../src/provision/daemon_up';
import { type SocketSituation, servedSocket } from './support/served_daemon';

const DAEMON: ServedDaemon = {
	unitName: 'dedalo-site-builder@example.service',
	socketPath: '/run/dedalo-sites/example/daemon.sock',
	identity: {
		user: 'dedalo-site-example',
		group: 'dedalo-site-example',
		webGroup: 'nginx',
		engineGroup: 'ded_example',
		agentUser: 'dedalo-agent-example',
		adopted: false,
	},
};

/** PID 1's answers, one per question; the last one repeats. */
function watched(answers: readonly (readonly [string, number])[], socket: SocketSituation = {}) {
	let asked = 0;
	let waitedMs = 0;
	const io = {
		exec: () => {
			const [state, pid] = answers[Math.min(asked, answers.length - 1)] as readonly [
				string,
				number,
			];
			asked += 1;
			return { code: 0, stdout: `MainPID=${pid}\nActiveState=${state}\n`, stderr: '' };
		},
		...servedSocket(DAEMON, socket),
	};
	const reason = daemonDownReason(DAEMON, io, (ms) => {
		waitedMs += ms;
	});
	return { reason, waitedMs };
}

describe('RDA-859: does the daemon stay up', () => {
	test('one process, active for the whole watch, is up', () => {
		expect(watched([['active', 41]])).toEqual({ reason: null, waitedMs: 10_000 });
	});

	test('one that exits is down as soon as systemd says so', () => {
		const { reason, waitedMs } = watched([
			['active', 41],
			['active', 41],
			['active', 41],
			['activating', 0],
		]);
		expect(reason).toContain("'activating'");
		expect(waitedMs).toBe(1000);
	});

	test('one that died and was started again is down, though it is active each time it is asked', () => {
		expect(
			watched([
				['active', 41],
				['active', 41],
				['active', 57],
			]).reason,
		).toContain('started it again');
	});

	test('RC1 F2: a process that never listens is not a service, whatever its socket file says', () => {
		const { reason, waitedMs } = watched([['active', 41]], { listens: false });
		expect(reason).toContain("nothing listens on '/run/dedalo-sites/example/daemon.sock'");
		expect(waitedMs).toBe(60_000);
	});

	test('RC1 F4: a socket the engine cannot open is named with the owner, group and mode it has', () => {
		const { reason } = watched([['active', 41]], { group: 'dedalo-site-example' });
		expect(reason).toContain('is dedalo-site-example:dedalo-site-example 660');
		expect(reason).toContain('not dedalo-site-example:ded_example 660');
	});

	test('a host that cannot say is not a host that says yes', () => {
		expect(watched([['', 0]]).reason).toContain('unknown');
	});
});
