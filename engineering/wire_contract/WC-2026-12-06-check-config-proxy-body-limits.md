# WC-2026-12-06-check-config-proxy-body-limits — check_config reports web-server body limits that no longer fit the engine's caps

- **Date:** 2026-12-06 (owner ruling on the review of 48cc75432b / 0929d8f88a; RCX-001 / D2 follow-up; lane W8).
- Code: `src/core/area_maintenance/widgets/proxy_body_limits_check.ts` (`proxyBodyLimitErrors`,
  `liveProxyBodyLimitErrors`), called from `check_config.ts` `computeCheckConfig`; the record:
  `src/core/api/proxy_body_limits.ts` `PROXY_LIMITS_KEY` / `formatProxyBodyLimits` /
  `parseProxyBodyLimits` (re-exported by `src/core/install/host/web/body_limits.ts`), written by `systemd/render.ts` `serverDropin` and both root compose files.
- Related: WC-2026-12-05-api-json-body-cap (the engine caps), catalog key `DEDALO_PROXY_BODY_LIMITS`.

## Shape before

`check_config` `get_value` said nothing about the web server in front. A
`SERVER_MAX_JSON_BODY_AUTH_BYTES` / `SERVER_MAX_BODY_BYTES` raised after the site was written
made the proxy 413 bodies the engine would accept, silently.

## Shape after

When the process environment carries `DEDALO_PROXY_BODY_LIMITS` (`api=<bytes>,upload=<bytes>`,
written by the production installer's server drop-in and by the container stacks), `get_value`'s
existing `errors: string[]` (with `msg: 'Warning. Request done with errors'`) gains one line per
limit that differs from `proxyBodyLimits(<live caps>)` — a raised cap names the value to set and
the 413; a lowered one says the web server admits more than the engine needs — or one line when
the record is not in the exact form. Unset: no line. `data` (the payload) is unchanged; the eager
(folded-card) value is unchanged.

No new key in the envelope, no new error code: the lines ride the envelope's existing `errors` list,
beside `data`. The area's `get_value` keeps that list on the widget (`read_findings`) and the
check_config card prints each line and turns red (RDA-936; before it, no client read the list).

## Gates

`test/unit/proxy_body_limits_check_native.test.ts` — the record form; the comparison; the record
equals the render (production drop-in vs its own site, at a raised fact and a pre-fact state;
each compose record vs the stack's nginx render); the live card through `dispatchGetWidgetValue`.
Mutants red: card not wired, drop-in ignores caps, units ignore the fact, a compose record off by
one value, a lowered cap not reported.

## Addendum 2026-12-06 — the one path for a raised cap (owner ruling #1 residual)

`--refresh-units` (`src/core/install/host/production/body_caps_refresh.ts`, wired in
`units_refresh.ts`) re-gathers the caps from the instance's `private/.env`. When they differ
from the record's frozen `bodyCaps` fact it: re-renders the site (only over a file whose first
line is this plan's stamp, else refused before any write), runs the web server's configuration
test as root (failure: previous site restored, refused, drop-ins and record untouched), reloads
the web server, renders the drop-ins (`DEDALO_PROXY_BODY_LIMITS`) from the SAME caps, and last
writes them into `state.json` `preflight.host.facts.bodyCaps`. Unchanged caps: no site write, no
configtest, no reload. Reader-visible: the verb's report gains `site` (path or null) and one
`rendered  <site> (the body caps in private/.env)` line; the check_config error sentence names
`--refresh-units` for a production instance; catalog prose for both caps + the record key names
the one path. Gate: `test/unit/refresh_units_verb_native.test.ts` (owner ruling 2026-12-06 #1:
3 legs). Mutants red: no site render, no persist, persist before the site, no restore, no stamp
check, no configtest, drop-ins from the recorded caps.

Same day (review of 8e92285734/bb8b0530df #2): the catalog entry of `DEDALO_PROXY_BODY_LIMITS` is
`emptyIsUnset: true` — an EMPTY value is "no record, no check" (before: a malformed-record line).
The live-card gate's unset leg sets it empty, which shadows readEnv's `../private/.env` fallback,
and asserts `readOptionalString` reads undefined; mutant (flag dropped) red.

## Addendum 2026-12-06 — review of 61fbefb4c6 (S3 #3–#6)

`--refresh-units`, body-caps half (`src/core/install/host/production/body_caps_refresh.ts`, `refresh_units_cli.ts`):
- **`private/.env` that is there but cannot be read as one is a refusal, not the defaults.**
  Absent means the defaults. A symlink, a non-regular file, a file past `ENV_READ_MAX_BYTES`
  (1 MiB) or an unreadable one refuses with `install.state_conflict`, as does one that does not
  parse (`EnvFileSyntaxError`). The sentence names the file and why ("… nothing re-rendered").
  The refusal comes before any write, so the site, the drop-in and the record keep the raised
  cap. Before this, such a file was read as the defaults and the refresh LOWERED the site, the
  drop-in and the record.
- **Every root spawn of the verb is bounded.** `ROOT_COMMAND_TIMEOUT_MS` = 120 s, SIGKILL.
  `runRootCommand` answers 124 with `<argv0> did not finish within N s (killed)`, so a hung
  configtest restores the previous site and refuses. The verb's `systemctl` refuses when it
  times out.

Gates (`test/unit/refresh_units_verb_native.test.ts`, 30):
- the raise is judged for nginx AND Apache (each flavor's root configtest, then its own
  service's reload) and for the JSON-auth cap alone;
- the report's `rendered <site> (the body caps in private/.env)` line and the `next` reload
  clause are asserted, and are absent on the unchanged rerun;
- a hung configtest (a real `sleep`, killed at a 200 ms bound) restores the site;
- the record vanishing mid-refresh gives its sentence;
- an unreadable `.env` refuses with nothing written, in four forms: symlink, oversize,
  directory, unparsable. Control: absent means the defaults.

Mutants red: unreadable read as defaults; unparsable read as defaults; no timeout; reload always
nginx; JSON cap ignored; site line dropped.

## Addendum 2026-12-24 — the lines are in the payload too: `data.findings` (RDA-936)

`check_config`'s payload has one more key, `findings: string[]`: the same lines as the envelope's `errors`, `[]`
when there are none. It is in `get_value` and in the eager (folded-card) value, which carries no envelope of its
own, so the folded card turns red and lists them without being opened. `errors` and `msg` are unchanged.
This replaces the sentence "`data` (the payload) is unchanged; the eager (folded-card) value is unchanged".

Gate: `proxy_body_limits_check_native` (d); mutant (empty `findings`) red.
