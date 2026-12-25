/**
 * The refusals this tool words itself, and the ONE builder of the error bodies its reports carry
 * (src/core/tools/reason_keys.ts): a per-publication error is embedded in the payload, where no
 * wrapper checks a `reason_key` and nothing downstream logs it, so every body goes through
 * `toolErrorBody` (the thrown value to the log, its request id on the body).
 */
import type { ReportIssue } from '../../../../src/core/errors/report_issue.ts';
import { toolErrorBody } from '../../../../src/core/tools/reason_keys.ts';

/** Cumulative PDF download caps per commit_publications batch (SEC7-017). */
export const MAX_BATCH_PDFS = 50;
export const MAX_BATCH_PDF_BYTES = 200 * 1024 * 1024;

/** key → the English sentence; the same text is the lg-eng label `reason_<key>` of register.json. */
export const REASON_KEYS: Readonly<Record<string, string>> = {
	pdf_budget_spent: `One import downloads at most ${MAX_BATCH_PDFS} PDFs or ${MAX_BATCH_PDF_BYTES / (1024 * 1024)} MB. Import the same publications again to get this one.`,
	pdf_not_reached:
		'The import ended before this PDF was asked for. Import the same publications again to get it.',
};

/** The wire body of a failure this tool reports inside its payload; `item` says of what, in the log. */
export function errorBody(error: unknown, item?: Record<string, string | number>): ReportIssue {
	return toolErrorBody(
		{ name: 'tool_bibliography_acquisition', reasonKeys: REASON_KEYS },
		'report',
		error,
		item,
	);
}
