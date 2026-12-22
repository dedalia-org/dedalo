/**
 * REPORT LINE — the text a diffusion REPORT carries for a CAUGHT failure (P2-23).
 *
 * Diffusion's reports are STRING lines end to end: a run's `result.errors[]`
 * (resolver FieldResolutionError.message → runner `<tipo>:<id> <column>: <message>`
 * → the checkpoint → the job record → jobs/sse.ts → tool_diffusion's report model,
 * which groups the lines by column + message), the `validate` action's `errors[]`
 * (the `\n- ` cause list of a PlanCompileError), a delete executor's `errors[]` and
 * the public-tier reconcile's `failed[]`. Those reports reach whoever can read them —
 * a run's report reaches any user with read access to the published section.
 *
 * So a caught value never becomes report text. It is reported through reportIssue
 * (src/core/errors/report_issue.ts): the thrown value goes to the SERVER LOG once,
 * with the request id and the item's coordinates; the line carries the registered
 * sentence, the code and — inside a request — the request id that finds the log
 * line. A background run has no request scope ('' — omitted): its lines name the
 * record and column, which are the log line's coordinates.
 */

import { type ReportIssueSite, reportIssue } from '../core/errors/report_issue.ts';

/** `<registered sentence> (<code>[, request <id>])` — the thrown value goes to the log. */
export function reportFailureText(error: unknown, site: ReportIssueSite): string {
	const issue = reportIssue(error, site);
	const request = issue.request_id === '' ? '' : `, request ${issue.request_id}`;
	return `${issue.message} (${issue.code}${request})`;
}
