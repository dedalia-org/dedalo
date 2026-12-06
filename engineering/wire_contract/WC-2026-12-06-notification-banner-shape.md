# WC-2026-12-06-notification-banner-shape — `dedalo_notification` is `{msg, class_name}` or `false` at every door

- **Date:** 2026-12-06 (RC deep audit RCX-139; lane W12).
- Code: `src/core/resolve/server_state.ts` (`currentNotification`), `src/core/resolve/environment.ts`
  (`page_globals.dedalo_notification`), `src/core/api/handlers/dd_utils_api.ts`
  (`update_lock_components_state` extension key), `client/dedalo/core/page/js/render_page.js`
  (`render_notification_msg`).

## Shape before

`set_notification` stores a bare string. `page_globals.dedalo_notification` served that string
(or `false`); the client reads `.msg`, so the banner always read "Unknown notification".
Every `update_lock_components_state` answer carried `dedalo_notification: null`; the page
publishes it on every component focus/blur and section navigation, so any activity cleared the
banner. The message rendered through `inner_html`.

## Shape after

Both doors serve `currentNotification()`: `{ msg: <the stored string>, class_name: 'warning' }`
while a non-blank message is set, else `false` (never `null`, never a bare string). The client
renders only that shape — `msg` as TEXT (`text_content`), `class_name` filtered to
`[a-z0-9_ -]`; any other value is no banner (logged), never a placeholder. Storage unchanged
(`ts_state.json` `notification`: string | false).

Gates: `test/unit/notification_banner_shape_native.test.ts` (environment + the real lock handler,
set / unset / blank), `client/dedalo/test/client/js/test_page.js` ('PAGE notification banner (RCX-139)').
