// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global page_globals */
/*eslint no-undef: "error"*/



/**
* RENDER_BOX_TOOL_PRINT
*
* Per-box rendering helpers for tool_print: fills a box's content node with
* either a placeholder (template-edit mode) or the read-only, chrome-stripped
* value of the referenced component for the current preview record (fill mode).
*
* Two rendering paths exist:
*  - LITERAL components (text, date, checkbox, …): rendered in list mode (or
*    edit mode for component_text_area which truncates in list mode), then
*    flattened by flatten_print_node — inputs/selects/textareas become
*    static <span> nodes, edit chrome is removed.
*  - RELATION/PORTAL components: never rendered in list mode (they would need
*    a full section datum to build nested section_records). Instead, a
*    flat <table> is built from the portal's entries + per-column cell
*    instances; the table is cached per-record so column reorders/removes/
*    resizes do not trigger additional API calls.
*
* Exported symbols consumed by canvas_tool_print.js and render_tool_print.js:
*  - render_box_content   — main entry point
*  - render_component_value
*  - get_default_columns
*  - column_key
*  - load_all_entries
*  - is_relation_model
*  - is_table_block
*  - full_value_mode
*/

import {get_instance} from '../../../core/common/js/instances.js'
import {ui} from '../../../core/common/js/ui.js'
import {clone} from '../../../core/common/js/utils/index.js'
import {data_manager} from '../../../core/common/js/data_manager.js'
import {response_data} from '../../../core/common/js/api_error.js'
import {column_covers, entries_by_section, related_columns, related_sections} from './column_sections.js'



// RELATION_MODELS: component models whose list-mode view requires a full
// section datum to build nested section_records, making them unsuitable for
// standalone rendering in the print path. These are handled by build_portal_table
// (which fetches entries individually) rather than render_component_value.
	const RELATION_MODELS = new Set([
		'component_portal',
		'component_autocomplete',
		'component_autocomplete_hi',
		'component_relation_parent',
		'component_relation_children',
		'component_relation_model',
		'component_relation_index',
		'component_relation_radio_button'
	])

	// IS_RELATION_MODEL: returns true when the model belongs to RELATION_MODELS.
	// Relations render via the table path (edit mode, exposes the full column grid
	// of related records); literals render in list mode (flat value).
	export const is_relation_model = (model) => RELATION_MODELS.has(model)

	// STORED_RELATION_MODELS: relations printed as their own flat value (the project
	// names, the frame's value). Their records are taken from the stored relation: the
	// list read of Projects answers labels, and that of a slot inside another relation
	// answers the frames paired with that relation, not the related record's own.
	const STORED_RELATION_MODELS = new Set(['component_filter', 'component_dataframe'])

	// IS_TABLE_BLOCK: does this component block print a table of related records? Every
	// relation does; Projects and a dataframe slot do when the block shows fields of
	// their records (a drilled field, RDF-26) — without columns they print their value.
	export const is_table_block = (box) => is_relation_model(box.component_ref?.model)
		|| (STORED_RELATION_MODELS.has(box.component_ref?.model) && box.table_columns?.length>0)

	// FULL_VALUE_MODELS: component models that must render in edit mode even for
	// the print path, because their list-mode response is server-side truncated
	// (~220 chars for component_text_area). flatten_print_node then extracts the
	// complete value from the textarea / contenteditable element.
	const FULL_VALUE_MODELS = new Set(['component_text_area'])
	// FULL_VALUE_MODE: returns 'edit' for truncation-prone models, 'list' for all others.
	export const full_value_mode = (model) => FULL_VALUE_MODELS.has(model) ? 'edit' : 'list'



	/**
	* GET_DATUM_ENTRY
	* Finds a component's pre-fetched data entry in a bulk read datum, keyed by the
	* same tuple section_record.get_component_data uses: (tipo, section_id,
	* section_tipo, mode). Lets a component build with build(false) — no API call.
	* @param {Object} datum - { context, data }
	* @param {Object} q - { tipo, section_tipo, section_id, mode }
	* @returns {Object|null} the matching datum.data entry, or null
	*/
	export const get_datum_entry = function(datum, q) {
		if (!datum || !Array.isArray(datum.data)) return null
		return datum.data.find(el =>
			el && el.tipo===q.tipo
			&& el.section_tipo===q.section_tipo
			&& parseInt(el.section_id)===parseInt(q.section_id)
			&& el.mode===q.mode
		) || null
	}//end get_datum_entry

	/**
	* GET_DATUM_CONTEXT
	* Finds a component's ontology context descriptor in the bulk read datum.context
	* (matched by tipo, preferring the matching section_tipo). Required so build(false)
	* has a context without re-fetching it.
	* @param {Object} datum - { context, data }
	* @param {Object} q - { tipo, section_tipo }
	* @returns {Object|null} the matching context descriptor, or null
	*/
	export const get_datum_context = function(datum, q) {
		if (!datum || !Array.isArray(datum.context)) return null
		return datum.context.find(c => c && c.tipo===q.tipo && c.section_tipo===q.section_tipo)
			|| datum.context.find(c => c && c.tipo===q.tipo)
			|| null
	}//end get_datum_context



// PRINT_CHROME_SELECTORS: joined CSS selector that targets every piece of
// interactive/decorative chrome added by the component's default view —
// field labels, action buttons, paginators, grid headers. Used by
// flatten_print_node to remove these nodes so only raw data values remain.
// (!) The '.wrapper_component > .label' rule intentionally strips the
// per-field label added by edit mode; the box has its own print_label
// so keeping the component label would duplicate it in output.
	const PRINT_CHROME_SELECTORS = [
		'.buttons_container',
		'.buttons_fold',
		'.button',
		'.paginator_container',
		'.paginator',
		'.tools',
		'.wrap_buttons',
		'.grid_head',
		'.list_head',
		'.column_head',
		'.ui-sortable-handle',
		// edit-mode field label + lang note ("Título [lg-spa]") — the box shows its
		// own print_label, so this would be a duplicate
		'.wrapper_component > .label',
		'.label > .note'
	].join(',')



/**
* RENDER_COMPONENT_VALUE
* Returns a DOM node with the flat print value of a built component instance.
* For relation/portal models, delegates to build_portal_table (which assembles
* a flat <table> from entry rows + per-column cell instances), falling back to
* build_relation_node (ddinfo label list) when there are no entries or the table
* cannot be constructed. For literal models, calls component.render(), then
* strips chrome via flatten_print_node (inputs/selects/textareas become
* inert <span> nodes; contenteditable is neutralised).
* @param {Object} component - a fully built component instance
* @param {string} model - the component model name (e.g. 'component_input_text')
* @param {Object} [options={}] - optional overrides: {columns, self, lang, show_header}
* @returns {Promise<HTMLElement>} flat, chrome-free DOM node ready for print insertion
*/
export const render_component_value = async function(component, model, options={}) {

	// portals/relations → data-driven flat table (one row per related record,
	// one column per chosen ddo). Built from component.data.entries +
	// per-record cell instances, so columns can be freely added/removed.
	if (RELATION_MODELS.has(model)) {
		const table = await build_portal_table(component, options.columns, options.self, options.lang, options.show_header)
		if (table) return table
		return build_relation_node(component) // no entries / fallback
	}

	// literals → flat value (list view), inputs converted to text, chrome stripped
	const node = await component.render()
	flatten_print_node(node)
	return node
}//end render_component_value



/**
* GET_DEFAULT_COLUMNS
* Builds the default column set for a portal/relation table: always an 'id'
* column (prints the related record's section_id), followed by every entry of
* context.request_config[0].show.ddo_map that serves one of the sections the
* portal points at, each with its full section list (column_sections.js).
* @param {Object} component - a fully built portal/relation component instance
* @returns {Array<Object>} column descriptors [{type, label, tipo?, section_tipo?, model?}]
*/
export const get_default_columns = function(component) {

	const ddo_map = component.context?.request_config?.[0]?.show?.ddo_map

	return [
		{ type:'id', label:'Id' },
		...related_columns(Array.isArray(ddo_map) ? ddo_map : [], related_sections(component))
	]
}//end get_default_columns



/**
* COLUMN_KEY
* Returns a stable string identity for a column descriptor, used as the key in
* the cell matrix cache (box._table_render.matrix) and for deduplication in the
* inspector column-picker. The 'id' column has the literal key 'id'; component
* columns are keyed by their tipo (e.g. 'c:dd345'), which is unique per section.
* @param {Object} col - column descriptor with at minimum {type} and, for type='component', {tipo}
* @returns {string} stable column key
*/
export const column_key = function(col) {
	if (col.type==='id') return 'id'
	// deep columns key by their full chain so two leaves with the same tipo reached
	// via different portals don't collide
	if (Array.isArray(col.path) && col.path.length) return 'c:' + col.path.map(s => s.tipo).join('.')
	return 'c:' + col.tipo
}//end column_key



/**
* BUILD_PORTAL_TABLE
* Async: builds a flat <table> from the portal component's entry data.
* For each non-id column, calls render_cell_value for every entry to produce the
* cell matrix, then delegates to assemble_table_dom for the final DOM.
* Returns null when the portal has no entries or no usable columns (caller
* falls back to build_relation_node in that case).
* This function does NOT cache: the cache lives in box._table_render (managed
* by render_relation_table). This path is used for the no-cache preview call
* inside render_component_value.
* @param {Object} component - the built portal/relation component instance
* @param {Array<Object>|undefined} columns - explicit column list from box.table_columns,
*   or undefined to derive from get_default_columns
* @param {Object} self - tool_print instance (passed through to render_cell_value)
* @param {string} lang - BCP-47 language code for cell render calls
* @param {boolean} show_header - whether to render the <thead> row
* @returns {Promise<HTMLElement|null>} assembled <table> element or null when empty
*/
const build_portal_table = async function(component, columns, self, lang, show_header) {

	const entries = (component.data && Array.isArray(component.data.entries)) ? component.data.entries : []
	if (!entries.length) {
		return null
	}
	const cols = (Array.isArray(columns) && columns.length) ? columns : get_default_columns(component)
	if (!cols.length) {
		return null
	}

	// render the cell value nodes once (fresh; print path has no cache)
	const matrix = {}
	for (let c = 0; c < cols.length; c++) {
		const col = cols[c]
		if (col.type==='id') continue
		const ck = column_key(col)
		matrix[ck] = []
		for (let r = 0; r < entries.length; r++) {
			matrix[ck].push(await render_cell_value(self, col, entries[r].section_id, entries[r].section_tipo, lang))
		}
	}

	return assemble_table_dom(cols, entries, matrix, { show_header: show_header !== false })
}//end build_portal_table



/**
* ASSEMBLE_TABLE_DOM
* Synchronously builds the final <table> DOM from a fully pre-rendered cell matrix.
* Cell nodes are cloned from the matrix (cloneNode(true)) so the caller's cache
* remains reusable for subsequent column reorders, removes, or resizes without
* re-fetching data. 'id' columns write entries[r].section_id as plain text.
* An optional colgroup is generated when any column carries a 'width' (in mm),
* switching table-layout to 'fixed' for predictable print output.
* The header row respects col.header (can be an empty string to suppress the
* label while keeping the column) falling back to col.label.
* @param {Array<Object>} cols - ordered column descriptors
* @param {Array<Object>} entries - related records [{section_id, section_tipo}]
* @param {Object} matrix - keyed cell cache: { [column_key]: HTMLElement[] }
* @param {Object} opts - render options: {show_header: boolean}
* @returns {HTMLElement} assembled <table> element
*/
const assemble_table_dom = function(cols, entries, matrix, opts) {

	const show_header = !opts || opts.show_header !== false

	// per-column display style set in the inspector column manager. Use !important:
	// the print table CSS forces `td/th { background:none !important }` and
	// `.cell_content * { color:inherit !important }` (+ zebra striping), so a plain
	// inline value would be overridden — an inline !important wins over a rule !important.
	const style_col = (el, col) => {
		if (col.align)		el.style.setProperty('text-align', col.align, 'important')
		if (col.text_color)	el.style.setProperty('color', col.text_color, 'important')
		if (col.bg_color)	el.style.setProperty('background-color', col.bg_color, 'important')
	}

	const table = document.createElement('table')
	table.className = 'portal_table'

	if (cols.some(c => c.width)) {
		table.style.tableLayout = 'fixed'
		const colgroup = document.createElement('colgroup')
		for (let c = 0; c < cols.length; c++) {
			const colEl = document.createElement('col')
			if (cols[c].width) colEl.style.width = cols[c].width + 'mm'
			colgroup.appendChild(colEl)
		}
		table.appendChild(colgroup)
	}

	// header (optional). Each column can override its title via col.header
	// (blank string = keep the column but show an empty heading).
	if (show_header) {
		const thead	= document.createElement('thead')
		const htr	= document.createElement('tr')
		for (let c = 0; c < cols.length; c++) {
			const th = document.createElement('th')
			th.textContent = (cols[c].header !== undefined && cols[c].header !== null)
				? cols[c].header
				: (cols[c].label || '')
			style_col(th, cols[c])
			htr.appendChild(th)
		}
		thead.appendChild(htr)
		table.appendChild(thead)
	}

	const tbody = document.createElement('tbody')
	for (let r = 0; r < entries.length; r++) {
		const tr = document.createElement('tr')
		for (let c = 0; c < cols.length; c++) {
			const col	= cols[c]
			const td	= document.createElement('td')
			if (col.type==='id') {
				td.textContent = '' + (entries[r].section_id ?? '')
			} else {
				const node = matrix[column_key(col)] && matrix[column_key(col)][r]
				if (node) td.appendChild(node.cloneNode(true))
			}
			style_col(td, col)
			tr.appendChild(td)
		}
		tbody.appendChild(tr)
	}
	table.appendChild(tbody)


	return table
}//end assemble_table_dom



/**
* RENDER_RELATION_TABLE
* Cached editor/fill-mode renderer for portal and relation boxes.
* State lives in box._table_render = { key, entries, matrix }:
*  - key = `${preview_id}|${tipo}|${lang}` — rebuilt when the viewed record
*    or language changes; stale on navigation.
*  - entries = [{section_id, section_tipo}] for all related records, each in its
*    own section (loaded via load_all_entries so pagination is bypassed).
*  - matrix = { [column_key]: HTMLElement[] } — per-column cell cache. Only
*    newly added columns (not in matrix) trigger an API round-trip; column
*    removes/reorders/resizes reuse the cache.
* After the initial build the portal component is destroyed (to release memory);
* only the lightweight entries + matrix are kept on the box object.
* Returns null (→ build_relation_node fallback) when the portal has no entries.
* @param {Object} self - tool_print instance
* @param {Object} box - the box descriptor (mutated: sets _table_render, available_columns,
*   related_section_tipos)
* @param {Object} ref - box.component_ref {model, tipo, section_tipo, view}
* @param {string} lang - BCP-47 language code
* @param {string|number} preview_id - the section_id of the record being previewed
* @returns {Promise<HTMLElement|null>} assembled <table> element or null when empty
*/
const render_relation_table = async function(self, box, ref, lang, preview_id) {

	const cache_key = preview_id + '|' + ref.tipo + '|' + lang

	// resolve the portal's rows (related locators) + columns once per record
	if (!box._table_render || box._table_render.key !== cache_key) {

		let entries			= null
		let portal_datum	= undefined
		const have_cols		= (Array.isArray(box.table_columns) && box.table_columns.length)
			|| (Array.isArray(box.available_columns) && box.available_columns.length)

		// FAST PATH: the single read (self._print_datum) already carries this
		// portal's FULL relation grid (list mode + limit:0): the rows are those, NO
		// extra read. When it also carries the COLUMNS (build_print_ddo_map knew
		// them) the cells render from it too; otherwise they are read below.
		// (not Projects or a dataframe slot: STORED_RELATION_MODELS)
		const pdatum = is_relation_model(ref.model) ? self._print_datum : null
		const pentry = pdatum ? get_datum_entry(pdatum, { tipo: ref.tipo, section_tipo: ref.section_tipo, section_id: preview_id, mode: 'list' }) : null
		const known_cols = (Array.isArray(box.table_columns) && box.table_columns.length) ? box.table_columns : box.available_columns
		let total = relation_total(pentry)
		if (pentry && Array.isArray(pentry.entries) && pentry.entries.length && !must_read_the_rest(pentry, known_cols)) {
			entries = pentry.entries.map(e => ({ section_id: e.section_id, section_tipo: e.section_tipo }))
			if (datum_has_columns(pdatum, known_cols, entries)) {
				portal_datum = pdatum   // cells render from the same datum (build(false))
			}
		}

		// when the columns are already known but no print datum, read the relation
		// LOCATORS directly via read_raw (~40ms).
		if (entries === null && have_cols) {
			entries = await fetch_relation_locators(ref.section_tipo, ref.tipo, preview_id)
		}

		// FALLBACK / FIRST TIME: build the portal (also resolves available columns +
		// the sections it points at, for the subsequent records).
		if (entries === null) {
			let component = await get_instance({
				model			: ref.model,
				tipo			: ref.tipo,
				section_tipo	: ref.section_tipo,
				section_id		: preview_id,
				lang			: lang,
				mode			: 'edit',
				permissions		: 1,
				view			: ref.view || 'default',
				id_variant		: 'tool_print_' + box.id,
				caller			: self
			})
			if (!await read_portal_meta(box, component)) {
				// neither its columns nor its rows are known: the cell shows the error, not an
				// empty relation, and nothing is kept, so the next render asks again
				try { component.destroy(true, true, true) } catch (e) { /* noop */ }
				throw new Error('tool_print: the relation could not be read: ' + ref.tipo)
			}
			component = await load_all_entries(self, component, {
				model: ref.model, tipo: ref.tipo, section_tipo: ref.section_tipo,
				section_id: preview_id, lang, view: ref.view, box_id: box.id
			})

			entries = (component.data && Array.isArray(component.data.entries))
				? component.data.entries.map(e => ({ section_id: e.section_id, section_tipo: e.section_tipo }))
				: []
			total = relation_total(component.data)

			try { component.destroy(true, true, true) } catch (e) { /* noop */ }
		}

		box._table_render = { key: cache_key, entries, total, matrix: {}, portal_datum }
	}

	const entries	= box._table_render.entries
	const matrix	= box._table_render.matrix
	if (!entries.length) return build_relation_node({ data:{ entries:[] }, datum:null })

	// a portal with no user-configured columns falls back to its default column set
	// (available_columns). The datum fast path skips the build that resolves it, so
	// resolve it here on demand.
	if (!(Array.isArray(box.table_columns) && box.table_columns.length) && !Array.isArray(box.available_columns)) {
		await ensure_portal_meta(self, box)
	}
	const cols = (Array.isArray(box.table_columns) && box.table_columns.length)
		? box.table_columns
		: (box.available_columns || [{ type:'id', label:'Id' }]) // not readable: the rows are still listed

	// PERFORMANCE: ONE bulk read per related section for ALL its related records ×
	// columns, so each cell builds with build(false) (no per-cell API). Replaces
	// up to entries×cols individual reads — the dominant cost on large portals
	// (e.g. a 22-row bibliography). Cached for the box's render lifetime.
	if (box._table_render.portal_datum === undefined) {
		box._table_render.portal_datum = await fetch_related_datum(self, entries, cols)
	}
	const portal_datum = box._table_render.portal_datum

	// fetch ONLY the columns whose cells are not cached yet (e.g. a just-added one).
	// DEEP columns (col.path) traverse the chain through the print datum; they need
	// the full single-read datum (self._print_datum), which carries the chain — except
	// that of Projects or a dataframe slot, walked in the stored relations.
	const chain_datum = is_relation_model(ref.model) ? self._print_datum : null
	for (let c = 0; c < cols.length; c++) {
		const col = cols[c]
		if (col.type==='id') continue
		const ck = column_key(col)
		if (!matrix[ck]) {
			matrix[ck] = []
			const is_deep = Array.isArray(col.path) && col.path.length > 1
			for (let r = 0; r < entries.length; r++) {
				matrix[ck].push(is_deep
					? await render_deep_cell_value(self, col, entries[r].section_id, entries[r].section_tipo, lang, chain_datum)
					: await render_cell_value(self, col, entries[r].section_id, entries[r].section_tipo, lang, portal_datum))
			}
		}
	}

	const table = assemble_table_dom(cols, entries, matrix, { show_header: box.show_table_header !== false })
	add_cut_row(table, entries.length, box._table_render.total)

	return table
}//end render_relation_table



/** The rows a relation HAS, whatever part of them an answer carries (0: not told). */
const relation_total = (data) => Number(data?.pagination?.total) || 0

/**
* MUST_READ_THE_REST
* The print read is cut at the server's client ceiling (RDA-735). The rest is read
* from the stored relation, unless a DEEP column is shown: its values live in the
* print read only, so those rows would print blank — the table then ends with its
* 'n / total' line (add_cut_row).
* @param {Object} entry - the portal's item of the print read
* @param {Array<Object>|null} cols
* @returns {boolean}
*/
const must_read_the_rest = (entry, cols) => relation_total(entry) > entry.entries.length
	&& !(cols || []).some(col => Array.isArray(col.path) && col.path.length > 1)

/** '⚠ n / total': a list that could not be shown whole says so. */
const cut_text = (shown, total) => '⚠ ' + shown + ' / ' + total

/** Ends a table that shows fewer rows than the relation has with a line saying so. */
const add_cut_row = function(table, shown, total) {
	if (total <= shown) return
	const td = document.createElement('td')
	td.colSpan = 100
	td.className = 'table_cut'
	td.textContent = cut_text(shown, total)
	const tr = document.createElement('tr')
	tr.appendChild(td)
	table.querySelector('tbody').appendChild(tr)
}//end add_cut_row



/**
* READ_PORTAL_META
* Builds a relation from the server and keeps on the box what every record shares: its
* default columns and the sections it points at. A failed read answers false, it does not
* throw: its columns are then unknown, not 'the Id alone', and the box is left as it was.
* @param {Object} box
* @param {Object} component - the relation instance, not built yet
* @returns {Promise<boolean>} true when the relation was read
*/
const read_portal_meta = async function(box, component) {
	if (await component.build(true)===false || !component.context) return false
	box.available_columns		= get_default_columns(component)
	box.related_section_tipos	= related_sections(component)
	return true
}//end read_portal_meta



/**
* ENSURE_PORTAL_META
* Resolves a portal box's METADATA — its full default column set
* (box.available_columns) + the sections it points at — record-independent and cached
* on the box. Needed by the inspector column manager (which hides when
* available_columns is absent). The fast datum render path supplies cell DATA but
* not this metadata, so it's resolved lazily, on demand (when a portal cell is
* selected), via one light build — NOT during every render (keeps print fast).
* @param {Object} self
* @param {Object} box - the selected cell block
* @param {string|number} [section_id_override] - record to build against (print
*        passes a record id; the editor defaults to self.preview_section_id)
* @returns {Promise<boolean>} true if metadata is now available
*/
export const ensure_portal_meta = async function(self, box, section_id_override) {
	if (!box || box.type!=='component' || !box.component_ref) return false
	if (!is_table_block(box)) return false
	if (Array.isArray(box.available_columns) && box.related_section_tipos?.length) return true   // cached
	const ref			= box.component_ref
	const section_id	= section_id_override || self.preview_section_id
	if (!section_id) return false
	try {
		const meta = await get_instance({
			model: ref.model, tipo: ref.tipo, section_tipo: ref.section_tipo,
			section_id: section_id, lang: page_globals.dedalo_data_lang, mode: 'edit',
			permissions: 1, view: ref.view || 'default', id_variant: 'tp_meta_' + box.id, caller: self
		})
		const known = await read_portal_meta(box, meta)
		try { meta.destroy(true, true, true) } catch (e) { /* noop */ }
		return known
	} catch (e) {
		console.warn('tool_print: ensure_portal_meta failed', ref.tipo, e)
		return false
	}
}//end ensure_portal_meta



/**
* DATUM_HAS_COLUMNS
* Does a bulk datum carry the cells of these columns? Judged on the first related
* record that has one of them (a row of another section may have none).
* @param {Object} datum - { context, data }
* @param {Array<Object>|null} cols
* @param {Array<Object>} entries - [{section_id, section_tipo}]
* @returns {boolean}
*/
const datum_has_columns = function(datum, cols, entries) {
	const direct = (Array.isArray(cols) ? cols : []).filter(c => c && c.type==='component' && c.tipo)
	if (Array.isArray(cols) && cols.length && !direct.length) return true // nothing but the Id
	for (const entry of entries) {
		const col = direct.find(c => column_covers(c, entry.section_tipo))
		if (col) return !!get_datum_entry(datum, { tipo: first_tipo(col), section_tipo: entry.section_tipo, section_id: entry.section_id, mode: 'list' })
	}
	return false
}//end datum_has_columns

/** The component a column reads on the related record itself (a deep column's first step). */
const first_tipo = (col) => (Array.isArray(col.path) && col.path.length) ? col.path[0].tipo : col.tipo



/**
* FETCH_RELATION_LOCATORS
* Reads a record's locators through one portal component directly from its stored
* value (action 'read_raw', type 'component') — no portal instantiation. ~40ms vs
* ~1020ms for build(true)+load_all_entries. The stored value holds EVERY locator,
* whatever section it points at, in the portal's own order.
* @returns {Promise<Array<{section_id,section_tipo}>|null>} locators, or null when
*   none is stored (empty, or a computed relation) or on error: the caller builds
*   the portal, which knows the difference
*/
const fetch_relation_locators = async function(source_st, portal_tipo, main_id) {
	try {
		const resp = await data_manager.request({ body: {
			action	: 'read_raw',
			options	: { section_tipo: source_st, tipo: portal_tipo, type: 'component' },
			sqo		: { section_tipo: [source_st], limit: 1, filter_by_locators: [{ section_tipo: source_st, section_id: main_id }] }
		} })
		const rows = response_data(resp)
		const stored = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0] : []
		const locators = stored
			.filter(l => l && l.section_tipo && l.section_id && (!l.from_component_tipo || l.from_component_tipo===portal_tipo))
			.map(l => ({ section_id: l.section_id, section_tipo: l.section_tipo }))
		return locators.length ? locators : null
	} catch (e) {
		console.warn('tool_print fetch_relation_locators error:', e)
		return null
	}
}//end fetch_relation_locators



/** The records one bulk read of related cells asks for. */
const RELATED_READ_MAX = 500

/**
* FETCH_RELATED_DATUM
* The cells of a portal's related records, read in bulk: one read per section
* the records are in (a read has ONE section), merged into one {context, data}
* that render_cell_value uses to build each cell with build(false) (no per-cell
* API). Reuses the caller's read source (re-pointed at the related section);
* never persists (session_save:false).
* @returns {Promise<Object|null>} { context, data } or null when nothing was read
*/
const fetch_related_datum = async function(self, entries, cols) {

	const base = self.caller && self.caller.rqo
	if (!base) return null

	const datum = { context: [], data: [] }
	for (const [section_tipo, records] of entries_by_section(entries)) {
		const ddo_map = related_ddo_map(section_tipo, cols)
		if (!ddo_map.length) continue
		// in parts below the server's client ceiling: a longer read comes back cut
		for (let i = 0; i < records.length; i += RELATED_READ_MAX) {
			const read_data = await read_related_section(base, section_tipo, records.slice(i, i + RELATED_READ_MAX), ddo_map)
			datum.context = datum.context.concat(read_data?.context || [])
			datum.data = datum.data.concat(read_data?.data || [])
		}
	}

	return datum.data.length ? datum : null
}//end fetch_related_datum

/** The columns one related section is read with: those that serve it, each once. */
const related_ddo_map = function(section_tipo, cols) {
	const by_tipo = new Map()
	for (const col of cols) {
		if (col.type!=='component' || !col.tipo || !column_covers(col, section_tipo)) continue
		// a deep column is walked through the print datum, never read here
		if (Array.isArray(col.path) && col.path.length>1) continue
		by_tipo.set(col.tipo, { section_tipo: 'self', tipo: col.tipo, parent: section_tipo, model: col.model, mode: 'list', view: 'print' })
	}
	return [...by_tipo.values()]
}//end related_ddo_map

/** One bulk read of `records` (all of `section_tipo`); null on error. */
const read_related_section = async function(base, section_tipo, records, ddo_map) {

	const source = structuredClone(base.source || {})
	source.section_tipo	= section_tipo
	source.tipo			= section_tipo
	source.section_id	= null
	source.session_save	= false

	try {
		const resp = await data_manager.request({ body: {
			action			: 'read',
			prevent_lock	: true,
			source			: source,
			sqo				: {
				section_tipo		: [section_tipo],
				limit				: records.length,
				offset				: 0,
				filter_by_locators	: records.map(e => ({ section_tipo, section_id: e.section_id }))
			},
			show			: { ddo_map }
		} })
		const read_data = response_data(resp)
		return (read_data && Array.isArray(read_data.data)) ? read_data : null
	} catch (e) {
		console.warn('tool_print fetch_related_datum error:', e)
		return null
	}
}//end read_related_section



/**
* RENDER_CELL_VALUE
* Builds and renders a single read-only, chrome-stripped component value for
* one cell of the portal table. Each call is independent (unique id_variant
* 'tpcell_{tipo}_{section_tipo}_{section_id}') so cells across rows do not share state.
* The component is destroyed immediately after cloning to avoid memory
* accumulation when rendering large portals with many columns.
* Errors are caught and logged; the cell is null on failure (table still renders).
* (!) mode is always 'list' here, even for component_text_area — the portal
* table already aggregates short values across rows and full-length text is
* not practical in a table cell.
* @param {Object} self - tool_print instance (passed as caller)
* @param {Object} col - column descriptor {tipo, section_tipo, model}
* @param {string|number} section_id - section_id of the related record to render
* @param {string} section_tipo - section_tipo of the related record: the cell is read
*   from it, never from col.section_tipo (another record under the same id)
* @param {string} lang - BCP-47 language code
* @returns {Promise<HTMLElement|null>} cloned, inert DOM node for the cell; null when the column does
*   not serve the record's section, or on error
*/
const render_cell_value = async function(self, col, section_id, section_tipo, lang, datum_override) {

	if (!column_covers(col, section_tipo)) return null // the row has no such column

	try {
		// PERFORMANCE: build the related cell from the bulk datum (build(false), no
		// API call). Prefer the portal's own related-section datum (fetch_related_datum,
		// covers ALL related records); else the print-pass datum; else build(true).
		const datum		= datum_override || self._print_datum
		const entry		= datum ? get_datum_entry(datum, { tipo: col.tipo, section_tipo, section_id, mode: 'list' }) : null
		const ctx_desc	= datum ? get_datum_context(datum, { tipo: col.tipo, section_tipo }) : null
		const use_datum	= !!(entry && ctx_desc)

		const opts = {
			model			: col.model,
			tipo			: col.tipo,
			section_tipo	: section_tipo,
			section_id		: section_id,
			lang			: lang || page_globals.dedalo_data_lang,
			mode			: 'list',
			permissions		: 1,
			id_variant		: 'tpcell_' + col.tipo + '_' + section_tipo + '_' + section_id, // unique per cell
			caller			: self
		}
		if (use_datum) {
			// the descriptor may be the same component's in a sibling section
			opts.context	= { ...clone(ctx_desc), section_tipo }
			opts.data		= entry
			opts.datum		= datum
		}
		const component = await get_instance(opts)
		await component.build(use_datum ? false : true)
		const node	= await component.render()
		flatten_print_node(node)
		const node_clone = node ? node.cloneNode(true) : null
		try { component.destroy(true, true, true) } catch (e) { /* noop */ }
		return node_clone
	} catch (error) {
		console.warn('tool_print: cell render failed', col, section_id, error)
		return null
	}
}//end render_cell_value



/** One relation of a deep column on one record: {entries}, from the bulk datum or, without one, as stored. */
const step_entry = async (datum, tipo, { section_tipo, section_id }) => datum
	? get_datum_entry(datum, { tipo, section_tipo, section_id, mode: 'list' })
	: { entries: await fetch_relation_locators(section_tipo, tipo, section_id) }



/**
* RENDER_DEEP_CELL_VALUE
* Renders a DEEP portal column (col.path = a chain through nested portals, e.g.
* Bibliografía → Publicación → Título). Walks the chain in the single-read datum:
* each intermediate portal segment fans out to its related locators; the leaf
* segment renders one value per terminal locator and they are joined with " | ".
* The print read carries the whole chain; without it, and beyond a step through
* Projects or a dataframe slot (STORED_RELATION_MODELS), the stored relations are
* read. Returns null when there is nothing to show.
* @returns {Promise<HTMLElement|null>}
*/
const render_deep_cell_value = async function(self, col, root_section_id, root_section_tipo, lang, datum) {

	if (!Array.isArray(col.path) || col.path.length<2) return null

	// fan out through the intermediate portal segments to the terminal locators
	let current = [{ section_id: root_section_id, section_tipo: root_section_tipo }]
	const cut = [] // the levels whose list came back shorter than it is (RDA-735)
	for (let i = 0; i < col.path.length - 1; i++) {
		const seg	= col.path[i]
		const next	= []
		if (STORED_RELATION_MODELS.has(seg.model)) datum = null
		for (const loc of current) {
			const entry		= await step_entry(datum, seg.tipo, loc)
			const entries	= Array.isArray(entry?.entries) ? entry.entries : []
			if (relation_total(entry) > entries.length) cut.push(cut_text(entries.length, relation_total(entry)))
			for (const e of entries) next.push({ section_id: e.section_id, section_tipo: e.section_tipo })
		}
		current = next
		if (!current.length) break
	}
	if (!current.length) return null

	// render the leaf value for each terminal locator, joined with " | "
	const leaf	= col.path[col.path.length - 1]
	const wrap	= ui.create_dom_element({ element_type: 'span', class_name: 'print_deep_value' })
	for (const loc of current) {
		// use the terminal locator's actual section (a portal may target several);
		// don't pin leaf.section_tipo so render_cell_value keys by the real record
		const node = await render_cell_value(self, { tipo: leaf.tipo, model: leaf.model }, loc.section_id, loc.section_tipo, lang, datum)
		if (node && node.textContent.trim()) {
			if (wrap.childNodes.length) wrap.appendChild(document.createTextNode(' | '))
			wrap.appendChild(node)
		}
	}
	if (cut.length) wrap.appendChild(document.createTextNode(' ' + cut.join(' ')))
	return wrap.childNodes.length ? wrap : null
}//end render_deep_cell_value



/**
* FLATTEN_PRINT_NODE
* Mutates a rendered component node in-place to produce a static, print-safe
* version: strips interactive/decorative chrome (buttons, paginators, labels,
* grid headers) matching PRINT_CHROME_SELECTORS, then converts every form
* control to an inert <span class="print_value">:
*  - <select>  → selected option text
*  - <input type="checkbox|radio"> → '✓' or ''
*  - <input>   → input.value
*  - <textarea> → textarea.value
* Removes contenteditable from rich-text editors so their content is static.
* Adds class 'print_flat' to the root for CSS targeting.
* Iterates collections in reverse order (length-1 → 0) to keep indices valid
* when earlier nodes are removed from the live NodeList.
* Returns the same node (mutated), or the original if it is not a DOM element.
* @param {HTMLElement} node - root element of a rendered component
* @returns {HTMLElement} the same node, now chrome-free and static
*/
const flatten_print_node = function(node) {

	if (!node || typeof node.querySelectorAll!=='function') {
		return node
	}

	// remove chrome (buttons, paginators, grid headers)
		const chrome = node.querySelectorAll(PRINT_CHROME_SELECTORS)
		for (let i = chrome.length - 1; i >= 0; i--) {
			chrome[i].remove()
		}

	// convert edit form controls to static text (their value lives in the
	// element, not in textContent / the value attribute, so a clone would lose it)
		const selects = node.querySelectorAll('select')
		for (let i = selects.length - 1; i >= 0; i--) {
			const sel = selects[i]
			const txt = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : ''
			sel.replaceWith(make_text_span(txt))
		}
		const inputs = node.querySelectorAll('input')
		for (let i = inputs.length - 1; i >= 0; i--) {
			const inp = inputs[i]
			const txt = (inp.type==='checkbox' || inp.type==='radio')
				? (inp.checked ? '✓' : '')
				: (inp.value || '')
			inp.replaceWith(make_text_span(txt))
		}
		const areas = node.querySelectorAll('textarea')
		for (let i = areas.length - 1; i >= 0; i--) {
			areas[i].replaceWith(make_text_span(areas[i].value || ''))
		}

	// neutralize contenteditable (rich text editors)
		const editables = node.querySelectorAll('[contenteditable="true"]')
		for (let i = editables.length - 1; i >= 0; i--) {
			editables[i].removeAttribute('contenteditable')
		}

	node.classList.add('print_flat')


	return node
}//end flatten_print_node



/**
* MAKE_TEXT_SPAN
* Creates a minimal <span class="print_value"> containing the given text,
* used by flatten_print_node to replace form controls with inert equivalents.
* @param {string} text - the text content to display (may be empty)
* @returns {HTMLElement} a <span> element with class 'print_value'
*/
const make_text_span = function(text) {
	const span = document.createElement('span')
	span.className = 'print_value'
	span.textContent = text
	return span
}//end make_text_span



/**
* BUILD_RELATION_NODE
* Fallback renderer for relation/portal components that have no table (no
* entries, or entries lack a matching ddinfo label). Builds a <div> list of
* one <div class="relation_item"> per related record whose ddinfo label can be
* resolved. When no labels are available but entries exist, renders a single
* <span class="relation_empty"> with the numeric count as a last resort.
* ddinfo items in datum.data are filtered by exact (section_id, section_tipo)
* match so multi-section portals resolve each label correctly.
* @param {Object} component - built portal/relation instance with .data.entries
*   and .datum.data (ddinfo items); a bare object with empty arrays is accepted
*   (used when called with a stub on the empty-entries branch).
* @returns {HTMLElement} <div class="wrapper_component relation_value"> container
*/
const build_relation_node = function(component) {

	const wrap = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'wrapper_component relation_value'
	})

	const entries	= (component.data && Array.isArray(component.data.entries)) ? component.data.entries : []
	const ddinfo	= (component.datum && Array.isArray(component.datum.data))
		? component.datum.data.filter(x => x.tipo==='ddinfo')
		: []

	let rendered = 0
	for (let i = 0; i < entries.length; i++) {
		const e		= entries[i]
		const info	= ddinfo.find(d => d.section_id===e.section_id && d.section_tipo===e.section_tipo)
		const label	= (info && info.value)
			? (Array.isArray(info.value) ? info.value.join(', ') : String(info.value))
			: null
		if (label) {
			ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'relation_item',
				text_content		: label,
				parent			: wrap
			})
			rendered++
		}
	}

	// fallback: at least show the related-record count when labels are absent
	if (rendered===0 && entries.length>0) {
		ui.create_dom_element({
			element_type	: 'span',
			class_name		: 'relation_empty',
			text_content	: entries.length + '',
			parent			: wrap
		})
	}


	return wrap
}//end build_relation_node



/**
* LOAD_ALL_ENTRIES
* Ensures that a portal/relation component has ALL its related records loaded,
* not just the first page. Portals default to a server-side pagination limit
* (typically ~10 entries). When component.data.pagination.total exceeds the
* number of loaded entries, this function:
*  1. Clones the existing request_config.
*  2. Sets sqo.limit = total and sqo.offset = 0 on the clone.
*  3. Destroys the original component instance.
*  4. Rebuilds a fresh instance with the expanded limit.
* Returns the original component unchanged when total ≤ loaded (already
* complete) or when request_config / sqo is absent (cannot be overridden).
* (!) The destroyed component must not be used after this call; the return
* value is always the component to use.
* @param {Object} self - tool_print instance (passed as caller to get_instance)
* @param {Object} component - the already-built portal component (may be destroyed)
* @param {Object} opts - rebuild parameters:
*   {model, tipo, section_tipo, section_id, lang, view: string, box_id: string|number}
* @returns {Promise<Object>} component instance with all entries in .data.entries
* @throws {Error} when the rebuild could not be read
*/
export const load_all_entries = async function(self, component, opts) {

	const pag		= component.data && component.data.pagination
	const total		= pag && pag.total
	const loaded	= (component.data && Array.isArray(component.data.entries)) ? component.data.entries.length : 0

	if (!total || total <= loaded) {
		return component // nothing more to load
	}

	// rebuild with a request_config whose sqo.limit covers the whole relation
	const rc = (component.context && component.context.request_config)
		? clone(component.context.request_config)
		: null
	if (!rc || !rc[0] || !rc[0].sqo) {
		return component // can't override; keep the first page
	}
	rc[0].sqo.limit = total
	rc[0].sqo.offset = 0

	try { component.destroy(true, true, true) } catch (e) { /* noop */ }

	const full = await get_instance({
		model			: opts.model,
		tipo			: opts.tipo,
		section_tipo	: opts.section_tipo,
		section_id		: opts.section_id,
		lang			: opts.lang,
		mode			: 'edit',
		permissions		: 1,
		view			: opts.view || 'default',
		id_variant		: 'tool_print_' + opts.box_id + '_all',
		request_config	: rc,
		caller			: self
	})
	if (await full.build(true)===false) {
		// its first page is not the relation (render_box_content shows the error)
		try { full.destroy(true, true, true) } catch (e) { /* noop */ }
		throw new Error('tool_print: the whole relation could not be read: ' + opts.tipo)
	}


	return full
}//end load_all_entries



/**
* RENDER_BOX_CONTENT
* Main entry point: decides which rendering path to use for the given box and
* writes the result into box.content_node. Three branches:
*
*  1. static_text — in-place contenteditable editor (heading / caption text
*     the user types manually; persisted as box.static.text via mark_dirty).
*
*  2. Placeholder — when not in fill mode, no preview_id, box is not a
*     component, or component_ref is missing: renders a cheap dashed-frame
*     placeholder (label only, no instance built).
*
*  3. Fill mode component — instantiates the component read-only and renders
*     its value:
*     - RELATION/PORTAL: render_relation_table (cached per-record; column
*       changes reuse the cache).
*     - LITERAL: fresh get_instance + render_component_value + clone; destroyed
*       immediately. Text areas get 'edit' mode (full_value_mode) because list
*       mode truncates server-side.
*     After rendering, a .print_label div (field name) is prepended inside
*     content_node; the box.show_label CSS flag hides it when false.
*
* Errors in fill mode are caught per-box: render_error_placeholder replaces
* the content with a warning span so the rest of the layout is unaffected.
*
* @param {Object} self - tool_print instance (carries fill_mode, preview_section_id)
* @param {Object} box - box descriptor (carries content_node, type, component_ref,
*   render.lang, table_columns, show_table_header, id, static; mutated by
*   render_relation_table on the relation path)
* @returns {Promise<boolean>} always true (even on error — the placeholder replaces content)
*/
export const render_box_content = async function(self, box) {

	const content = box.content_node
	if (!content) return false

	// static free-text box: editable in place (e.g. "Report of …")
		if (box.type==='static_text') {
			render_static_text(self, box)
			return true
		}

	// template / placeholder mode: cheap label, no instance built
		const preview_id = self.preview_section_id
		if (!self.fill_mode || !preview_id || box.type!=='component' || !box.component_ref) {
			render_placeholder(box)
			return true
		}

	// fill mode: instantiate the component read-only and render its value
		try {

			const ref	= box.component_ref
			const lang	= (box.render?.lang && box.render.lang!=='inherit')
				? box.render.lang
				: page_globals.dedalo_data_lang

			let value_node = null

			if (is_table_block(box)) {

				// RELATION/PORTAL → cached table. The portal is built (API) only once
				// per record; column remove/reorder/resize and return-from-print reuse
				// the cache (no API) — only a newly added column fetches its cells.
				value_node = await render_relation_table(self, box, ref, lang, preview_id)

			} else {

				// LITERAL → flat value, cloned inert. PERFORMANCE: when the print pass
				// pre-fetched a bulk datum (self._print_datum, one read for all records
				// and components), build from the injected data with build(false) — NO
				// per-cell API call (mirrors how a section list renders its rows). Fall
				// back to a fresh build(true) when the datum lacks this component.
				// Text areas use edit mode (list mode truncates ~220 chars server-side).
				const mode		= full_value_mode(ref.model)
				const datum		= self._print_datum
				const entry		= datum ? get_datum_entry(datum, { tipo: ref.tipo, section_tipo: ref.section_tipo, section_id: preview_id, mode }) : null
				const ctx_desc	= datum ? get_datum_context(datum, { tipo: ref.tipo, section_tipo: ref.section_tipo }) : null
				const use_datum	= !!(entry && ctx_desc)

				const opts = {
					model			: ref.model,
					tipo			: ref.tipo,
					section_tipo	: ref.section_tipo,
					section_id		: preview_id,
					lang			: lang,
					mode			: mode,
					permissions		: 1,
					view			: 'print',
					id_variant		: 'tool_print_' + box.id,
					caller			: self
				}
				if (use_datum) {
					opts.context	= clone(ctx_desc)
					opts.data		= entry
					opts.datum		= datum
				}
				const component = await get_instance(opts)
				await component.build(use_datum ? false : true)
				const node = await render_component_value(component, ref.model, { columns: box.table_columns, self, lang })
				value_node = node ? node.cloneNode(true) : null
				try { component.destroy(true, true, true) } catch (e) { /* noop */ }
			}

			content.replaceChildren()
			// optional field label (identifies the component); CSS hides it when
			// box.show_label===false via the .hide_label class on box_content
			ui.create_dom_element({
				element_type	: 'div',
				class_name		: 'print_label',
				text_content		: ref.label_snapshot || '',
				parent			: content
			})
			if (value_node) content.appendChild(value_node)

		} catch (error) {
			console.error('tool_print render_box_content error for box', box.id, error)
			render_error_placeholder(box, ref_label(box))
		}


	return true
}//end render_box_content



/**
* STATIC_TEXT_PLAIN
* The text of a static_text box as the editor shows it. A box that says `plain`
* holds the text itself, '<sic>' and '&amp;' included (RDA-1339). One without the
* mark was saved before it and may hold the editor's innerHTML (typing produced <div>/<br> line breaks, maybe <b>): its markup is
* read in an INERT document (DOMParser: no script runs, no resource loads) and
* only the text comes out, block ends and <br> as line breaks. Never a parse
* into the live page.
* @param {{text?:string|null, plain?:boolean}} stored - box.static
* @returns {string}
*/
export const static_text_plain = function(stored) {
	const raw = String(stored.text ?? '')
	if (stored.plain === true || !/[<&]/.test(raw)) {
		return raw
	}
	const with_breaks = raw
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(div|p|h[1-6]|li)>/gi, '\n')
	const doc = new DOMParser().parseFromString(with_breaks, 'text/html')
	return (doc.body.textContent || '').replace(/\n$/, '')
}//end static_text_plain



/**
* RENDER_STATIC_TEXT
* Renders a static_text box as an in-place contenteditable editor so the user
* can type free text (headings, captions such as "Report of …") that no
* component provides. The content is PLAIN TEXT, marked so (`plain`): box.static.text
* holds the editor's innerText (line breaks as '\n', shown by the editor's
* white-space:pre-wrap) and is persisted via self.mark_dirty() on every input
* event. Formatting is the box's style (font, align, colour), never markup: a
* template is a stored record, so its text reaches the DOM as a text node
* (ZERO MARKUP CONCATENATION, render_escape_tripwire) — a template saved
* before this rule stored the editor's innerHTML and is read back as the text
* it showed (static_text_plain). Mousedown is stopped to prevent the canvas
* drag handler from intercepting typing.
* (!) box.static is initialised to {} here if absent — callers must not
* assume static was pre-populated before render_static_text runs.
* @param {Object} self - tool_print instance (must expose mark_dirty method)
* @param {Object} box - box descriptor with content_node and optional static.text
*/
const render_static_text = function(self, box) {

	const content = box.content_node
	content.replaceChildren()

	box.static = box.static || {}

	const editor = ui.create_dom_element({
		element_type	: 'div',
		class_name		: 'static_text_edit',
		text_content	: static_text_plain(box.static),
		parent			: content
	})
	editor.contentEditable = 'true'
	editor.spellcheck = false
	editor.dataset.placeholder = 'Text…'

	editor.addEventListener('input', () => {
		box.static = { text: editor.innerText, plain: true }
		self.mark_dirty?.()
	})
	// keep typing/clicks inside the editor from starting a box drag
	editor.addEventListener('mousedown', (e) => e.stopPropagation())
}//end render_static_text



/**
* RENDER_PLACEHOLDER
* Template-edit placeholder: clears the content node and inserts a single
* <span class="box_placeholder no_print"> carrying the component's label.
* Used when not in fill mode (template is being designed, not previewed).
* 'no_print' keeps this span out of the actual print output.
* @param {Object} box - box descriptor with content_node and component_ref
*/
const render_placeholder = function(box) {
	const content = box.content_node
	content.replaceChildren()
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'box_placeholder no_print',
		text_content		: ref_label(box),
		parent			: content
	})
}//end render_placeholder



/**
* RENDER_ERROR_PLACEHOLDER
* Graceful degradation: clears the content node and inserts a
* <span class="box_placeholder box_unavailable"> with a warning prefix ('⚠ ')
* and the component label. Invoked by the catch block in render_box_content
* when the component cannot be instantiated or rendered (e.g. the tipo was
* removed from the ontology, or a network error occurred). Keeping the box
* visible (with a warning) preserves the surrounding layout geometry.
* @param {Object} box - box descriptor with content_node
* @param {string} label - human-readable identifier (from ref_label)
*/
const render_error_placeholder = function(box, label) {
	const content = box.content_node
	content.replaceChildren()
	ui.create_dom_element({
		element_type	: 'span',
		class_name		: 'box_placeholder box_unavailable',
		text_content	: '⚠ ' + label,
		parent			: content
	})
}//end render_error_placeholder



/**
* REF_LABEL
* Returns the most human-readable available label for a box. Prefers
* box.component_ref.label_snapshot (the ontology label snapshotted when the
* component was dragged onto the layout) and falls back to box.type (e.g.
* 'static_text') when no ref is stored. Used in placeholders and error nodes.
* @param {Object} box - box descriptor
* @returns {string} display label for the box
*/
const ref_label = function(box) {
	return (box.component_ref && box.component_ref.label_snapshot)
		? box.component_ref.label_snapshot
		: (box.type || 'box')
}//end ref_label



// @license-end
