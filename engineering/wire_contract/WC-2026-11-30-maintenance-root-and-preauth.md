# WC-2026-11-30-maintenance-root-and-preauth — maintenance switches are root's; pre-auth doors under maintenance

- **Date:** 2026-11-30 (owner ruling D5; RC deep audit `audits/2026-11-29_rc_deep/`
  RCX-138, RCX-290, RCX-292).
- **Decision:** D5 + W4 remediation. Gates:
  `test/unit/update_door_precondition_class_tripwire.test.ts` (superuser_state leg),
  `test/unit/maintenance_preauth_doors_native.test.ts`.
- **Shape before (TS):**
  - `check_config.set_maintenance_mode` / `set_notification` were
    `reversible_admin`: any user passing the maintenance-area rule could switch
    maintenance or the banner (the client and docs said root);
  - an anonymous `request_password_reset` / `confirm_password_reset` ran under
    maintenance (a dd133 write + TM row in the window maintenance keeps
    write-free);
  - gate 2b refused EVERY action of a non-root session, `login` and `quit`
    included: a browser holding one could neither log in as root nor log out.
- **Shape after (TS):**
  - new door class `superuser_state` (door_class.ts): both switches answer a
    non-root caller `perm.superuser_required` (coordinates.door), before the
    state moves;
  - an anonymous pre-auth action not declared `idempotent` in
    `ACTION_IDEMPOTENCY` (today: the two reset doors) answers `auth.maintenance`
    (401) while maintenance is on — derived, so a new pre-auth write is held by
    default; `login` and `change_lang` stay open;
  - a non-root session under maintenance may still call
    `MAINTENANCE_OWN_SESSION_ACTIONS` (`login`, `quit`, `get_login_context`,
    `change_lang`); every other action is still `auth.maintenance`.
- **Client half (2026-11-30, W4 review #3):** the login panel's recovery-code
  request (`render_login.js` reset_request_handler) branches on
  `request_failed(api_response)`: a refused request (`auth.maintenance`) shows
  its error and stays on the request view — never "code sent" with no
  `reset_id`. The confirm handler already rendered `error_text`. Gate: client
  suite `test_login_reset_refusal`.
- **Reason:** D5 (root-only); maintenance means no writes; a held session must
  be able to leave and let root in.
- **Gate reconciliation:** no parity fixture exercises maintenance; TS-native.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
