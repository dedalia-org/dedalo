#!/bin/sh
# Dédalo backup set — THE FAILURE ALARM. Run by dedalo-backup-alert@.service, which
# deploy/dedalo-backup.service names in `OnFailure=`.
# The root site-builder store has its OWN alarm unit, root like the store
# (RCX-243: the installer's dedalo-backup-site-builder-alert@.service; RCY-190:
# the hand-install set's deploy/dedalo-backup-site-builder-alert.service): <failed
# unit> and the state dir are that store's, so the file names the unit that failed
# and only its own success removes it — never the instance set's 4-store success,
# which clears only the instance's own state dir.
#
# WHY IT EXISTS (P0-13, 2026-08-30). Before this there was no `OnFailure=` and no
# notification anywhere in deploy/. A nightly backup that fails silently is WORSE
# than no backup at all, because it is believed: the panel says a recent backup
# exists, the operator authorises a code update or a risky import on the strength
# of it, and the absence is discovered only at the one moment it cannot be fixed.
#
# WHO IS BEING TOLD. A museum sysadmin, often part-time, with no monitoring stack,
# no alerting pipeline and no dashboard anybody watches. So this uses only what is
# already on the machine, and it tells them in three places at once, because the
# one thing that must not happen is the message going only somewhere nobody looks:
#
#   1. A FILE, BACKUP_FAILED, in the backup state directory — the place a person
#      goes when they think about backups at all, and the one signal that survives
#      a reboot, an unread journal and a rotated log. It is also machine-readable
#      by anything added later (a check script, a monitoring agent, the engine's
#      own maintenance panel) without inventing a protocol for it. The successful
#      run REMOVES it (deploy/dedalo-backup-step.sh), so its presence always means
#      "the last run failed", never "it failed once, months ago".
#   2. SYSLOG at crit, via `logger` — it lands in the journal and in whatever the
#      host already forwards, and `journalctl -p crit` is the standard first look.
#   3. `wall` — a broadcast to every logged-in terminal. It costs nothing, needs no
#      configuration whatsoever, and is seen by the person who is actually at the
#      machine.
#
# And, OPT-IN, local mail through sendmail if the host has one — the habit cron
# gave every sysadmin. ONE setting serves EVERY alarm unit on the host (RCY-200:
# the site-builder alarms are other units, and a `systemctl edit` drop-in on
# dedalo-backup-alert@.service never reached them, so their failures stopped being
# mailed): the file every alarm unit names with --mail-conf,
#
#     /etc/dedalo/backup-alert.conf     (root:root 0644)
#     DEDALO_BACKUP_MAILTO=collections@museum.example
#
# READ, never sourced (one line, one key — nothing in it runs), and only when it
# is a regular file owned by root (or by the account the alarm runs as) that no
# group or other can write: a file the service user could write must never choose
# where a root alarm's journal lines are mailed. The older per-unit setting —
# DEDALO_BACKUP_MAILTO in the alarm's own environment (`systemctl edit
# dedalo-backup-alert@.service`) — still works and wins where it is set; it never
# reached the site-builder alarms, the file does.
# Deliberately NOT a key in ../private/.env: that file is append-only and
# documented-keys-only (a new key belongs in the typed catalog under src/config/),
# it is the service user's to write, and this alarm must keep working even when
# the engine cannot start.
#
# Usage: dedalo-backup-alert.sh [--mail-conf <file>] <failed unit name>
set -u # no -e: the alarm tries all three channels, and one that fails must not silence the others

MAIL_CONF=''
if [ "${1:-}" = '--mail-conf' ]; then
	MAIL_CONF=${2:-}
	# `shift 2` past the end is a special-builtin error, which ends the shell
	if [ "$#" -ge 2 ]; then shift 2; else shift; fi
fi
UNIT=${1:-dedalo-backup.service}
STATE_DIR=${DEDALO_BACKUP_STATE_DIR:-/opt/dedalo/backups}
WHEN=$(date '+%Y-%m-%d %H:%M:%S%z')
HOSTNAME_=$(hostname 2>/dev/null || echo unknown-host)

SUMMARY="DEDALO BACKUP FAILED on $HOSTNAME_ at $WHEN ($UNIT). This machine has no verified restore point from this run."

# The journal is where the reason is; quoting the last lines of it into the file
# means the operator gets the WHY in the same place as the WHAT, without knowing
# journalctl. Missing journalctl (a container, a non-systemd host) is not an error:
# the alarm still fires, it just carries less detail.
DETAIL=$(journalctl -u "$UNIT" -n 40 --no-pager 2>/dev/null || echo '(journalctl is not available on this host)')

if mkdir -p "$STATE_DIR" 2>/dev/null; then
	{
		printf '%s\n\n' "$SUMMARY"
		printf 'What to do:\n'
		printf '  1. journalctl -u %s -n 200      # why it failed\n' "$UNIT"
		printf '  2. fix it, then: systemctl start %s\n' "$UNIT"
		printf '  3. this file disappears by itself on the next run in which EVERY store succeeds\n\n'
		printf 'Last journal lines:\n%s\n' "$DETAIL"
	} > "$STATE_DIR/BACKUP_FAILED" 2>/dev/null ||
		echo "dedalo-backup-alert: cannot write '$STATE_DIR/BACKUP_FAILED'" >&2
else
	echo "dedalo-backup-alert: cannot create the state directory '$STATE_DIR'" >&2
fi

command -v logger >/dev/null 2>&1 && logger -p daemon.crit -t dedalo-backup "$SUMMARY"
command -v wall >/dev/null 2>&1 && echo "$SUMMARY" | wall 2>/dev/null

# Is the mail file one this alarm may trust? A regular file (no link, no FIFO),
# owned by root or by this account, writable by neither group nor other.
mail_conf_trusted() {
	[ -f "$1" ] && [ ! -L "$1" ] || return 1
	[ -n "$(find "$1" -prune \( -user 0 -o -user "$(id -u)" \) ! -perm -020 ! -perm -002 -print 2>/dev/null)" ]
}

# The recipient: the alarm's own environment first (the older per-unit setting),
# else the one host-wide file. Its first DEDALO_BACKUP_MAILTO= line, read bounded,
# one pair of surrounding quotes dropped.
mail_recipient() {
	if [ -n "${DEDALO_BACKUP_MAILTO:-}" ]; then
		printf '%s' "$DEDALO_BACKUP_MAILTO"
		return
	fi
	[ -n "$MAIL_CONF" ] && [ -e "$MAIL_CONF" ] || return 0
	if ! mail_conf_trusted "$MAIL_CONF"; then
		echo "dedalo-backup-alert: IGNORED $MAIL_CONF — not a regular file owned by root, or writable by group/other; no mail is sent" >&2
		return 0
	fi
	head -c 4096 "$MAIL_CONF" 2>/dev/null |
		sed -n 's/^[[:space:]]*DEDALO_BACKUP_MAILTO=[[:space:]]*//p' | head -n 1 |
		sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# sendmail as the host's PATH finds it (systemd's default PATH holds /usr/sbin),
# else the conventional path.
mail_command() {
	command -v sendmail 2>/dev/null && return
	[ -x /usr/sbin/sendmail ] && echo /usr/sbin/sendmail
}

MAILTO=$(mail_recipient)
SENDMAIL=$(mail_command)
if [ -n "$MAILTO" ] && [ -n "$SENDMAIL" ]; then
	{
		printf 'To: %s\n' "$MAILTO"
		printf 'Subject: [Dedalo] BACKUP FAILED on %s\n' "$HOSTNAME_"
		printf 'Auto-Submitted: auto-generated\n\n'
		printf '%s\n\n%s\n' "$SUMMARY" "$DETAIL"
	} | "$SENDMAIL" -t
fi

# The alarm itself always succeeds: a failing alarm unit would only add a second,
# emptier failure on top of the one that matters.
exit 0
