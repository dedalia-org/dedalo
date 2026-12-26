// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global get_label */
/*eslint no-undef: "error"*/



// imports
	import {format_label} from '../../../../common/js/common.js'
	import {ui} from '../../../../common/js/ui.js'
	import {item_release} from './update_code_channel.js'



/**
* RENDER_UPDATE_STATUS
* The update_code panel's STATUS half: what an operator needs to know before
* pressing a button that replaces the code tree, and — on a code master — before
* publishing a release other installations will install.
*
* It renders `value.consumer` (server: core/update/status.ts) — readiness,
* provenance, last update, restore points. The code-server readout moved to the
* serve_code widget (2026-09-28), which imports the row helpers exported here
* (section / fact_row / check_row / verdict / release_facts / channel_label) so both panels speak one
* layout vocabulary.
*
* On a CONTAINER installation (`consumer.image`, 2026-10-09) it also renders the
* "Image updates" block — the image source, the opt-in host updater, the pending
* request and the last outcome — and folds the tree-swap readiness, which that
* installation does not use, under its own title.
*
* THE CONTRACT WITH THE SERVER: the server sends check IDS and FACTS, never
* sentences. Every word here comes from the label catalog, keyed by check id
* (`update_code_check_<id>`), so a check the server adds tomorrow renders with
* its id until someone writes its label — visibly incomplete, never invented.
* Details are values (a path, a count, a version, an hour count) and are always
* set as TEXT, never HTML: several of them are operator-controlled paths.
*
* State vocabulary (mirrors StatusCheck.state): ok / warn / blocked / unknown.
* `blocked` means the update pipeline WILL refuse on this account — the panel's
* headline verdict is simply whether any check is blocked.
*/



/**
* STATE_CHIP
* One state pill, in the SHARED widget_kit severity vocabulary
* (`area_maintenance/css/widget_kit.less`: .dd_badge + pill_ok / pill_warning /
* pill_danger, calm by default and coloured only where action is needed). A
* parallel chip system local to this widget would drift from every other
* maintenance panel, so there is none — `unknown` is a NEUTRAL pill: muted,
* because "not decidable here" is information, not an alarm, but the same
* shape as its neighbours so a column of states lines up.
* @param {string} state - 'ok' | 'warn' | 'blocked' | 'unknown'
* @returns {HTMLElement}
*/
const state_chip = function(state) {

	const pills = {
		ok		: 'dd_badge pill_ok',
		warn	: 'dd_badge pill_warning',
		blocked	: 'dd_badge pill_danger',
		unknown	: 'dd_badge pill_neutral'
	}
	const words = {
		ok		: get_label.update_code_state_ok || 'ok',
		warn	: get_label.update_code_state_warn || 'warning',
		blocked	: get_label.update_code_state_blocked || 'blocked',
		unknown	: get_label.update_code_state_unknown || 'unknown'
	}

	return ui.create_dom_element({
		element_type	: 'span',
		class_name		: pills[state] || 'dd_badge',
		text_content	: words[state] || state
	})
}//end state_chip



/**
* SECTION
* A titled block inside the panel.
* @param {HTMLElement} parent
* @param {string} title
* @returns {HTMLElement} the block's body, ready to receive rows
*/
export const section = function(parent, title) {

	const block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'status_block',
		parent			: parent
	})
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_eyebrow',
		text_content	: title,
		parent			: block
	})

	return ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: block
	})
}//end section



/**
* FOLD_STORAGE_PREFIX
* One localStorage key per fold (`dedalo.update_code.fold.<key>` → '1'|'0'):
* the operator's own reading preference, origin-scoped like the server picker's
* `dedalo.update_code.server`. Private-mode browsers throw on access, so both
* sides are guarded and degrade to "no memory" (folded).
*/
const FOLD_STORAGE_PREFIX = 'dedalo.update_code.fold.'

const read_fold = function(key) {
	try {
		const stored = window.localStorage.getItem(FOLD_STORAGE_PREFIX + key)
		return stored==='1' ? true : (stored==='0' ? false : null)
	} catch (_error) {
		return null
	}
}
const store_fold = function(key, open) {
	try {
		window.localStorage.setItem(FOLD_STORAGE_PREFIX + key, open ? '1' : '0')
	} catch (_error) {
		// no memory available — the fold still works for this visit
	}
}//end store_fold



/**
* FOLD_SECTION
* A titled block that FOLDS: a native <details> whose <summary> carries the
* eyebrow plus a one-line hint (the facts an operator needs without opening it),
* and whose body is the usual .dd_readout. The panel exposes the action and the
* verdict; the reference facts live one click away.
*
* Open state is the operator's, remembered per key. `force_open` opens it for
* THIS render only (a state that needs attention — e.g. a last update still
* pending) without overwriting the remembered preference: only a click stores.
* Stored from `toggle`, skipping the one the initial programmatic open queues.
*
* @param {HTMLElement} parent
* @param {string} key - storage key suffix
* @param {string} title
* @param {Object} [options]
* @param {string|null} [options.hint] - text after the eyebrow (TEXT, never HTML)
* @param {boolean} [options.force_open]
* @returns {{block:HTMLElement, summary:HTMLElement, body:HTMLElement}}
*/
export const fold_section = function(parent, key, title, options) {

	const opts = options || {}

	const block = ui.create_dom_element({
		element_type	: 'details',
		class_name		: `status_block dd_fold fold_${key}`,
		parent			: parent
	})
	if (opts.force_open===true || read_fold(key)===true) {
		block.open = true
	}

	const summary = ui.create_dom_element({
		element_type	: 'summary',
		parent			: block
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'dd_eyebrow',
		text_content	: title,
		parent			: summary
	})
	if (opts.hint) {
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'dd_fold_hint',
			text_content	: opts.hint,
			parent			: summary
		})
	}
	// `toggle` covers pointer AND keyboard (the summary is the native control)
	// but also fires, queued, for the programmatic open above: that first event
	// is the render's, not the operator's, so it is skipped — a forced open
	// never overwrites the remembered preference.
	let skip_render_toggle = block.open
	block.addEventListener('toggle', () => {
		if (skip_render_toggle) {
			skip_render_toggle = false
			return
		}
		store_fold(key, block.open)
	})

	const body = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: block
	})

	return { block, summary, body }
}//end fold_section



/**
* CHECK_COUNTS
* Per-state count chips for a folded check list: "9 ok · 1 warning · 2 unknown",
* in the same pill vocabulary as each row, so the closed fold still says whether
* opening it is worth the click.
* @param {HTMLElement} parent
* @param {Array} checks
*/
export const check_counts = function(parent, checks) {

	const counts = {}
	checks.forEach(check => { counts[check.state] = (counts[check.state] || 0) + 1 })
	;['blocked', 'warn', 'unknown', 'ok'].forEach(state => {
		if (!counts[state]) {
			return
		}
		const chip = state_chip(state)
		chip.textContent = `${counts[state]} ${chip.textContent}`
		parent.appendChild(chip)
	})
}//end check_counts



/**
* The three build channels, in the order the readout lists them: the stable
* release, the prerelease (a `vX.Y.Z-beta.N` tag, published like a release —
* RELEASE_IDENTITY_DESIGN §2.8), the developer build of `master`.
*/
export const CHANNELS = ['master', 'prerelease', 'dev']

/** What a channel is CALLED (the badge vocabulary, reused as a fallback title). */
export const channel_label = function(channel) {
	if (channel==='master') {
		return get_label.update_code_channel_master || 'published'
	}
	if (channel==='prerelease') {
		return get_label.update_code_channel_prerelease || 'prerelease'
	}
	return get_label.update_code_channel_dev || 'developer'
}//end channel_label



/**
* RELEASE_FACTS
* One archive's facts into a value cell: file name, size · date, the channel
* badge, and the missing-sidecar warning. ONE writer for both the per-channel
* rows and the other-versions list — they showed the same facts through two
* code paths, which is how the 'developer (not offered)' wording survived in
* one of them after the dev channel started offering exactly those builds.
*
* @param {HTMLElement} value - the .dd_v cell to fill
* @param {Object} release - {file, bytes, stamp, channel, sidecar}
* @param {Object} [mark] - THE BUILD THAT JUST RAN, when this row is its
*   artifact: `{previous}` — the facts the row showed BEFORE it (null when the
*   archive did not exist yet). A build rewrites a file IN PLACE, so the new
*   row is byte-for-byte plausible whether or not anything happened: without
*   the before-value the operator has nothing to compare against, and no way to
*   tell a build that wrote from one that did not.
*/
export const release_facts = function(value, release, mark) {

	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'build_file_name mono',
		text_content	: release.file,
		parent			: value
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'build_file_meta',
		text_content	: `${format_bytes(release.bytes)} · ${format_stamp(release.stamp)}`,
		parent			: value
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: release.channel==='master' ? 'dd_badge pill_ok' : 'dd_badge',
		text_content	: channel_label(release.channel),
		parent			: value
	})
	// a missing sidecar means a consumer has no digest to verify against
	if (release.sidecar!==true) {
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'dd_badge pill_warning',
			text_content	: get_label.update_code_sidecar_missing || 'no sha256 sidecar',
			parent			: value
		})
	}

	// THE VERDICT ON THE BUILD THAT JUST RAN — present only on the row whose
	// button was pressed, and only until the next render of this half.
	if (mark) {
		const previous	= mark.previous || null
		// The STAMP is the evidence. A build rewrites the archive, so a stamp
		// that did not move means the file on disk is the one already there;
		// saying "updated" then would be a claim the disk does not support.
		const wrote		= previous===null || previous.stamp!==release.stamp
		value.classList.add(wrote ? 'built_updated' : 'built_unchanged')
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: wrote ? 'dd_badge pill_ok build_verdict' : 'dd_badge pill_warning build_verdict',
			text_content	: wrote
				? (get_label.update_code_build_updated || 'updated just now')
				: (get_label.update_code_build_unchanged || 'unchanged: the build wrote no new file'),
			parent			: value
		})
		// …and the value it replaced — but ONLY THE PART THAT MOVED. Repeating
		// the facts unchanged ("173 MB · 28/08/2026, 11:41:43" above,
		// "was 173 MB · 28/08/2026, 11:41:12" below) buries the one figure the
		// operator is here to read in three that did not change. So: the size
		// appears only when it differs, and the date only when the build crossed
		// midnight — otherwise the time of day carries the whole difference.
		const previous_text = (() => {
			if (previous===null) {
				return get_label.update_code_not_built || 'Not built yet'
			}
			// nothing moved: the `unchanged` badge above IS the statement, and a
			// before-value identical to the value above it would be pure noise.
			if (!wrote) {
				return null
			}
			const parts = []
			if (previous.bytes!==release.bytes) {
				parts.push(format_bytes(previous.bytes))
			}
			parts.push(same_day(previous.stamp, release.stamp)
				? format_time(previous.stamp)
				: format_stamp(previous.stamp))
			return parts.join(' · ')
		})()
		if (previous_text!==null) {
			ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'build_file_previous',
				text_content	: (get_label.update_code_build_previous || 'was %s')
					.replace('%s', previous_text),
				parent			: value
			})
		}
	}

	return value
}//end release_facts



/**
* FACT_ROW
* A plain key/value row (no state).
* @param {HTMLElement} parent
* @param {string} k
* @param {string|null} v
* @param {boolean} [mono]
* @returns {HTMLElement}
*/
export const fact_row = function(parent, k, v, mono) {

	const row = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_row',
		parent			: parent
	})
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_k',
		text_content	: k,
		parent			: row
	})
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: mono ? 'dd_v mono' : 'dd_v',
		text_content	: (v===null || v===undefined || v==='') ? '—' : String(v),
		parent			: row
	})

	return row
}//end fact_row



/**
* DISK_SPACE_TEXT
* The `disk_space` line's FACT, in words: `<available>/<required>` bytes
* ("932 GB free · about 1.2 GB needed"), or a reason id (measuring /
* unmeasurable / superuser_required), or — an older server — the bare
* available byte count.
* @param {string} detail
* @returns {string}
*/
const disk_space_text = function(detail) {
	const [available, required] = detail.split('/')
	if (isFinite(Number(available)) && available!=='') {
		const free = format_bytes(Number(available)) + ' ' + (get_label.update_code_free || 'free')
		return (required!==undefined && isFinite(Number(required)))
			? free + ' · ' + (get_label.update_code_space_needed || 'about %s needed').replace('%s', format_bytes(Number(required)))
			: free
	}
	return get_label['update_code_space_' + detail] || detail
}//end disk_space_text



/**
* DATA_VERSION_FACT
* The `data_version` line's FACT, parsed: the server sends
* `<state>/<installed>/<code>` (core/update/status.ts dataVersionCheck) —
* `state` is the data-version verdict (ok | pending | ahead | unreachable |
* unknown), `installed` is empty when the database could not be read.
* @param {string} detail
* @returns {{state:string, installed:string, engine:string}}
*/
export const data_version_fact = function(detail) {
	const [state, installed, engine] = String(detail ?? '').split('/')
	return {
		state		: state || 'unknown',
		installed	: installed || '',
		engine		: engine || ''
	}
}//end data_version_fact



/**
* DATA_VERSION_TEXT
* That fact, in words: the installed version when it is the one this code
* declares; else the state's own sentence (`update_code_data_version_<state>`,
* the versions in its placeholders) — for `unreachable`, a database of an
* earlier major version that no update of this engine starts from. An unknown
* state shows the raw fact rather than nothing.
* @param {string} detail
* @returns {string}
*/
export const data_version_text = function(detail) {
	const fact = data_version_fact(detail)
	if (fact.state==='ok') {
		return fact.installed
	}
	const label = get_label['update_code_data_version_' + fact.state]
	return label ? format_label(label, fact) : String(detail)
}//end data_version_text



/**
* CHECK_ROW
* One readiness line: label (by check id), state chip, and the server's fact.
* A `note` label — `<prefix>_note_<id>` — is rendered underneath, but ONLY
* when the check is not ok: an operator reading a green panel does not need the
* explanation of a failure that did not happen.
* The label PREFIX defaults to `update_code` (update_code and serve_code share
* the `update_code_check_*` keys); another panel speaking the same StatusCheck
* vocabulary passes its own (publication_hosts → `publication_hosts_check_*`).
* @param {HTMLElement} parent
* @param {{id:string, state:string, detail:string|undefined}} check
* @param {string} [label_prefix='update_code']
* @returns {HTMLElement}
*/
export const check_row = function(parent, check, label_prefix='update_code') {

	const row = ui.create_dom_element({
		element_type	: 'div',
		class_name		: `dd_row check_row state_${check.state}`,
		parent			: parent
	})

	// label by id — an unlabelled check shows its id rather than nothing
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_k',
		text_content	: get_label[label_prefix + '_check_' + check.id] || check.id,
		parent			: row
	})

	const value = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_v',
		parent			: row
	})
	value.appendChild(state_chip(check.state))

	// WHAT the check looked at, when the server says. Always rendered, not only
	// on a failure: on a code server the publish checks read the RELEASE ref,
	// never the branch the operator has checked out, and a red line whose scope
	// is invisible reads as a false alarm on work they have already committed.
	if (check.scope) {
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'check_scope',
			text_content	: `${get_label.update_code_scope || 'checked against'} ${check.scope}`,
			parent			: value
		})
	}

	if (check.detail!==undefined && check.detail!==null && check.detail!=='') {
		const detail_text = check.id==='disk_space'
			? disk_space_text(String(check.detail))
			: check.id==='data_version'
				? data_version_text(String(check.detail))
				: String(check.detail)
		ui.create_dom_element({
			element_type	: 'span',
			// a sentence, not a value: the data-version fact is not set in mono
			class_name		: check.id==='data_version' ? 'check_detail' : 'check_detail mono',
			text_content	: detail_text,
			parent			: value
		})
	}

	// ONE check, SEVERAL reasons: the data-version line blocks for a database
	// behind, ahead, of an earlier major, or unreadable — each has its own why
	// and its own way out, keyed by the fact's state (`<id>_<reason>`).
	const reason = check.id==='data_version' ? data_version_fact(check.detail).state : null

	// the why, only where it helps (a state-specific note wins: one check id
	// can block and warn for different reasons)
	const note = (reason && get_label[label_prefix + '_note_' + check.id + '_' + reason])
		|| get_label[label_prefix + '_note_' + check.id + '_' + check.state]
		|| get_label[label_prefix + '_note_' + check.id]
	if (note && check.state!=='ok') {
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'check_note',
			text_content	: note,
			parent			: value
		})
	}

	// …and what to DO, on a block: `<prefix>_fix_<id>`, one step per line
	const fix = check.state==='blocked'
		? ((reason && get_label[label_prefix + '_fix_' + check.id + '_' + reason]) || get_label[label_prefix + '_fix_' + check.id])
		: null
	if (fix) {
		const fix_block = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'check_fix',
			parent			: value
		})
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'check_fix_title',
			text_content	: get_label.update_code_how_to_fix || 'How to fix it',
			parent			: fix_block
		})
		const steps = ui.create_dom_element({
			element_type	: 'ol',
			class_name		: 'check_fix_steps',
			parent			: fix_block
		})
		String(fix).split('\n').filter(Boolean).forEach(step => {
			ui.create_dom_element({
				element_type	: 'li',
				text_content	: step,
				parent			: steps
			})
		})
	}

	return row
}//end check_row



/**
* BACKUP_WAIVER_CHECK
* THE ONE PREDICATE for "this install needs the backup waiver to update".
*
* Both the readiness HEADLINE (below) and the version modal's waiver CHECKBOX
* (render_update_code.js) have to answer the same question, and they must
* answer it the same way: a headline naming a waiver the modal does not offer —
* or a checkbox the headline never warned about — is the panel/pipeline
* disagreement core/update/status.ts forbids, just wearing a different hat.
*
* It is `backup_fresh` SPECIFICALLY, never "any warning". The consumer half has
* three warn-capable checks (`backup_fresh`, `bun_pin`, `staging_clean`) and
* only the first is waivable: a leftover `.code_staging` dir or a bun-pin drift
* over a FRESH backup must not make the panel demand a waiver that nothing can
* give. Any state but `ok` counts, so a probe that threw (`unknown`) also
* offers the way through rather than stranding the operator.
*
* @param {Object} consumer - consumerStatus payload
* @returns {Object|null} the backup_fresh check when a waiver is pending, else null
*/
export const backup_waiver_check = function(consumer) {

	const check = ((consumer || {}).checks || []).find(el => el.id==='backup_fresh')

	return (check && check.state!=='ok') ? check : null
}//end backup_waiver_check



/**
* BUILD_WAIVE_BACKUP_ROW
* THE ONE waiver row of an update confirmation modal — the code modal
* (render_update_code.js) and the ontology modal (render_update_ontology.js)
* both mount it beside their action button, so the escape hatch reads, looks
* and behaves the same wherever an update refuses without a recent backup.
* It waives the DATABASE backup only; the server journals the waiver with the
* operator's user.
*
* @param {Object} check - a non-ok `backup_fresh` check ({state, detail?})
* @param {string} name - the checkbox `name`
* @returns {{row:HTMLElement, input:HTMLInputElement}}
*/
export const build_waive_backup_row = function(check, name) {

	const row = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'waive_backup_row'
	})
	// label WRAPS the input (the house pattern): the whole row is the click target
	const label = ui.create_dom_element({
		element_type	: 'label',
		class_name		: 'waive_backup_label',
		text_content	: get_label.update_code_waive_backup || 'Update without a recent database backup',
		parent			: row
	})
	const input = ui.create_dom_element({
		element_type	: 'input',
		type			: 'checkbox',
		class_name		: 'waive_backup_check',
		name			: name
	})
	label.prepend(input)
	// the age FACT, when the server measured one ('none' means no backup
	// was found at all). The server sends facts, the client the wording.
	const backup_age = Number(check?.detail)
	const note_text = (get_label.update_code_waive_backup_note || 'The database will not be restorable if the update goes wrong. Make a backup first whenever you can; every waiver is recorded in the server log with your user.')
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_note waive_backup_note state_warning',
		text_content	: Number.isFinite(backup_age)
			? ((get_label.update_code_check_backup_fresh || 'Recent database backup') + ': ' + String(backup_age) + ' h — ' + note_text)
			: note_text,
		parent			: row
	})

	return { row, input }
}//end build_waive_backup_row



/**
* VERDICT
* The headline line of a role: ready, ready-but-only-with-a-waiver, or blocked.
*
* THE THIRD STATE IS NOT DECORATION. `ready` is `!checks.some(blocked)`, and
* since 2026-08-25 the waivable gate (`backup_fresh`) reports `warn`, so an
* install with a stale or missing database backup is `ready:true` — while the
* request the Update button sends by DEFAULT (`waive_backup:false`) is still
* refused on exactly that account. A bare "Ready to update" over that install
* would over-report as loudly as the "Update blocked" it replaced, only in the
* other direction. So: ready AND a PENDING WAIVER ⇒ say the waiver is the
* condition, in the warning voice.
*
* Pending waiver, not "any warning": see backup_waiver_check above.
*
* @param {HTMLElement} parent
* @param {boolean} ready
* @param {string} ok_label
* @param {string} bad_label
* @param {string} [waived_label] - shown instead of ok_label when the role is
*   ready only because a warning is waivable (omitted ⇒ the two-state verdict).
* @returns {HTMLElement}
*/
export const verdict = function(parent, ready, ok_label, bad_label, waived_label) {

	const waived = ready===true && typeof waived_label==='string'
	const node = ui.create_dom_element({
		element_type	: 'div',
		class_name		: `dd_verdict status_verdict ${ready ? (waived ? 'state_warning' : 'state_ok') : 'state_danger'}`,
		text_content	: ready ? (waived ? waived_label : ok_label) : bad_label,
		parent			: parent
	})

	return node
}//end verdict



/**
* PANEL_CHECKS
* The checks the PANEL shows (2026-11-06, simplification for non-technical
* operators). Two are the version MODAL's concern and never appear here:
* `backup_fresh` (the modal offers its waiver, on backup_waiver_check) and
* `maintenance_mode` (the modal carries its switch, so it is no lock: the
* operator turns it on there, at any time).
* @param {Object} consumer
* @returns {Array}
*/
const MODAL_CHECKS = ['backup_fresh', 'maintenance_mode']
const panel_checks = function(consumer) {
	return ((consumer || {}).checks || []).filter(check => !MODAL_CHECKS.includes(check.id))
}//end panel_checks



/**
* PANEL_BLOCKED
* Is the update blocked by something the operator must fix OUTSIDE the modal?
* The panel's verdict and the actions hint read this, never `consumer.ready`
* (which also counts maintenance mode).
* @param {Object} consumer
* @returns {boolean}
*/
export const panel_blocked = function(consumer) {
	return panel_checks(consumer).some(check => check.state==='blocked')
}//end panel_blocked



/**
* RENDER_READINESS
* The consumer's readiness headline: the verdict, plus — only when the update
* is BLOCKED — the checks that block it. Warnings and unknowns are not alarms
* and live in the folded complete list (render_all_checks) under Details.
* ONE writer, so the panel can be re-stated from a fresher value without a
* second copy of the layout drifting from this one.
*
* A CONTAINER INSTALLATION gets no headline (null): it does not use the tree
* swap at all (its code is the image, the "Image updates" block), and
* headlining "Update blocked" over an installation whose update path is open
* is the dead end that block replaced.
*
* @param {HTMLElement} parent - the consumer status wrapper
* @param {Object} consumer - consumerStatus payload {ready, checks}
* @returns {HTMLElement|null} the block, marked so refresh_readiness can find it
*/
const render_readiness = function(parent, consumer) {

	if (consumer.image) {
		return null
	}

	const block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'status_block readiness_block',
		parent			: parent
	})

	verdict(
		block,
		!panel_blocked(consumer),
		get_label.update_code_ready || 'Ready to update',
		get_label.update_code_blocked || 'Update blocked'
	)

	// WHAT BLOCKS stays in view, with its note and fix
	const blocking = panel_checks(consumer).filter(check => check.state==='blocked')
	if (blocking.length) {
		const attention_readout = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_readout attention_checks',
			parent			: block
		})
		blocking.forEach(check => { check_row(attention_readout, check) })
	}

	return block
}//end render_readiness



/**
* RENDER_ALL_CHECKS
* The COMPLETE check list, folded, with per-state counts on its summary. On a
* container installation it is titled for what it is (the in-place update it
* does not use). Marked `.all_checks_block` for refresh_readiness.
* @param {HTMLElement} parent
* @param {Object} consumer
* @returns {HTMLElement}
*/
const render_all_checks = function(parent, consumer) {

	const checks = panel_checks(consumer)
	const fold = consumer.image
		? fold_section(parent, 'tree_swap_readiness', get_label.update_code_tree_swap_readiness || 'In-place code update (not used by this installation)')
		: fold_section(parent, 'checks', get_label.update_code_all_checks || 'All checks')
	fold.block.classList.add('all_checks_block')
	check_counts(fold.summary, checks)
	checks.forEach(check => { check_row(fold.body, check) })

	return fold.block
}//end render_all_checks



/**
* REFRESH_READINESS
* Re-state the readiness headline AND the folded check list from a FRESHER
* consumer payload, in place — the version modal re-reads the value before it
* opens, and the panel behind it must not show the same fact in another state.
*
* @param {HTMLElement} root - a node holding the panel (headline + Details)
* @param {Object} consumer - the fresh consumerStatus payload
* @returns {boolean} true when a block was found and replaced
*/
export const refresh_readiness = function(root, consumer) {

	if (!root || !consumer) {
		return false
	}
	let replaced = false
	const swap = (selector, render) => {
		const current = root.querySelector(selector)
		if (!current) {
			return
		}
		const parent = current.parentNode
		const rebuilt = render(parent, consumer)
		if (rebuilt) {
			parent.replaceChild(rebuilt, current)
		} else {
			current.remove()
		}
		replaced = true
	}
	swap('.readiness_block', render_readiness)
	swap('.all_checks_block', render_all_checks)

	return replaced
}//end refresh_readiness



/**
* FORMAT_BYTES / FORMAT_STAMP
* Local, dependency-free formatting for the disk facts. Sizes come from the
* server as raw byte counts and timestamps as epoch ms, so the operator's own
* locale decides how they read.
*/
const format_bytes = function(bytes) {
	if (typeof bytes!=='number' || !isFinite(bytes)) return '—'
	const units = ['B','KB','MB','GB','TB']
	let n = bytes
	let i = 0
	while (n>=1024 && i<units.length-1) { n = n/1024; i++ }
	return `${n<10 && i>0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`
}
const format_stamp = function(ms) {
	if (!ms) return '—'
	try { return new Date(ms).toLocaleString() } catch (e) { return String(ms) }
}
/** Time of day only — for a before-value on the SAME day as the value beside it. */
const format_time = function(ms) {
	if (!ms) return '—'
	try { return new Date(ms).toLocaleTimeString() } catch (e) { return String(ms) }
}
/** Same calendar day in the operator's own timezone. */
const same_day = function(a, b) {
	if (!a || !b) return false
	const x = new Date(a)
	const y = new Date(b)
	return x.getFullYear()===y.getFullYear() && x.getMonth()===y.getMonth() && x.getDate()===y.getDate()
}



/**
* IMAGE_COMMAND_TAG
* The image tag a manifest release item installs: its version, plus `-dev` for
* a developer item — the code server's own release names (`<v>.zip` ↔ `:<v>`,
* `<v>-dev.zip` ↔ `:<v>-dev`) — and a prerelease item's own IDENTITY
* (`<X.Y.Z-beta.N>.zip` ↔ `:<X.Y.Z-beta.N>`, never the floating `:<X.Y.Z>`,
* which names the stable release of the triple: a different image).
*
* The version is REMOTE data that ends up in a command the operator pastes into
* a root shell on the Docker host, so it is composed only from the exact
* `X.Y.Z` grammar the manifest promises; anything else answers null and no
* command is shown. Never a sanitised guess: a version that is not a version is
* not something to run.
* @param {Object} item - manifest item {version, channel?}
* @returns {string|null}
*/
export const image_command_tag = function(item) {

	// a prerelease: its identity, in the exact grammar, or nothing at all
	if (item && item.channel==='prerelease') {
		return item_release(item)
	}

	const version = String((item && item.version) ?? '')
	if (!/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/.test(version)) {
		return null
	}

	return item.channel==='dev' ? version + '-dev' : version
}//end image_command_tag



/**
* IMAGE_UPDATE_COMMAND
* The host command for one release, composed from the server's facts:
* `consumer.image.update_command` names the program and its version flag
* (core/update/image_channel.ts), the manifest item names the tag.
* @param {Object} image - consumer.image
* @param {Object} item - manifest item
* @returns {string|null} './deploy/dedalo-image-update.sh --version 7.0.1', or null
*/
export const image_update_command = function(image, item) {

	const command	= (image && image.update_command) || {}
	const tag		= image_command_tag(item)
	if (tag===null || typeof command.program!=='string' || typeof command.version_flag!=='string') {
		return null
	}

	return `./${command.program} ${command.version_flag} ${tag}`
}//end image_update_command



/**
* HOST_UPDATER_CHIP / OUTCOME_CHIP
* The two state vocabularies of the image block, mapped onto the shared pill
* scale: an alive host updater is `ok`, a stale one needs attention (`warn`),
* an absent one is information (`unknown`, muted) — it is opt-in. An outcome
* that updated is `ok`, a rollback that held is `warn`, anything else is red.
*/
const HOST_UPDATER_STATES = { alive : 'ok', stale : 'warn', absent : 'unknown' }
const OUTCOME_STATES = { green : 'ok', rolled_back : 'warn' }

// a green update whose ancillary phase (tools registry, search stores, media rules) is
// still owed (core/update/image_update_channel.ts OUTCOME_DETAILS), and what runs it again
const ANCILLARY_COMMAND = './deploy/dedalo-image-update.sh --ancillary'

/**
* IMAGE_OUTCOME_OWES
* What the operator still has to do after a recorded image update, or null.
* @param {Object} outcome - {status, detail}
* @returns {string|null}
*/
export const image_outcome_owes = function(outcome) {
	return outcome.detail==='ancillary_failed'
		? `${get_label.update_code_image_ancillary_failed || 'The new version is installed and healthy, but its tools, search stores and media rules were not all brought up to date. Run this on the Docker host, in the stack directory:'} ${ANCILLARY_COMMAND}`
		: null
}

const labelled_chip = function(state, text) {
	const chip = state_chip(state)
	chip.textContent = text
	return chip
}



/**
* RENDER_IMAGE_UPDATES
* The "Image updates" block of a CONTAINER installation: where its image comes
* from (pulled from a registry — which one, official or not — or built on the
* Docker host), the opt-in host updater's state, the pending request with its
* Cancel, and the last image update's outcome.
*
* Facts are TEXT (repository names, versions, timestamps come from the server
* and from the operator's own configuration); every word is a label.
*
* @param {HTMLElement} parent
* @param {Object} image - consumer.image (core/update/image_channel.ts ImageChannelBlock)
* @param {Object} [actions] - {on_cancel: (request) => void}
* @returns {HTMLElement}
*/
export const render_image_updates = function(parent, image, actions) {

	const block = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'status_block image_updates',
		parent			: parent
	})
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_eyebrow',
		text_content	: get_label.update_code_image_updates || 'Image updates',
		parent			: block
	})
	const readout = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_readout',
		parent			: block
	})

	render_image_source(readout, block, image.source || {})
	render_host_updater(readout, block, image.host_updater || {})
	if (image.request) {
		render_image_request(readout, image.request, actions)
	}
	if (image.last_outcome) {
		render_image_outcome(readout, image.last_outcome)
	}

	return block
}//end render_image_updates



/**
* RENDER_IMAGE_SOURCE
* Where the image comes from: the mode, the repository and whether it is one
* of Dédalo's official registries (and which), or the operator's own.
*/
const render_image_source = function(readout, block, source) {

	const mode_words = {
		pull	: get_label.update_code_image_mode_pull || 'Pulled from a registry',
		build	: get_label.update_code_image_mode_build || 'Built on the Docker host from its checkout'
	}
	fact_row(
		readout,
		get_label.update_code_image_source || 'Image source',
		mode_words[source.mode] || (get_label.update_code_image_mode_undeclared || 'Not declared by the stack')
	)

	const repository_row = fact_row(readout, get_label.update_code_image_repository || 'Repository', source.repository, true)
	if (source.repository) {
		const value = repository_row.querySelector('.dd_v')
		const official = source.official || null
		const role_words = {
			primary	: get_label.update_code_image_official_primary || 'official registry',
			mirror	: get_label.update_code_image_official_mirror || 'official mirror'
		}
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: official ? 'dd_badge pill_ok image_registry_role' : 'dd_badge image_registry_role',
			text_content	: official
				? (role_words[official.role] || String(official.role))
				: (get_label.update_code_image_custom || 'your own registry'),
			parent			: value
		})
		if (official && official.label) {
			ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'check_detail image_registry_label',
				text_content	: String(official.label),
				parent			: value
			})
		}
	}

	// building is a different trade-off, said where the choice is visible
	if (source.mode==='build') {
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_note image_build_note',
			text_content	: get_label.update_code_image_build_note || 'Each update builds the new image on the Docker host: slower than pulling, and it needs the checkout\'s git remote and the package mirrors to be reachable from there.',
			parent			: block
		})
	}
}//end render_image_source



/**
* RENDER_HOST_UPDATER
* The opt-in host updater: alive (requests can be made from this panel),
* stale (installed but not heard from), or absent (updates are run by hand on
* the Docker host — the command is in each release's row of the update list).
*/
const render_host_updater = function(readout, block, host) {

	const state = host.state || 'absent'
	const state_words = {
		alive	: get_label.update_code_host_updater_alive || 'running',
		stale	: get_label.update_code_host_updater_stale || 'not heard from recently',
		absent	: get_label.update_code_host_updater_absent || 'not installed'
	}
	const row = fact_row(readout, get_label.update_code_host_updater || 'Host updater', '')
	const value = row.querySelector('.dd_v')
	value.textContent = ''
	row.classList.add('host_updater_row', 'host_updater_' + state)
	value.appendChild(labelled_chip(HOST_UPDATER_STATES[state] || 'unknown', state_words[state] || String(state)))
	if (host.seen_at) {
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'check_detail',
			text_content	: `${get_label.update_code_host_updater_seen || 'last seen'} ${format_stamp(Date.parse(host.seen_at))}`,
			parent			: value
		})
	}
	if (state==='alive') {
		fact_row(readout, get_label.update_code_image_pinned || 'Pinned version', host.pinned, true)
		fact_row(readout, get_label.update_code_image_verify || 'Signature check', host.verify, true)
		return
	}
	ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'dd_note host_updater_note',
		text_content	: state==='stale'
			? (get_label.update_code_host_updater_note_stale || 'The host updater has not checked in for a while: requests made here would wait. Check its timer on the Docker host (systemctl status dedalo-image-updater.timer), or run the update command there.')
			: (get_label.update_code_host_updater_note_absent || 'Updates are run on the Docker host: choose a release under "Check available updates" to see its command. To request updates from this panel instead, install the host updater there (sudo ./deploy/dedalo-image-updater.sh install-units).'),
		parent			: block
	})
}//end render_host_updater



/**
* RENDER_IMAGE_REQUEST
* The request this panel recorded: waiting for the host updater, or claimed
* and running there. Only an unclaimed request can be cancelled.
*/
const render_image_request = function(readout, request, actions) {

	const state_words = {
		requested	: get_label.update_code_image_request_requested || 'waiting for the host updater',
		claimed		: get_label.update_code_image_request_claimed || 'running on the Docker host'
	}
	const row = fact_row(readout, get_label.update_code_image_request || 'Requested update', request.tag, true)
	row.classList.add('image_request_row', 'image_request_' + request.state)
	const value = row.querySelector('.dd_v')
	value.appendChild(labelled_chip('warn', state_words[request.state] || String(request.state)))
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'check_detail',
		text_content	: format_stamp(Date.parse(request.claimed_at || request.requested_at)),
		parent			: value
	})
	if (request.state!=='requested' || !actions || typeof actions.on_cancel!=='function') {
		return
	}
	const button_cancel = ui.create_dom_element({
		element_type	: 'button',
		class_name		: 'light button_cancel_image_request',
		text_content	: get_label.cancel || 'Cancel',
		parent			: value
	})
	button_cancel.addEventListener('click', (e) => {
		e.stopPropagation()
		actions.on_cancel(request)
	})
}//end render_image_request



/**
* RENDER_IMAGE_OUTCOME
* The last image update, as the host recorded it: the verdict chip, the
* version walk, and the machine detail (an id — `healthy`, `health_timeout`…).
*/
const render_image_outcome = function(readout, outcome) {

	const status_words = {
		green			: get_label.update_code_image_outcome_green || 'updated',
		rolled_back		: get_label.update_code_image_outcome_rolled_back || 'rolled back',
		rollback_failed	: get_label.update_code_image_outcome_rollback_failed || 'rollback failed',
		refused			: get_label.update_code_image_outcome_refused || 'refused',
		failed			: get_label.update_code_image_outcome_failed || 'failed'
	}
	const row = fact_row(readout, get_label.update_code_image_last_outcome || 'Last image update', '')
	row.classList.add('image_outcome_row', 'image_outcome_' + outcome.status)
	const value = row.querySelector('.dd_v')
	value.textContent = ''
	const owes	= image_outcome_owes(outcome)
	const state	= owes ? 'warn' : OUTCOME_STATES[outcome.status] || 'blocked'
	value.appendChild(labelled_chip(state, status_words[outcome.status] || String(outcome.status)))
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'check_detail mono',
		text_content	: `${outcome.from || '—'} → ${outcome.to || '—'} · ${outcome.detail}`,
		parent			: value
	})
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'check_detail',
		text_content	: format_stamp(Date.parse(outcome.recorded_at)),
		parent			: value
	})
	if (owes) {
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_note state_warning image_outcome_owes',
			text_content	: owes,
			parent			: value
		})
	}
}//end render_image_outcome



/**
* RENDER_CONSUMER_STATUS
* The half every installation has: what is running, whether it can take an
* update, what happened last time, and what it could roll back to.
* @param {HTMLElement} parent
* @param {Object} consumer - value.consumer (core/update/status.ts ConsumerStatus)
* @param {Function} [on_restore] - (point) => void, mounted on each restore
*   point's Restore button. Omitted on any surface that cannot start a job (the
*   browser suite renders this module standalone), and then no button is drawn at
*   all: an inert control on a destructive action is worse than none.
* @param {Function} [on_delete] - (point) => void, the restore point's Delete
* @param {Object} [image_actions] - {on_cancel} for the image-updates block
*   (render_image_updates); omitted ⇒ no Cancel button is drawn
* @returns {HTMLElement|null}
*/
export const render_consumer_status = function(parent, consumer, on_restore, on_delete, image_actions) {

	if (!consumer) return null

	const wrapper = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'update_status consumer_status',
		parent			: parent
	})

	// LAYOUT (2026-11-06, for non-technical operators): what is installed, then
	// only what BLOCKS or went wrong, then the actions; every other fact folds
	// under ONE closed "Details" block (.update_details — the panel render
	// moves it below the actions).
		const engine = consumer.engine || {}

	// installed version — the one fact always in view
		const installed = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'status_block installed_version',
			parent			: wrapper
		})
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'dd_eyebrow',
			text_content	: get_label.update_code_current_version || 'Current version',
			parent			: installed
		})
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'installed_version_value mono',
			text_content	: engine.engine_version || '—',
			parent			: installed
		})
		// THREE postures, not two: 'dev' now covers a working checkout AND an
		// installed developer build (a branch archive, same version as the
		// release it replaced). Naming the second one a "checkout" would send an
		// operator hunting for a git tree that is not there.
		const posture_text = engine.posture==='release'
			? (get_label.update_code_posture_release || 'Release build')
			: engine.install_channel==='dev'
				? (get_label.update_code_posture_dev_build || "Developer build (unreleased code from 'master')")
				: (get_label.update_code_posture_dev || 'Development checkout')
		// WHEN and WHERE FROM: the commit date (build stamp, or a checkout's HEAD),
		// the kind of build, and the code server its archive came from
		let source_host = null
		try { source_host = engine.install_source ? new URL(engine.install_source).host : null } catch (_error) { /* not a URL */ }
		ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'installed_version_date',
			text_content	: [
				engine.date, // the stamp verbatim (ISO with offset): exact, unambiguous
				posture_text,
				source_host
			].filter(Boolean).join(' · '),
			parent			: installed
		})

	// readiness headline (tree-swap install only) + blocking checks
		render_readiness(wrapper, consumer)

	// Details: closed on every render, the reference facts one click away
		const details = ui.create_dom_element({
			element_type	: 'details',
			class_name		: 'status_block dd_fold update_details',
			parent			: wrapper
		})
		const details_summary = ui.create_dom_element({
			element_type	: 'summary',
			parent			: details
		})
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'dd_eyebrow',
			text_content	: get_label.update_code_details || 'Details',
			parent			: details_summary
		})
		const details_body = ui.create_dom_element({
			element_type	: 'div',
			class_name		: 'update_details_body',
			parent			: details
		})

	// what is running
		// folded: version + posture ARE the summary; the provenance facts
		// (commit, archive digest, paths) are one click away
		render_all_checks(details_body, consumer)
		const installation = fold_section(
			details_body,
			'installation',
			get_label.update_code_installation || 'This installation',
			{ hint : [engine.engine_version, posture_text].filter(Boolean).join(' · ') }
		).body
		fact_row(installation, get_label.update_code_current_version || 'Current version', engine.engine_version, true)
		fact_row(
			installation,
			get_label.update_code_posture || 'Build posture',
			posture_text
		)
		fact_row(installation, get_label.update_code_current_build || 'Current build', engine.build, true)
		fact_row(installation, get_label.update_code_commit || 'Commit', engine.sha, true)
		// The installed ARCHIVE — the identity a same-version install turns on.
		fact_row(installation, get_label.update_code_install_digest || 'Installed archive', engine.install_digest, true)
		fact_row(installation, get_label.update_code_bun || 'Bun runtime', engine.bun, true)
		const tree = consumer.tree || {}
		fact_row(installation, get_label.update_code_tree_root || 'Code tree', tree.root, true)
		fact_row(installation, get_label.update_code_backup_root || 'Backup root', tree.backup_root, true)

	// image updates — a CONTAINER installation only (value.consumer.image): its
	// actual update path, so it stays in view, before Details
		if (consumer.image) {
			render_image_updates(wrapper, consumer.image, image_actions)
			wrapper.appendChild(details)
		}

	// last update — only when there has been one
		const sentinel = consumer.last_update
		if (sentinel) {
			const status_words = {
				pending			: get_label.update_code_sentinel_pending || 'pending confirmation',
				confirmed		: get_label.update_code_sentinel_confirmed || 'confirmed',
				rolled_back		: get_label.update_code_sentinel_rolled_back || 'rolled back',
				needs_restore	: get_label.update_code_sentinel_needs_restore || 'needs a restore'
			}
			// no automatic step acts on needs_restore: a human does (RDA-1415)
			const needs_restore = sentinel.status==='needs_restore'
			const chip = needs_restore ? 'blocked' : (sentinel.status==='confirmed' ? 'ok' : 'warn')
			// folded on its one-line story ("7.0.0 → 7.0.1 · confirmed") under
			// Details, but OPEN and IN VIEW (before Details) while it is not
			// confirmed: a pending or rolled-back update is the state an
			// operator has to see without asking for it
			const unconfirmed = sentinel.status!=='confirmed'
			const last_fold = fold_section(
				unconfirmed ? wrapper : details_body,
				'last_update',
				get_label.update_code_last_update || 'Last code update',
				{
					hint		: `${sentinel.previousVersion || '—'} → ${sentinel.version || '—'} · ${status_words[sentinel.status] || String(sentinel.status)}`,
					force_open	: unconfirmed
				}
			)
			if (unconfirmed) {
				wrapper.insertBefore(last_fold.block, details)
			}
			const last = last_fold.body
			fact_row(last, get_label.update_code_sentinel_from || 'Updated from', sentinel.previousVersion, true)
			fact_row(last, get_label.update_code_sentinel_to || 'Updated to', sentinel.version, true)
			fact_row(last, get_label.update_code_sentinel_when || 'When', sentinel.stamp)
			const status_row = fact_row(last, get_label.update_code_sentinel_status || 'Status', '')
			const status_value = status_row.querySelector('.dd_v')
			status_value.textContent = ''
			// a sentinel still pending is the state the rollback path acts on
			status_value.appendChild(state_chip(chip))
			ui.create_dom_element({
				element_type	: 'span',
				class_name		: 'check_detail',
				text_content	: status_words[sentinel.status] || String(sentinel.status),
				parent			: status_value
			})
			if (needs_restore) {
				fact_row(last, get_label.update_code_sentinel_backup || 'Previous code', sentinel.backupDir, true)
				ui.create_dom_element({
					element_type	: 'div',
					class_name		: 'dd_note state_danger sentinel_needs_restore',
					text_content	: get_label.update_code_sentinel_needs_restore_note || 'This update may have changed the database, so the previous code is not put back automatically. If its update run is still working, wait for it. If not, restore a database backup made before the update together with the previous code, or correct the cause and complete the update.',
					parent			: last
				})
			}
		}

	// restore points
		const points = consumer.restore_points || []
		// P2-19: a listing the server could not read whole says so — an empty or short list
		// is then NOT "None": the server names what it could not read (WC-2026-12-20-update-status-restore-points-check)
		const unread = (consumer.checks || []).find(el => el.id==='restore_points' && el.state==='unknown') || null
		const unknown_word = get_label.update_code_state_unknown || 'unknown'
		// folded on the count + the newest point (the server lists newest first)
		const restore = fold_section(
			details_body,
			'restore_points',
			get_label.update_code_restore_points || 'Restore points',
			{
				hint : points.length
					? `${points.length}${unread ? ' + ' + unknown_word : ''} · ${format_stamp(points[0].stamp)}${points[0].version ? ' · ' + points[0].version : ''}`
					: (unread ? unknown_word : (get_label.update_code_none || 'None'))
			}
		).body
		if (unread) {
			const row = fact_row(restore, unknown_word, get_label.update_code_note_restore_points_unknown || '')
			row.classList.add('restore_points_unknown')
			if (unread.detail) {
				ui.create_dom_element({
					element_type	: 'div',
					class_name		: 'check_detail mono',
					text_content	: String(unread.detail),
					parent			: row.querySelector('.dd_v')
				})
			}
		} else if (!points.length) {
			fact_row(restore, get_label.update_code_none || 'None', get_label.update_code_note_no_restore_points || '')
		}
		points.forEach(point => {
			// NO size: the server used to send the directory inode's own size
			// (a few hundred bytes for a multi-GB tree) and this printed it
			// through format_bytes as if it were the backup's size.
			const row = fact_row(restore, point.name, format_stamp(point.stamp), true)
			row.classList.add('restore_row')
			const value = row.querySelector('.dd_v')
			// THE RELEASE IDENTITY THE POINT CALLS ITSELF ('7.0.0-beta.5'), read
			// from its own tree (U-07). Without it the row is a directory name and
			// a date: two points cut by consecutive updates are indistinguishable
			// at exactly the moment the operator has to choose which code to make
			// live again. (The point's data triple, `point.data_version`, is not
			// shown: every beta of one triple shares it, so it names no point.)
			if (point.version) {
				ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'restore_version mono',
					text_content	: String(point.version),
					parent			: value
				})
			}
			// bootability is the rollback contract: a backup without
			// package.json + node_modules cannot be booted back into
			ui.create_dom_element({
				element_type	: 'span',
				class_name		: point.bootable ? 'dd_badge pill_ok' : 'dd_badge pill_warning',
				text_content	: point.bootable
					? (get_label.update_code_restore_bootable || 'bootable')
					: (get_label.update_code_restore_incomplete || 'incomplete'),
				parent			: value
			})
			// RESTORE. The panel must never offer what the pipeline would refuse,
			// nor refuse what it would accept: `restorable` is computed by the SAME
			// predicate the restore pipeline refuses on (core/update/code_restore.ts,
			// re-exported through status.ts), so this button is a mirror of that
			// verdict and never a second opinion.
			if (!on_restore) {
				return
			}
			const button_restore = ui.create_dom_element({
				element_type	: 'button',
				class_name		: 'light button_restore',
				inner_html		: get_label.update_code_restore || 'Restore',
				parent			: value
			})
			// DELETE, beside Restore. Rendered after it so the destructive control
			// is never the first thing under the pointer, and `light` — the
			// panel's own weight for a secondary action — with `.button_delete`
			// carrying the danger colour, the way `Mover a tabla` is marked.
			if (on_delete) {
				const button_delete = ui.create_dom_element({
					element_type	: 'button',
					class_name		: 'light button_delete_point',
					// the generic verb: the ROW already says what it is deleting,
					// and 'Delete restore point' on a button inside a restore-point
					// row is the noun twice.
					inner_html		: get_label.delete || 'Delete',
					parent			: value
				})
				if (point.deletable!==true) {
					button_delete.disabled = true
					// SAME CONTRACT AS `restorable`: the server sends a reason id,
					// this side the sentence, so a reason added tomorrow renders as
					// its id rather than as an invented excuse. There is one today —
					// the point is the rollback for the code running now — and it is
					// a REFUSAL, not a confirm: a dialog is not a sufficient guard
					// for deleting disaster recovery.
					const delete_reason = get_label['update_code_delete_reason_' + point.deletable_reason]
						|| String(point.deletable_reason || '')
					button_delete.title = delete_reason
					ui.create_dom_element({
						element_type	: 'span',
						class_name		: 'restore_reason',
						text_content	: delete_reason,
						parent			: value
					})
				} else {
					button_delete.addEventListener('click', (e) => {
						e.stopPropagation()
						on_delete(point)
					})
				}
			}
			if (point.restorable!==true) {
				button_restore.disabled = true
				// the server sends a reason ID, this side the sentence — same
				// contract as the readiness checks above, so a reason added
				// tomorrow renders as its id rather than as an invented excuse.
				// It used to fall back to the not-bootable sentence, which told an
				// operator whose point declares no version — or pins another Bun —
				// that it was "incomplete", beside the green `bootable` pill the
				// same row draws: two contradictory statements about one directory.
				const reason_text = get_label['update_code_restore_reason_' + point.restorable_reason]
					|| String(point.restorable_reason || '')
				// …and the NUMBERS behind it, when the refusal is about a version
				// the operator now has to go and install. The sentence alone said
				// "a different Bun runtime than the one running" without naming
				// either one, so an admin reading it could not tell WHICH Bun to
				// install, nor which of several restore points was the odd one —
				// and both facts were already on the wire (the point's own
				// `bun_pin`, the engine's `bun`). Only this reason has numbers to
				// add; the others stay exactly as they were.
				const reason_detail = (point.restorable_reason==='bun_pin_mismatch' && point.bun_pin && engine.bun)
					? (get_label.update_code_restore_bun_versions
						|| 'This copy pins Bun %s; this server runs Bun %s. Install Bun %s to restore it.')
						.replace('%s', String(point.bun_pin))
						.replace('%s', String(engine.bun))
						.replace('%s', String(point.bun_pin))
					: ''
				// the hover tooltip carries both lines; the rendered lines below
				// are what a touch screen (and the operator manual) actually get.
				button_restore.title = reason_detail
					? (reason_text + ' ' + reason_detail)
					: reason_text
				// RENDERED, not only hovered (2026-08-26): a `title` is a hover
				// tooltip — it does not exist on a touch screen and the operator
				// manual promised the reason was on the button. A disabled button
				// whose refusal cannot be read is a dead end, so the sentence gets
				// its own line under the row (the top line keeps its layout).
				ui.create_dom_element({
					element_type	: 'span',
					class_name		: 'restore_reason',
					text_content	: reason_text,
					parent			: value
				})
				if (reason_detail) {
					ui.create_dom_element({
						element_type	: 'span',
						class_name		: 'restore_reason_detail mono',
						text_content	: reason_detail,
						parent			: value
					})
				}
				return
			}
			button_restore.addEventListener('click', (e) => {
				e.stopPropagation()
				on_restore(point)
			})
		})

	return wrapper
}//end render_consumer_status



// @license-end
