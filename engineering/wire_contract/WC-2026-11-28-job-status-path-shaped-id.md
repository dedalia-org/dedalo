# WC-2026-11-28-job-status-path-shaped-id — a path-shaped job id is no job, on every status door

- **Date:** 2026-11-28 (RC delta audit RCD-15, S2).
- **Decision:** none needed — security fix; minted ids unchanged. Extends the ownership rule of
  WC-2026-08-12-media-job-visibility (TOOLS-09) with the id-shape rule it lacked.

## Shape before

`tool_upload.get_job_status {job_id}` (and `tool_transcription`'s status read) passed the raw
request id to `mediaJobs.status()` → `jobFilePath(id)` = `join(<processes dir>, id + '.json')`;
`join` resolves `../`. A `../<dir>/<name>` id answered `ok:true` with that JSON's `data`/`errors`
(an unowned record passes `mayStreamJob`), served `tool.job_not_found` only when the file was
absent (existence oracle), and the lazy reconcile REWROTE a stale live-shaped file to
`interrupted`. The SSE door (`api/job_stream.ts`) and `get_process_status` already applied
`JOB_ID_PATTERN`; this door did not.

## Shape after

ONE id law, `JOB_ID_PATTERN` (`/^[A-Za-z0-9][A-Za-z0-9_.-]*$/`), owned by `src/core/media/jobs.ts`
(re-exported by `api/job_stream.ts`), enforced at three points:

- `MediaJobManager.status(id)` (and so `frame`, `ownerOf`, every caller) answers `null` for a
  path-shaped id → the status doors answer `tool.job_not_found`, byte-identical to an unknown id;
- `jobFilePath(id)` THROWS `media.invalid_path` instead of joining a path-shaped id;
- `submit(kind, …)` refuses (`media.invalid_path`) a kind that would mint a path-shaped id.

Minted ids (`<kind>_<pid>_<counter>`, `claim_<pid>_<counter>`) already match: no consumer-visible
change for any real job.

## Reason

The id is caller input that becomes a filesystem path; the chokepoint is the registry, not each
door.

## Gate reconciliation

`test/unit/tool_job_status.test.ts` → *get_job_status refuses path-shaped job ids (RCD-15)*: a
live-shaped JSON under a dead pid planted as a SIBLING of the scratch processes dir; `../` id →
`tool.job_not_found` and the file byte-identical; chokepoint null for `../`, absolute, `..`,
`.hidden`, `a/b`, `a\b`, `''`; `jobFilePath` throws; `submit('../escape')` refused at the mint.
Red on the unfixed code (ok:true + file disclosed, no throws, a `../escape_*.json` pfile written
outside the scratch dir). No parity fixture involved.
