// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/



/**
* APPLIED_FILES
* The files an `apply_rotation` answer rewrote. A crop with the angle at 0 rotates nothing
* and lists its files under `cropped` only: both lists count, or an applied crop reads as
* a failure and is applied a second time (RDA-345).
*
* @param {Object} rotation_data - `{rotated:[path], cropped:[path], errors:[string]}`
* @returns {Array<string>} The rewritten files; empty = nothing was applied.
*/
export const applied_files = function(rotation_data) {

	return [rotation_data?.rotated, rotation_data?.cropped].filter(Array.isArray).flat()
}//end applied_files



// @license-end
