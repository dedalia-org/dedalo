# Events

> See also: [Browser client](client/index.md) · [Server-side observers](system/observers.md) · [Glossary](../understanding/glossary.md)

Dédalo implements an event manager used across all ontology definitions (areas, sections, components, tools, services, etc). The event manager is an observer/observable pattern, but the connection between instances is made with tokens. The event manager centralizes all events fired by observables and runs some functions or methods of the observers.

!!! note "Client vs server"
    Everything below through **Active events** documents the **client-side** `event_manager` — pure browser JavaScript (`core/common/js/event_manager.js`) served as-is by the server. The server additionally has its own **server-side observer** mechanism, driven by the same `properties.observe` configuration but running on save instead of in the tab — see [Server-side observers](#server-side-observers) below.

## Event definition

Every event is created as unique and centralize object, all instances can subscribe to events created by others or create new ones, all events are by definition:

- Auto-explained. Each event is auto-explained, the event_name is the key to subscribe or publish
- Controlled by instances. The instances has control to create new ones and destroy it
- Self-contained. The token is stored in the instances to be referenced in the event manager; the instance stores only the token to call it.
- objects with only 3 properties.

All events are stored in the events array of the event manager.

 Events format:

```json
[{
    "event_name"  : "update_data",  //string. The common name of the events for fired by publish/changes as 'activate_component'
    "token"       : "event_1",      //string. Unique id stored in the instance for control the event as 'event_19'
    "callback"    : "sync_data()"   //method/function. The method or function that will fired when publish/change will fired
}]
```

## Event manager class

The event_manager class is instantiated by the page.

Event manager defines few methods and store all events in a common and shared array named `events`.

### Reference

#### subscribe()

Add received event to the events list array

```js
subscribe(event_name, callback) 
```

##### Parameters

- `event_name` : String with the name of the event to be subscribed, the event will be created into the events property. The name can contain some unique combination of parameters to identify the event as language or the own id of the component.
- `callback` : Method or function to be performed when the event is fired like: 'fn_activate_component'

!!! tip "Naming events"
    Using a combination of parameters added to the event name is possible to create a specific context to perform the event. For ex:
    ```event_manager.subscribe('render_' + self.lang, fn_render_lang)``` only will fire with the publisher send a render event with specific lang ignoring all other render events.

##### Returns

subscribe returns a string with the `token`. The string token is created with incremental number at the end like: 'event_270'

##### Using

```js
import {event_manager} from '../../common/js/event_manager.js'

event_manager.subscribe('activate_component', fn_activate_component)

function fn_activate_component(component) {
    console.log("component activated: ",component.label);
}
```

##### Automatic subscription

Event could be defined into the ontology as a property of the components. When a component has an event defined Dédalo will subscribe it into the event manager automatically.

**Scope of the automatic subscription:** The ontology can define an observer property that specifies the tipo that this component will listen, therefore the event has a scope of the same section_tipo and same section_id for the observer and observable.

To create the name of the event a id is created with this rule:

```js
const event     = self.context.properties.observe[i].client.event
const id_base   = section_tipo +'_'+ section_id +'_'+ component_tipo
const perform   = self.context.properties.observe[i].client.perform
```

All components have their own id_base and can be referenced as `self.id_base`, so the event can be fired by:

```js
event_manager.publish(event +'_'+ self.section_tipo +'_'+ self.section_id +'_'+ self.tipo, perform)
```

or the short format with the id_base of the observable component:

```js
event_manager.publish(event +'_'+ self.id_base, perform)
```

## Server-side observers

One ontology key, `properties.observe`, drives two mechanisms that share nothing
but their configuration:

- **Client-side** — everything documented above. An entry's `client` half makes
  the browser `event_manager` fire the observer component's callback live, in
  the open tab. Pure UI reactivity; nothing is stored.
- **Server-side** — an entry's `server` half makes the server **recompute** the
  observer after the observed component's save commits: an external mirror is
  rebuilt, an info/state widget is recomputed into a Time Machine row, or a
  relay re-enters propagation so a dependency chain continues. This runs on
  every save door (editor, import, API tool, duplicate), not only on an
  interactive edit.

The two halves are independent: an entry may carry either, both or neither, and
both are common: on the ontology this manual is written against, 60 of the 136
`observe` entries are client-only and the other 76 carry a `server` half.

The one thing worth knowing here, because it is the opposite of the client side:
**the server edge is declared by the observer alone.** The observed component
does not have to name its watchers, and the `properties.observers` array that
used to be required for that is now legacy.

Everything else — which records each observer recomputes on, the value law of
`set_dato_external`, the grow-only fail-safe, the bounded cascade, and how to
diagnose an observer that did not fire — is on its own page:
**[Server-side observers](system/observers.md)**.

## Active events

### 3d_quality_change_

```js
event_manager.publish('3d_quality_change_'+self.id, file_url)
```

**Emitted by:**

- render_edit_component_3d.js

### activate_component

```js
event_manager.publish('activate_component', component)
```

**Emitted by:**

- ui.js

**Subscribed by:**

- page.js (`lock_activation_handler`): asks the server for the component's focus lock. Every activation is a ticket (`begin_lock_activation`), and the next activation ends it, even one that takes no lock, such as a read-only field. The lock is asked after an idle tick, and only if the field is still the active one by then. A lock answer acts only while its ticket is current and its component is still the active one, not destroyed (`lock_answer_is_current`). A late answer to a field the user already left therefore never blurs the newer field and never opens a warning about the old one. The watch that re-activates a field once its holder releases it belongs to the same ticket, so the next activation, or the page's destroy, stops it.

### active_layer_

```js
event_manager.publish('active_layer_'+self.id, layer)
```

**Emitted by:**

- vector_editor.js

### add_row_

```js
event_manager.publish('add_row_'+ self.id)
```

**Emitted by:**

- buttons.js

### api_error

```js
event_manager.publish('api_error', api_error)
```

Every failed request, as ONE `ApiError` ([errors](system/errors.md)). `page.js` acts on its code (login again, no access). A failure that the caller declared its own (`silent_error`) is not published.

**Emitted by:**

- data_manager.js

### api_notices

```js
event_manager.publish('api_notices', {notices: json.notices, api_response: json})
```

The notices of an answer that succeeded. `page.js` shows them. Nothing is published when the caller asked for them itself (`notices: 'caller'`).

**Emitted by:**

- data_manager.js

### build_tag_

```js
event_manager.publish('build_tag_'+ self.id_base, {caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### built_

```js
event_manager.publish('built_' + self.id, self)
```

**Emitted by:**

- common.js
- component_common.js
- paginator.js

### button_edit_click

```js
event_manager.publish('button_edit_click', this)
```

**Emitted by:**

- component_portal.js

### change_lang

```js
event_manager.publish('change_lang', lang_value)
```

Published only after the server stored the new language.

**Emitted by:**

- menu.js

### change_publication_value_

```js
event_manager.publish('change_publication_value_'+self.id_base, value)
```

**Emitted by:**

- component_publication.js

### change_search_element

```js
event_manager.publish('change_search_element', self)
```

**Emitted by:**

- component_filter.js
- component_filter_records.js
- component_portal.js
- component_publication.js
- render_common.js
- render_edit_component_date.js
- render_search_component_3d.js
- render_search_component_av.js
- render_search_component_check_box.js
- render_search_component_date.js
- render_search_component_email.js
- render_search_component_external.js
- render_search_component_filter.js
- render_search_component_image.js
- render_search_component_input_text.js
- render_search_component_iri.js
- render_search_component_json.js
- render_search_component_number.js
- render_search_component_pdf.js
- render_search_component_portal.js
- render_search_component_publication.js
- render_search_component_radio_button.js
- render_search_component_section_id.js
- render_search_component_select.js
- render_search_component_svg.js
- render_search_component_text_area.js

### click_

```js
event_manager.publish('click_' + current_button.model)
```

**Emitted by:**

- render_area_graph.js
- render_area_thesaurus.js
- view_default_list_section.js
- view_graph_list_section.js

### click_no_tag_

```js
event_manager.publish('click_no_tag_'+ self.id_base, {caller: self})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_draw_

```js
event_manager.publish('click_tag_draw_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_geo_

```js
event_manager.publish('click_tag_geo_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_index_

```js
event_manager.publish('click_tag_index_'+ id_base, {tag: tag})
```

**Emitted by:**

- component_text_area.js
- view_default_edit_text_area.js
- view_indexation_edit_portal.js

### click_tag_lang_

```js
event_manager.publish('click_tag_lang_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_note_

```js
event_manager.publish('click_tag_note_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_pdf_

```js
event_manager.publish('click_tag_pdf_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_person_

```js
event_manager.publish('click_tag_person_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### click_tag_reference_

```js
event_manager.publish('click_tag_reference_'+ self.id_base, {tag: tag_obj})
```

**Emitted by:**

- view_default_edit_text_area.js
- view_indexation_edit_portal.js

### click_tag_tc_

```js
event_manager.publish('click_tag_tc_'+ self.id_base, {tag: tag_obj, caller: self, text_editor: text_editor})
```

**Emitted by:**

- view_default_edit_text_area.js

### create_fragment_

```js
event_manager.publish('create_fragment_'+ self.id, {
    caller  : self,
    key     : key,
    text_editor : current_text_editor
})
```

**Emitted by:**

- component_text_area.js

### create_geo_tag_

```js
event_manager.publish('create_geo_tag_'+ self.id_base, {
    caller      : self,
    text_editor : text_editor
})
```

**Emitted by:**

- view_default_edit_text_area.js

### create_note_tag_

```js
event_manager.publish('create_note_tag_'+ self.id_base + '_' + i, {
    caller      : self,
    text_editor : text_editor
})
```

**Emitted by:**

- view_default_edit_text_area.js

### create_reference_

```js
event_manager.publish('create_reference_'+ self.id_base + '_' + key, {
    caller      : self,
    text_editor : self
})
```

**Emitted by:**

- service_ckeditor.js

### deactivate_component

```js
event_manager.publish('deactivate_component', component)
```

**Emitted by:**

- ui.js

**Subscribed by:**

- page.js (`lock_release_handler`): releases the component's edit lock on the server, whichever way the field was left (a click outside, Escape, Tab). It waits for an idle tick: when the field active by then is on the same record, that field's own lock request replaces this one and nothing is sent.

### dedalo_notification

```js
event_manager.publish('dedalo_notification', page_globals.dedalo_notification)
```

The operator's maintenance banner: `{msg, class_name}` when one is set, `null` when none
(the wire sends `false`). It is adopted from a lock answer ONLY when the answer succeeded
(`ok: true`): a refused or failed answer carries no banner key and must not remove the
banner (RCY-295).

**Emitted by:**

- notifications.js — `adopt_dedalo_notification`, the one door every lock-answer reader
  (component_common.js, section.js, page.js) goes through
- render_page.js

### delete_section_

```js
event_manager.publish('delete_section_' + self.caller.id, {
    section_tipo    : self.caller.section_tipo,
    section_id      : self.caller.section_id,
    caller          : self.caller // section
})
```

**Emitted by:**

- render_inspector.js
- render_list_section.js

### destroy_

```js
event_manager.publish('destroy_'+self.id)
```

**Emitted by:**

- common.js

### drop_zone_addedfile

```js
event_manager.publish('drop_zone_addedfile', {file: entry})
```

Every row added to an upload queue: a local file, or one already on the server (`entry.status` `'staged'`).

**Emitted by:**

- render_edit_service_upload_queue.js

### drop_zone_success

```js
event_manager.publish('drop_zone_success', {file: entry, api_response: api_response})
```

One file of the queue finished uploading.

**Emitted by:**

- render_edit_service_upload_queue.js

### duplicate_section_

```js
event_manager.publish('duplicate_section_' + self.caller.id, {
    section_tipo    : self.caller.section_tipo,
    section_id      : self.caller.section_id,
    caller          : self.caller // section
})
```

**Emitted by:**

- render_inspector.js

### editor_ready_

```js
event_manager.publish('editor_ready_' + self.id, current_service_text_editor)
```

**Emitted by:**

- view_default_edit_text_area.js
- view_line_edit_text_area.js

### editor_tag_

```js
event_manager.publish('editor_tag_'+ change.type + '_change_' + self.id_base, change)
```

**Emitted by:**

- view_default_edit_text_area.js
- view_line_edit_text_area.js

### full_screen_

```js
event_manager.publish('full_screen_'+self.id, false)
```

**Emitted by:**

- render_edit_component_portal.js
- vector_editor.js
- view_default_edit_image.js

### image_quality_change_

```js
event_manager.publish('image_quality_change_'+self.id, img_src)
```

**Emitted by:**

- render_edit_component_image.js
- vector_editor.js

### key_up_esc

```js
event_manager.publish('key_up_esc' +'_'+ self.id_base, features.av_player.av_rewind_seconds)
```

**Emitted by:**

- view_default_edit_text_area.js

The text area publishes this event, and keeps the Escape key for it, only while an observer is subscribed (`owns_escape()`). With no observer, Escape deactivates the component like any other field.

### key_up_f2

```js
event_manager.publish('key_up_f2' +'_'+ self.id_base, evt.code)
```

**Emitted by:**

- component_text_area.js
- view_default_edit_text_area.js

### key_up_persons

```js
event_manager.publish('key_up_persons' +'_'+ self.id_base, key_person_number)
```

**Emitted by:**

- view_default_edit_text_area.js

### link_terms_

```js
window_base.event_manager.publish('link_terms_' + linker.id, [
    {section_tipo, section_id, label}
])
```

The terms picked in a thesaurus tree, for the component that is waiting for them (`linker`). The payload is ALWAYS an array, with one item for a single pick. `window_base` is the window that opened this one when the tree runs in a window of its own. The name comes from the constant `PICKER_LINK_CHANNEL_PREFIX`.

**Emitted by:**

- thesaurus_picker.js — `publish_link_terms`, the one publisher

### login_failed

```js
event_manager.publish('login_failed', api_response)
```

**Emitted by:**

- login.js

### login_successful

```js
event_manager.publish('login_successful', api_response)
```

**Emitted by:**

- login.js

A notification, published **before** the re-login identity decision
(`error_dispatch.settle_relogin_attempt`). It never authorises resuming queued
work: a subscriber that retries a save on it would replay the page user's edit
under whoever just logged in. Nothing in the client subscribes to it.

### menu_config_changed

```js
event_manager.publish('menu_config_changed', {source: 'config_areas'})
```

The configuration of the menu was saved: the menu is read again.

**Emitted by:**

- config_areas.js
- menu_skip_tipos.js

### new_section_

```js
event_manager.publish('new_section_' + self.id)
```

**Emitted by:**

- render_area_graph.js
- render_area_thesaurus.js
- render_inspector.js
- view_default_list_section.js
- view_graph_list_section.js

### notification

```js
event_manager.publish('notification', {msg: 'Text', type: 'warning', remove_time: 10000})
```

A message for the user: `page.js` shows it as a bubble. Any component or tool may publish it. Do not confuse it with [`dedalo_notification`](#dedalo_notification), the operator's banner.

**Emitted by:**

- data_manager.js, render_api_error.js, component_portal.js, ts_object.js, search.js and many others

### ontology_server_select_change

```js
event_manager.publish('ontology_server_select_change', server ? (server.tld || null) : null)
```

**Emitted by:**

- render_update_ontology.js

### paginator_goto_

```js
event_manager.publish('paginator_goto_'+self.id, offset)
```

**Emitted by:**

- paginator.js

### paginator_show_all_

```js
event_manager.publish('paginator_show_all_' + self.id)
```

**Emitted by:**

- paginator.js

### process_done

```js
event_manager.publish('process_done', {pid: pid})
```

**Emitted by:**

- render_tool_propagate_component_data.js

### process_uploaded_file_done_

```js
event_manager.publish('process_uploaded_file_done_' + self.id, api_response)
```

**Emitted by:**

- tool_upload.js

### quit

```js
event_manager.publish('quit', self)
```

The user leaves the session.

**Emitted by:**

- login.js

### relation_list_paginator_

```js
event_manager.publish('relation_list_paginator_' + self.section_tipo, self)
```

**Emitted by:**

- relation_list.js (from the `paginator_goto_<id>` event of its `paginator` instance)

### remove_element_

```js
event_manager.publish('remove_element_'+self.id, ar_locators[i].id)
```

**Emitted by:**

- component_portal.js

### render_

```js
event_manager.publish('render_'+self.id, result_node)
```

**Emitted by:**

- common.js
- view_default_autocomplete.js

### render_component_filter_

```js
event_manager.publish('render_component_filter_' + current_instance.section_tipo, current_instance)
```

**Emitted by:**

- view_default_edit_section_record.js

### render_instance

```js
event_manager.publish('render_instance', self)
```

**Emitted by:**

- area.js
- area_graph.js
- area_maintenance.js
- area_thesaurus.js
- section.js

### render_page

```js
event_manager.publish('render_page')
```

**Emitted by:**

- render_page.js

### request_activity

```js
event_manager.publish('request_activity', {level, pending})
```

How long the page has been waiting for the server. Published only when the level changes.

**Emitted by:**

- data_manager.js

### reset_paginator_

```js
event_manager.publish('reset_paginator_' + self.id, limit)
```

**Emitted by:**

- paginator.js

### save

```js
event_manager.publish('save', {
    instance        : self,
    api_response    : null,
    msg             : msg
})
```

**Emitted by:**

- component_common.js

### save_

```js
event_manager.publish('save_'+ self.id_base,
    {
        instance        : self,
        api_response    : response
    }
)
```

**Emitted by:**

- component_common.js

### section_deleted

```js
event_manager.publish('section_deleted', {
    section_tipo    : self.section_tipo,
    deleted         : deleted, // ids
    delete_mode     : delete_mode
})
```

With `delete_mode` `'delete_data'` the records still exist, empty.

**Emitted by:**

- section.js

### session_activity

```js
event_manager.publish('session_activity')
```

An answer arrived, so the server's session is alive. It restarts the client's idle clock (`session_expiry.js`).

**Emitted by:**

- data_manager.js

### set_lang_value_

```js
event_manager.publish('set_lang_value_' + self.id_base , datalist_item.section_id)
```

**Emitted by:**

- view_default_edit_select.js

### show_save_button_

```js
event_manager.publish( 'show_save_button_' + self.id )
```

**Emitted by:**

- view_default_edit_security_access.js

### sync_data_

```js
event_manager.publish('sync_data_'+id_base_lang, {
    caller          : self,
    changed_data    : null
})
```

**Emitted by:**

- common.js
- component_common.js

### tab_active_

```js
event_manager.publish('tab_active_'+tipo, child_node)
```

**Emitted by:**

- render_section_tab.js

### text_selection_

```js
event_manager.publish('text_selection_'+ self.id, {selection: selection, caller: self})
```

**Emitted by:**

- view_default_edit_text_area.js

### theme_changed

```js
event_manager.publish('theme_changed', t)
```

**Emitted by:**

- theme.js

### tm_edit_record

```js
event_manager.publish('tm_edit_record', data)
```

**Emitted by:**

- view_tm_list_section.js

### toggle_search_panel_

```js
event_manager.publish('toggle_search_panel_'+self.id)
```

**Emitted by:**

- page.js
- render_area_graph.js
- render_area_thesaurus.js
- render_inspector.js
- view_base_list_section.js
- view_default_list_section.js
- view_graph_list_section.js
- view_graph_solved_section.js
- view_thesaurus_list_section.js
- view_tool_cataloging_mosaic.js

### ts_add_child_

```js
event_manager.publish('ts_add_child_' + data_obj.caller, {
    locator         : data_obj.locator,
    new_ts_section  : {
        section_id      : new_section_id,
        section_tipo    : section_tipo
    },
    callback : fn_callback
})
```

**Emitted by:**

- drag_and_drop.js

### update_area_radio_

```js
event_manager.publish('update_area_radio_' + self.id + '_' + current_parent.tipo + '_' + current_parent.section_tipo, value_to_propagate)
```

**Emitted by:**

- component_security_access.js
- view_default_edit_security_access.js

### update_item_value_

```js
event_manager.publish('update_item_value_' + self.id + '_' + item.tipo + '_' + item.section_tipo, input_value)
```

**Emitted by:**

- component_security_access.js
- view_default_edit_security_access.js

### update_sections_list_

```js
event_manager.publish('update_sections_list_' + self.id)
```

**Emitted by:**

- render_search.js

### update_value_

```js
event_manager.publish('update_value_'+id_base, {
    caller          : self
})
```

**Emitted by:**

- component_common.js
- component_portal.js

### update_widget_value_

```js
event_manager.publish(`update_widget_value_${i}_${widget_id}`, widget_value)
```

**Emitted by:**

- component_info.js

### updated_layer_data_

```js
event_manager.publish('updated_layer_data_'+ self.id_base,
    {
        layer: {
            type        : 'geo',
            layer_id    : layer_id
        },
        caller: self
    }
)
```

**Emitted by:**

- component_geolocation.js

### updated_subtitles_file_

```js
event_manager.publish('updated_subtitles_file_' + self.media_component.id, {
    lang : self.transcription_component.data.lang
})
```

**Emitted by:**

- render_tool_transcription.js

### upload_file_done_

```js
event_manager.publish('upload_file_done_' + self.caller.id, {file_data : api_response.file_data})
```

**Emitted by:**

- service_upload.js

### upload_file_status_

```js
event_manager.publish('upload_file_status_'+id, {
    value   : 0,
    msg     : 'Loading file ' + file.name
})
```

**Emitted by:**

- service_upload.js

### user_navigation

```js
event_manager.publish('user_navigation', user_navigation_rqo)
```

**Emitted by:**

- dashboard.js
- page.js
- render_list_section.js
- render_menu_mobile.js
- render_menu_tree.js
- render_user_activity.js
- section.js
- view_mini_section_record.js

### viewer_ready_

```js
event_manager.publish('viewer_ready_'+self.id, viewer_3d)
```

**Emitted by:**

- view_default_edit_3d.js

### window_blur_

```js
event_manager.publish('window_blur_'+self.id, self)
```

The window opened to edit a linked record was left, and the component was read again.

**Emitted by:**

- component_portal.js
