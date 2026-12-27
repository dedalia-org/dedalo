/**
 * A PROCESS THAT LOOKS LIKE nginx's MASTER to deploy/dedalo-nginx-reload.sh's check: it has
 * a child titled "nginx: worker process", and SIGHUP gives it another one — unless `refuse`
 * names an existing file, which is an nginx that keeps its configuration. Real processes,
 * so a gate runs the scripts' shipped bytes on /proc (Linux) and ps (macOS) alike.
 */

const MASTER = `
my ($refuse) = @ARGV;
my @workers;
sub worker {
	my $pid = fork;
	if (!$pid) { $SIG{HUP} = 'IGNORE'; $SIG{TERM} = 'DEFAULT'; $0 = 'nginx: worker process'; sleep 600; exit 0; }
	push @workers, $pid;
}
$SIG{HUP} = sub { worker() unless -e $refuse };
$SIG{TERM} = sub { kill 'TERM', @workers; exit 0 };
worker();
$| = 1;
print "ready\\n";
sleep 600 while 1;
`;

export interface FakeNginxMaster {
	readonly pid: number;
	stop(): Promise<void>;
}

/** Start one (`refuse`: while this file exists, a reload starts no worker). */
export async function fakeNginxMaster(refuse: string): Promise<FakeNginxMaster> {
	const proc = Bun.spawn(['perl', '-e', MASTER, refuse], { stdout: 'pipe', stderr: 'inherit' });
	const reader = proc.stdout.getReader();
	await reader.read();
	reader.releaseLock();
	return {
		pid: proc.pid,
		stop: async () => {
			proc.kill('SIGTERM');
			await proc.exited;
		},
	};
}
