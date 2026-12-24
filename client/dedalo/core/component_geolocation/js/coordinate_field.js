// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/



/**
* COORDINATE_FIELD
* The one door between the text of a coordinate input (lat, lon, zoom, alt) and the number
* the record holds: reading it, and showing that a text was refused.
*/



// imports
	import {ui} from '../../common/js/ui.js'



// what a coordinate field accepts: ONE whole decimal number, nothing before or after it
const COORDINATE_TEXT	= /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i
// what a TYPED number may be (WGS84 degrees; a Leaflet zoom is never negative; altitude is free)
const COORDINATE_RANGE	= {
	lat		: [-90, 90],
	lon		: [-180, 180],
	zoom	: [0, Infinity]
}



/**
* READ_COORDINATE
* The number a coordinate FIELD holds: the whole text or nothing. A decimal comma is a
* decimal point ('41,3874' is 41.3874, as component_number and the import read it).
* (!) Never parseFloat: it stops at the first character it does not know, so '41,3874' and
* '41.38 N' became 41 and 41.38 without a word (RDA-882).
* @param {string|number} text - The raw field content
* @returns {{valid:boolean, value:number|null}} An empty field is valid and holds null (no
*   coordinate); a text that is not one number is not valid
*/
export const read_coordinate = function(text) {

	const plain = String(text ?? '').trim().replace(',', '.')
	if (plain==='') {
		return {valid : true, value : null}
	}
	const value = COORDINATE_TEXT.test(plain) ? Number(plain) : NaN

	return Number.isFinite(value)
		? {valid : true, value : value}
		: {valid : false, value : null}
}//end read_coordinate



/**
* PARSE_COORDINATE
* read_coordinate for a value the user TYPES into the field `name`: the number must also be
* one that field can hold (COORDINATE_RANGE).
* @param {string} name - 'lat' | 'lon' | 'zoom' | 'alt'
* @param {string|number} text - The raw field content
* @returns {{valid:boolean, value:number|null}}
*/
export const parse_coordinate = function(name, text) {

	const read		= read_coordinate(text)
	const [min, max]= COORDINATE_RANGE[name] || [-Infinity, Infinity]
	if (read.value!==null && (read.value < min || read.value > max)) {
		return {valid : false, value : null}
	}

	return read
}//end parse_coordinate



/**
* MARK_COORDINATE_FIELD
* Shows, or takes back, that a coordinate field holds a text the record did not take. The
* component keeps its error state while ANY of its fields is refused.
* @param {HTMLElement|null} input - The field
* @param {boolean} valid
* @returns {void}
*/
export const mark_coordinate_field = function(input, valid) {

	if (!input) {
		return
	}
	if (!valid) {
		input.setAttribute('aria-invalid', 'true')
		ui.component.error(true, input)
		return
	}
	if (!input.hasAttribute('aria-invalid')) {
		return
	}
	input.removeAttribute('aria-invalid')
	if (!input.parentNode?.querySelector('[aria-invalid]')) {
		ui.component.error(false, input)
	}
}//end mark_coordinate_field



// @license-end
