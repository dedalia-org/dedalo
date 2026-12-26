# WC-2026-12-23-diffusion-run-label-and-cancel — a run's label is the server's, only a publishing element is queued, the panel cancels one job

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-405, 466, 467, 505, 524).
- **Code:** `src/diffusion/api/{actions,excluded_elements}.ts`, `src/diffusion/jobs/{queue,scheduler}.ts`,
  `src/core/area_maintenance/widgets/{diffusion_server_control,check_config}.ts`,
  `src/diffusion/targets/mariadb/lang_sweep.ts`; client `diffusion_server_control`.

## Shape before → after

| Door | Before | After |
|---|---|---|
| `diffuse` `options.process_id` | any well-formed label, another user's included | absent, or exactly `process_diffusion_<caller>_<element>_<section>`; else `diffusion.invalid_process_id` |
| `diffuse` element | any existing tipo was queued and failed in the runner | not a diffusion element that publishes the section → `request.invalid_options`, nothing queued |
| widget `diffusion_server_control.cancel_process` | `{process_id}`: cancelled every job with that label | `{job_id}`: that job, of any owner; unknown → `resource.not_found` |
| a pause (or a resume) during `drain` | an aborted drain could resume dispatch over it | the later order stands; the drain answers `drained: false, timed_out: false` |
| published-language audit | a database that failed left `complete: true`; one that gave no answer was asked table after table; each panel started its own scan | `complete: false` and the database named in `errors`; asked once, with a client ceiling; concurrent callers share one audit |

## Gate reconciliation

`diffusion_excluded_elements_native`, `sec7_s3_wave8_diff_sitebuilder_native`, `diffusion_server_control`,
`diffusion_scheduler_coalesced_pause`, `diffusion_lang_sweep_native`. No parity fixture covers them.
