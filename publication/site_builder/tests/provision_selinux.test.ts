/** RC1 F5 and F6: the labels of a host with SELinux, judged by what its policy answers. */

import { describe, expect, test } from 'bun:test';
import {
	engineRuntimeRefusal,
	observeSelinux,
	type SelinuxProbe,
	unreadableLabelLines,
	type WebspaceLabel,
	webspaceLabel,
} from '../src/provision/selinux';

const label = (type: string) => `system_u:object_r:${type}:s0`;

/** What an ordinary RHEL policy lets the web server do with these types. */
const WALKED = ['usr_t', 'var_t', 'home_root_t', 'root_t', 'httpd_sys_content_t'];
const SERVED = ['httpd_sys_content_t'];

function host(
	labels: Record<string, string>,
	defaults: Record<string, string> = {},
	answers = true,
): SelinuxProbe {
	return {
		labelOf: (path) => (labels[path] ? label(labels[path]) : null),
		defaultLabelOf: (path) => (defaults[path] ? label(defaults[path]) : null),
		webMay: (asked, tclass, permissions) => {
			if (!answers) return null;
			const type = asked.split(':')[2] as string;
			const walk = tclass === 'dir' && permissions.join() === 'search';
			return (walk ? WALKED : SERVED).includes(type);
		},
	};
}

const SITE = '/srv/www/one.example.org';
const PARENTS = { '/srv': 'var_t', '/srv/www': 'var_t' };

describe('the label of a webspace', () => {
	test('one the web server reads is left alone, whatever the policy would give it', () => {
		const probe = host({ ...PARENTS, [SITE]: 'httpd_sys_content_t' }, { [SITE]: 'var_t' });
		expect(webspaceLabel(SITE, probe).state).toBe('readable');
	});

	test('one it may not read is restored when the policy has a readable one, before and after it exists', () => {
		const defaults = { [SITE]: 'httpd_sys_content_t' };
		expect(webspaceLabel(SITE, host({ ...PARENTS, [SITE]: 'var_t' }, defaults)).state).toBe(
			'restorable',
		);
		expect(webspaceLabel(SITE, host(PARENTS, defaults)).state).toBe('restorable');
	});

	test('one the policy has no readable label for is the operator’s, with the two commands', () => {
		const found = webspaceLabel(SITE, host({ ...PARENTS, [SITE]: 'var_t' }, { [SITE]: 'var_t' }));
		expect(found).toMatchObject({ state: 'unreadable', at: SITE, hasRule: false });
		const lines = unreadableLabelLines(found as Extract<WebspaceLabel, { state: 'unreadable' }>);
		expect(lines).toContain(
			"  sudo semanage fcontext -a -t httpd_sys_content_t '/srv/www/one\\.example\\.org(/.*)?'",
		);
		expect(lines).toContain(`  sudo restorecon -Rv ${SITE}`);
	});

	test('a directory above it that the web server may not pass is the one named', () => {
		const site = '/home/www/one.example.org';
		const labels = {
			'/home': 'home_root_t',
			'/home/www': 'user_home_dir_t',
			[site]: 'httpd_sys_content_t',
		};
		const found = webspaceLabel(site, host(labels, { '/home/www': 'user_home_dir_t' }));
		expect(found).toMatchObject({ state: 'unreadable', at: '/home/www', hasRule: false });
		const mended = webspaceLabel(site, host(labels, { '/home/www': 'httpd_sys_content_t' }));
		expect(
			unreadableLabelLines(mended as Extract<WebspaceLabel, { state: 'unreadable' }>).slice(1),
		).toEqual(['  sudo restorecon -v /home/www']);
	});

	test('a policy that does not answer decides nothing', () => {
		const probe = host({ ...PARENTS, [SITE]: 'var_t' }, { [SITE]: 'httpd_sys_content_t' }, false);
		expect(webspaceLabel(SITE, probe).state).toBe('readable');
	});

	test('a host without SELinux is not observed at all', () => {
		expect(observeSelinux('/opt/bun', [SITE], null)).toBeUndefined();
	});
});

describe('the label of the site builder’s Bun', () => {
	const copy = '/opt/dedalo/provision/bin/bun';
	const engines = '/opt/dedalo/bun/1.4.5/bun';
	const observed = observeSelinux(
		engines,
		[],
		host({ [engines]: 'dedalo_engine_exec_t', [copy]: 'bin_t' }),
	);

	test('the engine’s own is refused, and the copy to make is spelled out', () => {
		const refusal = engineRuntimeRefusal(engines, observed, copy);
		expect(refusal).toContain(`sudo install -o root -g root -m 0755 ${engines} ${copy}`);
		expect(refusal).toContain(`declare engine.bun_bin '${copy}'`);
	});

	test('the copy, or a host without SELinux, is not', () => {
		const own = observeSelinux(copy, [], host({ [copy]: 'bin_t' }));
		expect(engineRuntimeRefusal(copy, own, copy)).toBeNull();
		expect(engineRuntimeRefusal(engines, undefined, copy)).toBeNull();
	});
});
