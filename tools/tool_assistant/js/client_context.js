// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global page_globals*/
/*eslint no-undef: "error"*/



// import
	import { get_all_instances } from '../../../core/common/js/instances.js'



/**
 * CLIENT_CONTEXT
 * Zero-network context layer for the AI assistant tool.
 *
 * Reads the open section, its record and the focused component from the page itself
 * (the instances registry and page_globals.component_active) at the moment a message is
 * sent: update(). Nothing is subscribed, so a panel opened after the record rendered
 * knows it too (RDA-546).
 *
 * No HTTP requests are ever made by this class.  All data is already present
 * in the browser because Dédalo renders the full record client-side before
 * the assistant UI opens.
 *
 * Public API:
 *   update()                 — read what is on screen now (before every turn)
 *   get_context()            — raw context snapshot
 *   get_context_summary()    — formatted multi-line string for the system prompt
 *   get_active_component()   — summary of the focused component
 *   get_section_components() — every component in the current record
 *
 * Data shape for component summaries:
 *   { tipo, label, model, value, lang, mode, section_tipo, section_id }
 */
export const client_context = class client_context {



	/**
	 * CLIENT_CONTEXT (constructor)
	 * Empty until update() reads the page.
	 */
	constructor() {
		this._context = client_context._empty()
	}//end constructor



	/**
	 * _EMPTY
	 * @returns {Object} a context that names nothing
	 */
	static _empty() {
		return {
			section_tipo	: null,
			section_id		: null,
			component_tipo	: null,
			component_label	: null,
			component_model	: null,
			mode			: null,
			lang			: null
		}
	}//end _empty



	/**
	 * UPDATE
	 * Set the context to what is on screen now: the page's own section (a section inside a
	 * portal or a modal has another caller), its record in edit mode, and the focused
	 * component when it belongs to that record.
	 * @returns {void}
	 */
	update() {

		this._context = client_context._empty()

		const sections	= get_all_instances().filter(inst =>
			inst && inst.model==='section' && inst.caller?.model==='page'
		)
		const section	= sections.find(inst => inst.node?.isConnected) || sections.at(-1)
		if (!section) return

		this._context.section_tipo	= section.section_tipo || section.tipo
		this._context.mode			= section.mode || null
		if (section.mode!=='edit') return
		this._context.section_id	= section.section_id ?? null

		const active = page_globals.component_active
		if (!active || !this._match_instance(active, this._context.section_tipo, this._context.section_id)) {
			return
		}
		this._context.component_tipo	= active.tipo
		this._context.component_label	= active.label || active.tipo
		this._context.component_model	= active.model || null
		this._context.lang				= active.lang || null
	}//end update



	/**
	 * _MATCH_INSTANCE
	 * Returns true when an instance belongs to the given section record and,
	 * optionally, has the exact tipo requested.
	 *
	 * Matching rules:
	 *   - The instance must pass _is_component() (non-section, non-tool models).
	 *   - section_tipo is compared as strict string equality.
	 *   - section_id is coerced to string before comparison so that numeric IDs
	 *     from the event payload (e.g. 42) match the string stored on the
	 *     instance (e.g. "42").
	 *   - When tipo is provided, the instance must also have that exact tipo.
	 *
	 * @param {Object} inst - an entry from get_all_instances()
	 * @param {string} section_tipo - ontology tipo of the owning section
	 * @param {string|number} section_id - record identifier
	 * @param {string} [tipo] - optional component tipo filter
	 * @returns {boolean} true if the instance matches all supplied criteria
	 */
	_match_instance(inst, section_tipo, section_id, tipo) {

		if (!inst || !this._is_component(inst)) return false
		if (tipo && inst.tipo !== tipo) return false
		if (inst.section_tipo !== section_tipo) return false
		if (String(inst.section_id) !== String(section_id)) return false
		return true
	}//end _match_instance



	/**
	 * GET_ACTIVE_COMPONENT
	 * Returns a summary of the currently focused component in the active record.
	 *
	 * Two-stage lookup:
	 *   1. Exact match — uses section_tipo + section_id + component_tipo from
	 *      _context.  This is the fast path for normal usage where the user has
	 *      explicitly focused a field.
	 *   2. Tipo-only fallback — when section context is missing (assistant opened
	 *      before the first section render), searches the full instance registry
	 *      for any instance with the right tipo and captures its section from the
	 *      result, updating _context in place so subsequent calls use the fast path.
	 *
	 * @returns {Object|null} component summary { tipo, label, model, value,
	 *   lang, mode, section_tipo, section_id }, or null if no component is active
	 */
	get_active_component() {

		const { section_tipo, section_id, component_tipo } = this._context
		if (!component_tipo) return null

		const all = get_all_instances()

		// 1. Try exact match with current context
		if (section_tipo && section_id !== null) {
			for (const inst of all) {
				if (this._match_instance(inst, section_tipo, section_id, component_tipo)) {
					return this._to_component_summary(inst)
				}
			}
		}

		// 2. Fallback: find by tipo alone (ignoring section context)
		for (const inst of all) {
			if (this._is_component(inst) && inst.tipo === component_tipo) {
				// Adopt section context from this instance so future calls are exact.
				this._context.section_tipo	= inst.section_tipo
				this._context.section_id	= inst.section_id
				return this._to_component_summary(inst)
			}
		}

		return null
	}//end get_active_component



	/**
	 * GET_SECTION_COMPONENTS
	 * Returns a deduplicated list of component summaries for every component
	 * currently loaded in the active record.
	 *
	 * Two-stage strategy mirrors get_active_component():
	 *   1. Exact match — uses section_tipo + section_id from _context.
	 *   2. Derived section — calls get_active_component() to recover the section
	 *      coordinates from the instance registry, then retries the filter.
	 *
	 * Intentionally returns [] rather than falling back to a site-wide scan:
	 * including components from an unrelated record would silently corrupt the
	 * context injected into the system prompt and tool results.
	 *
	 * @returns {Array} array of component summary objects (may be empty)
	 */
	get_section_components() {

		let section_tipo	= this._context.section_tipo
		let section_id		= this._context.section_id

		// 1. Try exact match with current context
		if (section_tipo && section_id !== null) {
			const results = this._filter_components(section_tipo, section_id)
			if (results.length > 0) return results
		}

		// 2. Try deriving section from the active component's own data
		const active = this.get_active_component()
		if (active && active.section_tipo && active.section_id !== undefined) {
			section_tipo	= active.section_tipo
			section_id		= active.section_id
			this._context.section_tipo = section_tipo
			this._context.section_id   = section_id

			const results = this._filter_components(section_tipo, section_id)
			if (results.length > 0) return results
		}

		// No unsafe site-wide fallback: returning components from a different
		// record would leak unrelated data to the model. Caller (system prompt
		// or tool result) renders a "(no data loaded)" hint when this is empty.
		return []
	}//end get_section_components



	/**
	 * _FILTER_COMPONENTS
	 * Low-level helper: iterates the full instance registry, keeps only instances
	 * that belong to the given section record, deduplicates by tipo (taking the
	 * first occurrence), and returns a summary array.
	 *
	 * Deduplication is necessary because Dédalo can render the same component
	 * tipo multiple times (e.g. once in edit and once in a preview portal).  The
	 * first occurrence is preferred because it is typically the primary edit view.
	 *
	 * @param {string} section_tipo - ontology tipo of the owning section
	 * @param {string|number} section_id - record identifier
	 * @returns {Array} array of component summary objects, deduplicated by tipo
	 */
	_filter_components(section_tipo, section_id) {

		const all		= get_all_instances()
		const results	= []
		const seen		= new Set()

		for (const inst of all) {
			if (!this._match_instance(inst, section_tipo, section_id)) continue
			// Skip duplicates — first occurrence wins.
			if (seen.has(inst.tipo)) continue
			seen.add(inst.tipo)
			results.push(this._to_component_summary(inst))
		}

		return results
	}//end _filter_components



	/**
	 * _TO_COMPONENT_SUMMARY
	 * Converts a raw instance from the registry into the portable summary shape
	 * used by all public accessors.
	 *
	 * The `value` field is produced by get_value_string(), which extracts a
	 * human-readable representation from `instance.data.entries` without making
	 * any network calls.  The summary intentionally omits internal instance state
	 * (DOM refs, event listeners, etc.).
	 *
	 * @param {Object} inst - a component instance from the instances registry
	 * @returns {Object} summary { tipo, label, model, value, lang, mode,
	 *   section_tipo, section_id }
	 */
	_to_component_summary(inst) {

		return {
			tipo	: inst.tipo,
			label	: inst.label || inst.tipo,
			model	: inst.model,
			value	: this.get_value_string(inst),
			lang	: inst.lang,
			mode	: inst.mode,
			section_tipo	: inst.section_tipo,
			section_id		: inst.section_id
		}
	}//end _to_component_summary



	/**
	 * GET_VALUE_STRING
	 * Extracts a human-readable string from a component instance based on its model.
	 *
	 * Model dispatch table (matched via indexOf on the model name string):
	 *   input_text / text_area   — returns the raw string; strips HTML tags for
	 *                              text_area (rich-text storage uses inline HTML).
	 *                              FULL value is returned — no truncation here.
	 *                              Callers that inject into the system prompt
	 *                              (get_context_summary) truncate
	 *                              independently.
	 *   select / portal /
	 *   relation_* / inverse /
	 *   children / parent /
	 *   index / related          — locator-based models; returns a bracket list of
	 *                              "section_tipo#section_id" references because
	 *                              resolved labels are not stored client-side.
	 *   json                     — JSON-serialised; capped at 5 000 chars because
	 *                              raw JSON blobs can be megabytes.
	 *   date                     — entry.value as string.
	 *   geolocation              — "lat, lng" pair (accepts both lat/latitude and
	 *                              lng/longitude property names).
	 *   check_box / radio_button — raw boolean/string value.
	 *   email / publication      — raw string.
	 *   password                 — always masked as '********'; never exposes the
	 *                              stored hash or plaintext.
	 *   (fallback)               — entry.value if present, else JSON of the entry;
	 *                              handles unknown/future model names gracefully.
	 *
	 * No server calls — reads only from the already-loaded browser data.
	 * Returns '(empty)' rather than null so callers can always concatenate safely.
	 *
	 * @param {Object} instance - component instance from the registry
	 * @returns {string} human-readable value, never null
	 */
	get_value_string(instance) {

		if (!instance || !instance.data || !Array.isArray(instance.data.entries)) {
			return '(empty)'
		}

		const entries	= instance.data.entries
		const model		= instance.model || ''
		const entry		= entries[0]
		if (!entry) return '(empty)'

		// --- text-based (FULL value, no truncation) ---
		if (model.indexOf('input_text') !== -1 || model.indexOf('text_area') !== -1) {
			const value = entry.value
			if (typeof value === 'string') {
				return model.indexOf('text_area') !== -1
					? value.replace(/<[^>]*>/g, '')
					: value
			}
			return String(value)
		}

		// --- relation / portal / select (locator-based) ---
		if (model.indexOf('select') !== -1 || model.indexOf('portal') !== -1 ||
			model.indexOf('relation_') !== -1 || model.indexOf('inverse') !== -1 ||
			model.indexOf('children') !== -1 || model.indexOf('parent') !== -1 ||
			model.indexOf('index') !== -1 || model.indexOf('related') !== -1) {
			const labels = entries.map(function(e) {
				return (e.section_tipo || '?') + '#' + (e.section_id || '?')
			})
			return '[' + labels.join(', ') + ']'
		}

		// --- JSON (truncate, can be huge) ---
		if (model.indexOf('json') !== -1) {
			const json = JSON.stringify(entry.value || entry)
			return json.length > 5000 ? json.substring(0, 5000) + '...' : json
		}

		// --- date ---
		if (model.indexOf('date') !== -1) {
			return String(entry.value || '')
		}

		// --- geolocation ---
		if (model.indexOf('geolocation') !== -1) {
			const val = entry.value || {}
			return (val.lat || val.latitude || '?') + ', ' + (val.lng || val.longitude || '?')
		}

		// --- checkbox / radio ---
		if (model.indexOf('check_box') !== -1 || model.indexOf('radio_button') !== -1) {
			return String(entry.value || '')
		}

		// --- email / publication / other simple text ---
		if (model.indexOf('email') !== -1 || model.indexOf('publication') !== -1) {
			return String(entry.value || '')
		}

		// --- password (never reveal) ---
		if (model.indexOf('password') !== -1) {
			return '********'
		}

		// --- fallback ---
		const fallback = entry.value !== undefined ? entry.value : entry
		const str = typeof fallback === 'string' ? fallback : JSON.stringify(fallback)
		return str
	}//end get_value_string



	/**
	 * GET_CONTEXT_SUMMARY
	 * Builds a formatted multi-line string for the AI system prompt and tool
	 * return values that describes the current browser context.
	 *
	 * Output structure:
	 *   Line 1 \u2014 "Context: Section: <tipo> | Record: <id> | Component: <tipo> (<label>)"
	 *   Line 2 \u2014 "Active component \u2014 <label>: "<value truncated to 200 chars>""
	 *   Blank line
	 *   "Loaded data in record #<id> (<N> fields):"
	 *     "  <label>: <value truncated to 150 chars>"   (up to MAX_VISIBLE=20)
	 *     "  (<N> more fields\u2026)"                        (when truncated)
	 *
	 * When get_section_components() returns no results, falls back to listing
	 * the active component alone via get_active_component() (tipo-only lookup).
	 * A loading hint is appended if even that returns nothing.
	 *
	 * Value truncation (_short helper) is intentionally applied here \u2014 not in
	 * get_value_string() \u2014 so raw-value callers still get the full content.
	 *
	 * @returns {string|null} formatted context block, or null when _context
	 *   holds no data at all (assistant opened before any section renders)
	 */
	get_context_summary() {

		const { section_tipo, section_id, component_tipo, component_label, component_model } = this._context

		// no context at all
		if (!section_tipo && !section_id && !component_tipo) return null

		const lines		= []
		const _short	= function(str, max) {
			if (typeof str !== 'string' || str.length <= max) return str
			return str.substring(0, max) + '[...]'
		}

		// context line
		const ctxParts = []
		if (section_tipo) ctxParts.push('Section: ' + section_tipo)
		if (section_id !== null && section_id !== undefined) ctxParts.push('Record: ' + section_id)
		if (component_tipo) {
			let c = component_tipo
			if (component_label) c += ' (' + component_label + ')'
			ctxParts.push('Component: ' + c)
		}
		lines.push('Context: ' + ctxParts.join(' | '))

		// components
		const components = this.get_section_components()

		if (components.length > 0) {
			const activeLbl = component_label || component_tipo || null

			// active component (highlighted)
			if (activeLbl) {
				const active = components.find(function(c) { return c.tipo === component_tipo })
				if (active) {
					lines.push('Active component \u2014 ' + (active.label || active.tipo) + ': "' + _short(active.value, 200) + '"')
				}
			}

			// all fields (excluding active component)
			lines.push('')
			lines.push('Loaded data in record' + (section_id !== null && section_id !== undefined ? ' #' + section_id : '') + ' (' + components.length + ' fields):')
			const MAX_VISIBLE = 20
			let count = 0
			for (const comp of components) {
				if (comp.tipo === component_tipo) continue
				if (count >= MAX_VISIBLE) break
				lines.push('  ' + (comp.label || comp.tipo) + ': ' + _short(comp.value, 150))
				count++
			}

			// (!) hidden field count may be negative when the active component
			// occupies the MAX_VISIBLE slot: the subtraction here can produce a
			// negative number.  The guard (hidden > 0) prevents the surplus line
			// from appearing, but the count itself may be inaccurate when both
			// an activeLbl and many fields are present.
			const hidden = components.length - MAX_VISIBLE - (activeLbl ? 1 : 0)
			if (hidden > 0) {
				lines.push('  (' + hidden + ' more fields\u2026)')
			}
		} else {
			// try at least the active component via tipo-only lookup
			const active = this.get_active_component()
			if (active) {
				lines.push('Active component \u2014 ' + (active.label || active.tipo) + ': "' + _short(active.value, 200) + '"')
				lines.push('')
				lines.push('(No sibling components found in this record.)')
			} else {
				lines.push('')
				lines.push('(No component instances found. The section may still be loading.)')
			}
		}

		return lines.join('\n')
	}//end get_context_summary



	/**
	 * _IS_COMPONENT
	 * Returns true when the given instance represents a data-entry component
	 * (as opposed to a section, area, portal shell, or tool instance).
	 *
	 * Two-tier heuristic (in priority order):
	 *   1. inst.type === 'component' — authoritative when the instance
	 *      explicitly sets the type property.
	 *   2. inst.model.startsWith('component_') — convention-based fallback;
	 *      Dédalo component models are always prefixed 'component_'.
	 *
	 * Both heuristics are necessary because older instances may not have the
	 * type property set even though they are genuine components.
	 *
	 * @param {Object} inst - an entry from get_all_instances()
	 * @returns {boolean} true if the instance is a data component
	 */
	_is_component(inst) {

		if (!inst) return false
		// type property is authoritative when present
		if (inst.type === 'component') return true
		// fallback: model name convention
		const model = inst.model || ''
		return model.indexOf('component_') === 0
	}//end _is_component



	/**
	 * GET_CONTEXT
	 * Returns a shallow copy of the internal _context object.
	 *
	 * The copy prevents callers from mutating _context directly.  Note that
	 * Object.assign() is a shallow clone: nested objects (if any were stored
	 * in _context fields) would still be shared.  In practice all _context
	 * values are primitives (strings/null), so the shallow copy is safe.
	 *
	 * @returns {Object} copy of { section_tipo, section_id, component_tipo,
	 *   component_label, component_model, mode, lang }
	 */
	get_context() {
		return Object.assign({}, this._context)
	}//end get_context



}//end client_context class

// @license-end
