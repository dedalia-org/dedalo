/**
 * PHONE JUDGE — the phone contract, measured in a rendered page. Shared by
 * scripts/tool_viewport_check.ts (test:tools:phone) and
 * scripts/page_viewport_check.ts (test:pages:phone), so a tool and a page can
 * never be held to two different rules.
 */

import type { Page } from 'puppeteer';
import { PHONE_VIEWPORT } from '../../test/helpers/tool_phone_ratchet.ts';

export const PHONE_DEVICE = {
	viewport: { ...PHONE_VIEWPORT, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
	userAgent:
		'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};

/** A control allowed under the floor: down to `min` px, never lower. */
export interface PhoneExemption {
	selector: string;
	min: number;
	/** also allowed field text under 16px */
	fieldText?: boolean;
	reason: string;
}

export interface PhoneJudgeOptions {
	/** What is judged; page-level scroll is judged as well unless `boxed`. */
	root: string;
	errorPanel: string;
	minTarget: number;
	/** A modal over another page: judge the root's own box, not the page's width. */
	boxed?: boolean;
	/** Judge everything that answers a tap (links, .button, pointer cursors), not only form controls. */
	anyTappable?: boolean;
	/** Judge the 16px floor of field text. */
	fieldText?: boolean;
	exempt?: readonly PhoneExemption[];
}

/** Every breach of the contract, and which exemptions were really needed. */
export async function judgePhone(
	page: Page,
	options: PhoneJudgeOptions,
): Promise<{ problems: string[]; used: string[] }> {
	return await page.evaluate((o: PhoneJudgeOptions) => {
		const out: string[] = [];
		const vw = window.innerWidth;
		const used = new Set<string>();
		const roots = [...document.querySelectorAll(o.root)];
		if (roots.length === 0) return { problems: [`no ${o.root} in the page`], used: [] };
		const errorPanel = document.querySelector(o.errorPanel);
		if (errorPanel)
			out.push(`rendered its ERROR panel: ${(errorPanel.textContent ?? '').trim().slice(0, 160)}`);

		const describe = (el: Element): string => {
			const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/).slice(0, 3).join('.');
			const text = (el.textContent ?? '').trim().slice(0, 24);
			return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${text ? ` "${text}"` : ''}`;
		};

		// a control past the edge INSIDE an on-screen horizontal scroller
		// (overflow-x auto/scroll — a table box, the print tool's A4
		// preview) is reachable by panning that box, not the page
		const inContainedScroller = (el: Element): boolean => {
			for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
				const ox = getComputedStyle(a).overflowX;
				if (ox === 'auto' || ox === 'scroll') {
					const r = a.getBoundingClientRect();
					return r.right <= vw + 1 && r.left >= -1;
				}
			}
			return false;
		};
		if (o.boxed) {
			// the page behind is the record page; judge the tool's own box
			for (const root of roots) {
				const r = root.getBoundingClientRect();
				if (r.right > vw + 1 || r.left < -1)
					out.push(`tool box off-screen: ${Math.round(r.left)}..${Math.round(r.right)}`);
				if (root.scrollWidth > root.clientWidth + 1) {
					out.push(`tool content wider than its box: ${root.scrollWidth} > ${root.clientWidth}`);
					// name the widest offenders (outermost first) so the fix has an address
					const culprits = [...root.querySelectorAll('*')]
						.filter((el) => el.getBoundingClientRect().right > vw + 1 && !inContainedScroller(el))
						.filter(
							(el) => !el.parentElement || el.parentElement.getBoundingClientRect().right <= vw + 1,
						);
					for (const el of culprits.slice(0, 4)) {
						const r = el.getBoundingClientRect();
						out.push(
							`  overflows at ${Math.round(r.right)}px: ${describe(el)} (w ${Math.round(r.width)}, min-width ${getComputedStyle(el).minWidth})`,
						);
					}
				}
			}
		} else {
			const sw = document.documentElement.scrollWidth;
			if (sw > vw + 1) out.push(`page scrolls sideways: scrollWidth ${sw} > ${vw}`);
		}

		const selector =
			'button, select, input:not([type=hidden]), textarea, [role=button], .button.tool_button';
		const controls = new Set<Element>();
		for (const root of roots) {
			for (const el of root.querySelectorAll(selector)) controls.add(el);
			if (!o.anyTappable) continue;
			for (const el of root.querySelectorAll('*')) {
				const parent = el.parentElement;
				const tappable =
					el.matches('a[href], .button, [contenteditable=true], [tabindex="0"]') ||
					(getComputedStyle(el).cursor === 'pointer' &&
						parent !== null &&
						getComputedStyle(parent).cursor !== 'pointer');
				// an icon inside a button or a label is not a target of its own
				if (tappable && !parent?.closest('button, a[href], [role=button], label')) controls.add(el);
			}
		}
		for (const el of controls) {
			const r = el.getBoundingClientRect();
			if (r.width < 1 || r.height < 1) continue; // not rendered (a hidden file input)
			const style = getComputedStyle(el);
			// DISABLED controls are judged too: a disabled control is the same
			// target the moment it is enabled (the assistant's composer is
			// disabled on a server without the agent, and hid a 32px input)
			if (style.visibility === 'hidden' || (o.anyTappable && !el.checkVisibility())) continue;
			// scrolled out of a contained scroller is fine; off the PAGE is not
			if (r.right > vw + 1 || r.left < -1) {
				if (!inContainedScroller(el))
					out.push(`off-screen (${Math.round(r.left)}..${Math.round(r.right)}): ${describe(el)}`);
			}
			const type = el.getAttribute('type');
			if (type === 'checkbox' || type === 'radio') continue; // judged by their label
			if (
				o.fieldText &&
				el.matches('input, textarea, select, [contenteditable=true]') &&
				type !== 'file' &&
				type !== 'range' &&
				Number.parseFloat(style.fontSize) < 16 &&
				!o.exempt?.some((e) => e.fieldText && el.matches(e.selector) && used.add(e.selector))
			)
				out.push(`field text ${style.fontSize} (iOS zooms under 16px): ${describe(el)}`);
			const side = Math.min(r.width, r.height);
			if (side < o.minTarget - 0.5) {
				const allowed = o.exempt?.find((e) => el.matches(e.selector) && side >= e.min - 0.5);
				if (allowed) {
					used.add(allowed.selector);
					continue;
				}
				out.push(`small target ${Math.round(r.width)}×${Math.round(r.height)}: ${describe(el)}`);
			}
		}
		// SQUEEZED TEXT: a column so narrow its words stand one letter per
		// line ("N/ú/m/e/r/o") passes every geometric check above and is
		// still unreadable. A visible text leaf of 4+ characters rendered
		// narrower than ~1.6 characters and taller than 3 lines is that.
		const leaves = new Set<Element>();
		for (const root of roots) {
			for (const el of root.querySelectorAll('*')) {
				if (el.children.length === 0 && (el.textContent ?? '').trim().length >= 4) leaves.add(el);
			}
		}
		let squeezed = 0;
		for (const el of leaves) {
			const r = el.getBoundingClientRect();
			if (r.width < 1 || r.height < 1) continue;
			const cs = getComputedStyle(el);
			if (cs.visibility === 'hidden' || cs.writingMode.startsWith('vertical')) continue;
			const fs = Number.parseFloat(cs.fontSize) || 16;
			// the CONTENT box: a padded cell hides a one-letter text column
			const contentWidth =
				r.width -
				(Number.parseFloat(cs.paddingLeft) || 0) -
				(Number.parseFloat(cs.paddingRight) || 0);
			if (contentWidth < fs * 1.6 && r.height > fs * 3) {
				if (squeezed++ < 5)
					out.push(`squeezed text ${Math.round(r.width)}×${Math.round(r.height)}: ${describe(el)}`);
			}
		}
		if (squeezed > 5) out.push(`… ${squeezed - 5} more squeezed text nodes`);
		return { problems: out, used: [...used] };
	}, options);
}
