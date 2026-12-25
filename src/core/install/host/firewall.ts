/**
 * IS THE WEB REACHABLE THROUGH THE HOST FIREWALL? (campaign 3 C3-6,
 * 2026-10-13) — the installer CHECKS and TELLS, it never changes the firewall
 * (owner). A production install on EL 10 completed while firewalld kept 80/443
 * closed: the last probe connects from the host itself (127.0.0.1), so only a
 * browser elsewhere found out. This module turns what the firewall reports into
 * a VERDICT for the ports the instance serves on:
 *
 *  - firewalld (active): the DEFAULT zone's services and ports — `http` covers
 *    80, `https` 443, `<p>/tcp` (or a `<a>-<b>/tcp` range) any port. An
 *    interface bound to another zone is not read: the line names the zone;
 *  - ufw: `ufw status` — inactive filters nothing; active: its INBOUND rules
 *    in order (ports, ranges, lists, and the web servers' application profiles):
 *    the first one that judges every IPv4 source on every interface decides
 *    (RDA-705, RDA-1583); an ALLOW for less than that is named, not counted;
 *  - neither: nothing was read (an nftables/iptables ruleset is not parsed).
 *
 * `closed` carries the exact command that opens the missing ports (shown on the
 * System check, the Review's to-do and the closing To-do — never run).
 *
 * PURE: parsers and the verdict; facts.ts gathers the outputs.
 */

import {
	isRegexWhitespace,
	trailingRunStart,
	trimEndRegexWhitespace,
} from '../../../config/linear_text.ts';

/** What the host firewall reported (facts.ts gathers it; read-only commands). */
export type FirewallFacts =
	| { tool: 'firewalld'; zone: string; services: string[]; ports: string[] }
	| { tool: 'ufw'; active: boolean; rules: UfwRule[] }
	| { tool: 'none' }
	/** A query that failed (`what` names it): no evidence either way. */
	| { tool: 'unknown'; what: string };

/** One inbound row of `ufw status`, in ufw's own order (the first match decides). */
export interface UfwRule {
	/** What it covers: ports, a profile, or `Anywhere` (every port). */
	target: string;
	/** ALLOW (a LIMIT refuses a browser's parallel connections: it opens nothing). */
	allows: boolean;
	/** Its From column (`Anywhere`: every source). */
	source: string;
	/** The one interface it is bound to (`80/tcp on eth0`), or null: all of them. */
	device: string | null;
	/** An IPv6 row (`80/tcp (v6)`): it judges no IPv4 browser. */
	v6: boolean;
}

export interface FirewallVerdict {
	state: 'open' | 'closed' | 'inactive' | 'none' | 'unknown';
	/** One sentence for the System check, the preflight and the Review. */
	line: string;
	/** The command that opens the missing ports (closed only). */
	command: string | null;
}

/** firewalld's services that name a web port. */
const FIREWALLD_SERVICES: Readonly<Record<string, string>> = Object.freeze({
	'80': 'http',
	'443': 'https',
});

/** ufw's application profiles of the web servers (`ufw app list`) and the ports each opens. */
const UFW_PROFILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
	'Nginx Full': ['80', '443'],
	'Nginx HTTP': ['80'],
	'Nginx HTTPS': ['443'],
	'Apache Full': ['80', '443'],
	Apache: ['80'],
	'Apache Secure': ['443'],
	'WWW Full': ['80', '443'],
	WWW: ['80'],
	'WWW Secure': ['443'],
});

/** Does a `<a>[-|:]<b>` range (or a single port) cover `port`? */
function covers(spec: string, port: string): boolean {
	const [low, high = low] = spec.split(/[-:]/);
	const value = Number(port);
	return Number(low) <= value && value <= Number(high);
}

/** Does a firewalld port entry (`8080/tcp`, `8000-8100/tcp`) open `port` over TCP? */
function firewalldPortOpens(entry: string, port: string): boolean {
	const [spec = '', protocol = ''] = entry.split('/');
	return protocol === 'tcp' && covers(spec, port);
}

/** Does a ufw rule target (`80/tcp`, `80,443/tcp`, `8000:8100/tcp`, `Nginx Full`) open `port`? */
function ufwTargetOpens(target: string, port: string): boolean {
	if (target === 'Anywhere') return true;
	const profile = UFW_PROFILES[target];
	if (profile !== undefined) return profile.includes(port);
	const match = /^([\d,:]+)(?:\/(tcp|udp))?$/.exec(target);
	if (match === null || match[2] === 'udp') return false;
	return (match[1] as string).split(',').some((spec) => covers(spec, port));
}

/** An INBOUND action (`ALLOW`, `ALLOW IN`, `DENY`…) — `OUT` and `FWD` rows judge other traffic. */
function ufwInbound(action = ''): boolean {
	const [verb = '', direction = ''] = action.split(' ');
	return /^(?:ALLOW|DENY|REJECT|LIMIT)$/.test(verb) && !/^(?:OUT|FWD)$/.test(direction);
}

/** One `ufw status` row's columns as a rule. */
function ufwRule([to = '', action = '', from = '']: string[]): UfwRule {
	// ufw prints the family before the interface: `Anywhere (v6) on lo`.
	const family = withoutInterfaceSuffix(to);
	const target = withoutV6Suffix(family);
	return {
		target,
		allows: action.startsWith('ALLOW'),
		source: withoutV6Suffix(from),
		device: family === to ? null : to.slice(trailingRunStart(to, isNotWhitespace)),
		v6: target !== family,
	};
}

/** `ufw status` → active, and its inbound rules in order. */
export function parseUfwStatus(output: string): { active: boolean; rules: UfwRule[] } {
	const active = /^Status:\s*active\b/m.test(output);
	const rules = output
		.split('\n')
		.map((line) => line.trim().split(/\s{2,}/))
		.filter((cols) => ufwInbound(cols[1]))
		.map(ufwRule);
	return { active, rules };
}

/** `rule` without a trailing `<ws>(v6)` — the retired `replace(/\s*\(v6\)$/, '')`, linear (W3 ReDoS lint). */
function withoutV6Suffix(rule: string): string {
	return rule.endsWith('(v6)') ? trimEndRegexWhitespace(rule.slice(0, -'(v6)'.length)) : rule;
}

/** Is `char` no `\s` character (a `\S`)? */
function isNotWhitespace(char: string): boolean {
	return !isRegexWhitespace(char);
}

/**
 * `rule` without a trailing `<ws>on<ws><word>` — the retired
 * `replace(/\s+on\s+\S+$/, '')` as edge runs read from the end once (W3 ReDoS
 * lint: the unanchored `\s+` start re-scanned every whitespace run). The word
 * is the whole trailing non-space run, and both whitespace runs are non-empty,
 * as the regex required.
 */
function withoutInterfaceSuffix(rule: string): string {
	const word = trailingRunStart(rule, isNotWhitespace);
	const beforeWord = rule.slice(0, Math.max(word, 0));
	const gap = trailingRunStart(beforeWord, isRegexWhitespace);
	if (word === -1 || gap === -1 || !beforeWord.slice(0, gap).endsWith('on')) return rule;
	const beforeOn = beforeWord.slice(0, gap - 'on'.length);
	const lead = trailingRunStart(beforeOn, isRegexWhitespace);
	return lead === -1 ? rule : beforeOn.slice(0, lead);
}

/** firewalld's `--list-services` / `--list-ports` output → its words. */
export function words(output: string): string[] {
	return output.trim().split(/\s+/).filter(Boolean);
}

/** The ports of `wanted` firewalld does not open, and the command that opens them. */
function firewalldGaps(
	facts: Extract<FirewallFacts, { tool: 'firewalld' }>,
	wanted: readonly string[],
): { missing: string[]; command: string } {
	const missing = wanted.filter(
		(port) =>
			!facts.services.includes(FIREWALLD_SERVICES[port] ?? '') &&
			!facts.ports.some((entry) => firewalldPortOpens(entry, port)),
	);
	const flags = missing.map((port) =>
		FIREWALLD_SERVICES[port] === undefined
			? `--add-port=${port}/tcp`
			: `--add-service=${FIREWALLD_SERVICES[port]}`,
	);
	return {
		missing,
		command: `firewall-cmd --permanent ${flags.join(' ')} && firewall-cmd --reload`,
	};
}

/** The verdict sentence of a closed firewall. */
function closedLine(what: string, missing: readonly string[], command: string): FirewallVerdict {
	return {
		state: 'closed',
		line: `${what} does not allow port ${missing.join(' and ')} — browsers elsewhere cannot reach the site; open it yourself (the installer never changes the firewall): ${command}`,
		command,
	};
}

/** firewalld's verdict. */
function firewalldVerdict(
	facts: Extract<FirewallFacts, { tool: 'firewalld' }>,
	wanted: readonly string[],
): FirewallVerdict {
	const what = `firewalld (default zone ${facts.zone})`;
	const { missing, command } = firewalldGaps(facts, wanted);
	if (missing.length > 0) return closedLine(what, missing, command);
	return { state: 'open', line: `${what} allows port ${wanted.join(' and ')}`, command: null };
}

/** What ufw answers for one port. */
interface UfwPort {
	port: string;
	open: boolean;
	/** The rule that refuses every source stands BEFORE any that allows it. */
	refused: boolean;
	/** Whom an ALLOW names (`from 10.0.0.0/8`, `on lo`, `over IPv6`), when no rule opens the port to all. */
	only: string[];
}

/** Whom a rule judges when that is less than every IPv4 browser; '' when it judges them all. */
function ufwReach(rule: UfwRule): string {
	const parts = [
		rule.source === 'Anywhere' ? '' : `from ${rule.source}`,
		rule.device === null ? '' : `on ${rule.device}`,
		rule.v6 ? 'over IPv6' : '',
	];
	return parts.filter(Boolean).join(' ');
}

/**
 * ufw reads its rules in order and the first match decides. Only a rule for EVERY source, on
 * every interface, over IPv4 answers for browsers elsewhere: the ALLOW of one source or one
 * interface (`ufw allow in on lo`, a VPN) opens the port to that one alone, its DENY leaves
 * the port to the later rules.
 */
function ufwPort(rules: readonly UfwRule[], port: string): UfwPort {
	const covering = rules.filter((rule) => ufwTargetOpens(rule.target, port));
	const decides = covering.find((rule) => ufwReach(rule) === '');
	const before = decides === undefined ? covering : covering.slice(0, covering.indexOf(decides));
	const named = before.filter((rule) => rule.allows).map(ufwReach);
	return {
		port,
		open: decides?.allows === true,
		refused: decides?.allows === false,
		only: [...new Set(named)],
	};
}

/** The verdict of the ports ufw does not open to everyone. */
function ufwClosed(closed: readonly UfwPort[]): FirewallVerdict {
	const ports = closed.map((item) => item.port);
	// `ufw allow` appends: behind a rule that refuses the port it would never be read.
	const verb = closed.some((item) => item.refused) ? 'prepend allow' : 'allow';
	const command = `ufw ${verb} ${ports.join(',')}/tcp`;
	if (closed.some((item) => item.only.length === 0)) {
		return closedLine('ufw (active)', ports, command);
	}
	const sources = [...new Set(closed.flatMap((item) => item.only))].join(', ');
	return {
		state: 'closed',
		line: `ufw (active) allows port ${ports.join(' and ')} only ${sources} — browsers anywhere else cannot reach the site; if they should, open it yourself (the installer never changes the firewall): ${command}`,
		command,
	};
}

/** ufw's verdict. */
function ufwVerdict(
	facts: Extract<FirewallFacts, { tool: 'ufw' }>,
	wanted: readonly string[],
): FirewallVerdict {
	if (!facts.active) {
		return {
			state: 'inactive',
			line: 'ufw is installed but inactive (nothing filtered)',
			command: null,
		};
	}
	const closed = wanted.map((port) => ufwPort(facts.rules, port)).filter((item) => !item.open);
	if (closed.length > 0) return ufwClosed(closed);
	return { state: 'open', line: `ufw (active) allows port ${wanted.join(' and ')}`, command: null };
}

/** THE verdict for the ports the instance serves on (`wanted`: http, https). */
export function firewallVerdict(facts: FirewallFacts, wanted: readonly string[]): FirewallVerdict {
	if (facts.tool === 'firewalld') return firewalldVerdict(facts, wanted);
	if (facts.tool === 'ufw') return ufwVerdict(facts, wanted);
	if (facts.tool === 'unknown') {
		return {
			state: 'unknown',
			line: `${facts.what} failed — whether port ${wanted.join(' and ')} is reachable from outside is not known; check the firewall yourself`,
			command: null,
		};
	}
	return {
		state: 'none',
		line: 'no firewalld or ufw found — if nftables/iptables rules exist, the installer did not read them',
		command: null,
	};
}
