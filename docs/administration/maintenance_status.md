# Maintenance mode

> See also: [Management and maintenance](index.md) · [Updates](updates/index.md)

Before a new installation or a database upgrade of the Dédalo server, it is highly recommended to change the Dédalo state to "maintenance". This prevents data changes, conflicts and user interaction with new features before they are ready.

Maintenance state closes login to all users, including general administrators; only the root user can enter the work system.

The `set_maintenance_mode` and `set_notification` actions (`check_config`
widget, `src/core/area_maintenance/widgets/check_config.ts`) persist to the
server's own `../private/ts_state.json` (`setServerState()` in
`src/core/resolve/server_state.ts`). Enforcement is in several places, and all of
them matter:

- **New logins** — `login()` (`src/core/security/auth.ts`) refuses every
  non-superuser with "Server under maintenance. Please try again later."
- **Existing sessions** — the dispatcher re-checks maintenance on **every
  request** (gate 2b, AUTH-05) and refuses any session that is not root with
  HTTP 401, error code `auth.maintenance` (not `auth.not_logged`: the session is
  still valid, the server is closed). Without this, a session minted *before* maintenance
  was switched on would keep writing to the matrix tables during a data-version
  migration — the exact corruption window the gate closes.
- **Media files** — on an install whose media is protected, the web server
  serves the files and authorises each request by a per-session marker file.
  Switching maintenance on removes the marker of every session except root's,
  so editors who are still logged in cannot read protected images, audio,
  video or documents while it lasts. Switching it off puts the markers back,
  and editors get their media again without logging in.

- **Tools over the Model Context Protocol** — an MCP server an administrator
  runs on the command line has no web session, so its tools ask for the
  maintenance state themselves, on every call (`runTool()` in
  `src/ai/mcp/registry.ts`). Every tool is refused with `auth.maintenance`, the
  ones that only read included, as they are over HTTP. The server does not need
  a restart when maintenance is switched on or off.

Only `section_id = -1` (root) passes any of these checks. Only root can switch
maintenance mode or the notification banner on or off: an administrator who
can open the maintenance area is refused (`perm.superuser_required`).

Two things stay reachable while maintenance mode is on:

- **Logging in and out.** A browser that still holds a non-root session can log
  out, and can log in as root. Any other login gets the maintenance message,
  whether or not the password is right.
- **Anonymous reads.** The login page, its language selector and the update
  servers' status answers still work without a session.

The password-recovery forms (request a code, set a new password) are refused
during maintenance: they change a stored password.

## Alert to users

**Switching to maintenance mode stops non-root users at their very next
request.** Their sessions are not deleted, but every action is refused: the
page stays open and looks editable, yet each request — a save included — fails
with a "The server is under maintenance" toast (the client has no re-login stop
for `auth.maintenance`). Anything unsaved on screen at that moment is at risk.

Alert all users **before** switching to maintenance mode, and give them time to
save. Lifting maintenance restores them without a re-login — their session rows
were never destroyed, so the next request simply passes the gate again, provided
the session has not meanwhile hit one of its own
[expiry clocks](../core/system/login.md).

The `set_notification` action works the same way as maintenance mode: it
writes the `check_config` widget's `notification` field to `ts_state.json`
— a string message, or `false`/empty to disable it.

To alert users, follow these steps:

1. Log in as `root`

2. Go to the maintenance, and locate the `Check config` panel.

    ![Check panel](assets/2052409_192635_check_status_panel.png)

3. Set an alert notification for the users.

    Write something like:
    "The system will shut down in a few minutes for maintenance updates. Please save any unsaved work and log out as soon as possible."

4. Click `Activate notification` to set the alert.

    The message appears as a banner at the top of every page for every logged-in user, as you
    typed it (plain text), and stays there while they work. Click `Remove notification` to take
    it down.

??? note "Doing it without the UI (advanced)"

    The user notification is runtime **state**, not configuration. The
    `Activate notification` button writes to `../private/ts_state.json` for
    you (and clears the field when you deactivate it), via `setServerState()`
    in `src/core/resolve/server_state.ts`.

    If you must set it headlessly (e.g. recovery, no UI access), you can edit
    the file directly — but note it is normally machine-written, so the UI is
    the supported path. Change only the `notification` value and leave every
    other key of the file as it is. It is a plain string (or `false` to disable
    it):

    ```json
    "notification": "The system will shut down shortly for maintenance updates — please save your work and log out."
    ```

    The file must stay valid JSON, without comments: a file that cannot be read puts
    the server in maintenance mode until it is repaired.

All users will see the message in all Dédalo pages:

![alert to users](assets/20230910_115114_alert_to_user.png)

When the user see this alert the user can save his work and logout. Dédalo will work normally.

You can check what users are active in the Maintenance panel "lock components status" (press the `Refresh` button to show changes) — served by `dispatchLockComponentsActions` (`get_active_users`/`force_unlock_all_components`) in `src/core/area_maintenance/widgets/lock_components.ts`.

![show active user edition](assets/20230910_120014_active_user_panel.png)

and we recommended check the activity section:

![see the activity section](assets/20230910_115817_activty.png)

The first rows will be the last users actions.

## Changing to maintenance mode

To change the Dédalo status to maintenance follow this steps:

1. log in as root.

2. Go to the maintenance panel, and locate the `Check config` panel.

    ![Check panel](assets/2052409_192635_check_status_panel.png)

3. Click the `Activate maintenance mode` button.

    This writes `maintenance_mode: true` to `../private/ts_state.json`.

??? note "Doing it without the UI (advanced)"

    Maintenance mode is runtime **state**, not configuration. The `Activate
    maintenance mode` button writes to `../private/ts_state.json` for you
    (and sets it back when you deactivate).

    If you must toggle it headlessly (e.g. recovery, no UI access), you can
    edit the file directly — but note it is normally machine-written, so the
    UI is the supported path. Change only the value of `maintenance_mode`
    (`true` or `false`) and leave every other key of the file as it is:

    ```json
    "maintenance_mode": true
    ```

    The file must stay valid JSON, without comments: a file that cannot be read
    puts the server in maintenance mode, with media closed to anonymous visitors,
    until it is repaired.

    The server obeys the edit at the next request, but protected **media** does
    not follow it at once: the button also removes or puts back the media markers
    of the open sessions, and a hand edit does not. The server corrects them at
    its next hourly check, or about five minutes after a restart. Until then an
    editor already logged in may still read protected media after you switch
    maintenance on, and may be refused it after you switch it off.

While maintenance mode is active, non-superuser logins are refused and users are unable to log in. Only the root user is able to log in. Sessions already open when maintenance mode is switched on are not deleted, but every request they make is refused until maintenance mode is switched off.

![User login is not allowed](assets/20230910_122431_login_not_allowed.png)

