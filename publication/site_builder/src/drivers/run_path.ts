/**
 * THE PROGRAM PATH OF AN AGENT'S RUN — a turn's and a build's (RDA-561).
 *
 * The directory of the bun this daemon runs on comes FIRST. A site's default commands are
 * `bun install` and `bun run build`, and the unit gets systemd's own PATH, which holds no bun:
 * on a host whose only bun is the declared `engine.bun_bin`, no site could be built. That bun is
 * the one the unit names (`ExecStart=`), and every agent unit runs its shim with it, so the
 * site's identity can reach and run it wherever a run can start at all. Another bun further
 * down the PATH — installed for the host, upgraded by somebody else — does not decide a build.
 */

import { dirname } from 'node:path';

export function agentRunPath(): string {
  return `${dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`;
}
