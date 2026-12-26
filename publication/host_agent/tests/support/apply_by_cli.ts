/**
 * `provision apply` as the command runs it (cli.ts run()), over a fake host: the records it writes around
 * the plan (what is owed, what may be retired) are the command's own, so a gate of them drives this.
 */
import type { ProvisionIo } from '../../src/provision/apply';
import { run } from '../../src/provision/cli';
import type { AgentLayout, HostDeclaration } from '../../src/provision/layout';
import { FAPOLICYD_CLI } from '../../src/provision/layout';
import type { LockHandle } from '../../src/provision/lock';
import type { HostState } from '../../src/provision/plan';

interface CliHost extends ProvisionIo {
	body(path: string): string | undefined;
}

export function applyByCli(
	declaration: HostDeclaration,
	host: CliHost,
	observe: (layout: AgentLayout) => HostState,
	options: { readonly fapolicyd?: boolean; readonly say?: (line: string) => void } = {},
): number {
	const lock: LockHandle = {
		path: '/scratch/init.lock',
		mode: 'ex',
		instance: declaration.instance,
		release: () => {},
	};
	const say = options.say ?? (() => {});
	return run(['apply', declaration.instance], {
		out: say,
		err: say,
		deps: {
			hostIds: () => null,
			lock: () => lock,
			readDeclaration: () => JSON.stringify(declaration),
			listDeclarations: () => [],
			canonical: (path) => path,
			lstat: (path) =>
				path.endsWith('.json')
					? { type: 'file', uid: 0, gid: 0, mode: 0o644 }
					: { type: 'dir', uid: 0, gid: 0, mode: 0o755 },
			isRealFile: (path) => options.fapolicyd === true && path === FAPOLICYD_CLI,
			isRoot: () => true,
			observeHost: observe,
			io: () => host,
			readRootFile: (path) => host.body(path) ?? null,
			now: () => new Date('2026-12-23T12:00:00Z'),
		},
	});
}
