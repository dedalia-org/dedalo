# WC-2026-12-06-check-config-proxy-body-limits — check_config reports web-server body limits that no longer fit the engine's caps

- **Date:** 2026-12-06 (owner ruling on the review of 48cc75432b / 0929d8f88a; RCX-001 / D2 follow-up; lane W8).
- Code: `src/core/area_maintenance/widgets/proxy_body_limits_check.ts` (`proxyBodyLimitErrors`,
  `liveProxyBodyLimitErrors`), called from `check_config.ts` `computeCheckConfig`; the record:
  `src/core/install/host/web/body_limits.ts` `PROXY_LIMITS_KEY` / `formatProxyBodyLimits` /
  `parseProxyBodyLimits`, written by `systemd/render.ts` `serverDropin` and both root compose files.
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

No new key in the envelope, no new error code: the lines ride the card's existing `errors` list,
which the vendored client already renders.

## Gates

`test/unit/proxy_body_limits_check_native.test.ts` — the record form; the comparison; the record
equals the render (production drop-in vs its own site, at a raised fact and a pre-fact state;
each compose record vs the stack's nginx render); the live card through `dispatchGetWidgetValue`.
Mutants red: card not wired, drop-in ignores caps, units ignore the fact, a compose record off by
one value, a lowered cap not reported.
