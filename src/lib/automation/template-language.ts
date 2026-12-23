/**
 * The template language for automations: `{...}` in any text field that supports variables.
 *
 *   {user.name}                          a value (the original form, unchanged)
 *   {user.name | first | title}          filters, left to right
 *   {channel.members | join(", ")}       lists
 *   {channel.count > 3 ? "busy" : "chill"}   comparisons and if/else
 *   {(a + b) * 2}                        arithmetic
 *
 * Values are strings, numbers, booleans, lists (arrays), or nothing. A missing value is nothing,
 * and nothing prints as an empty string. Filters:
 *
 *   text    upper lower title trim first last word(n) before(s) after(s) initials slug
 *           truncate(n[, tail]) replace(from, to) prefix(s) suffix(s) default(x) length
 *   list    join(sep) count sort reverse unique take(n) skip(n) first last
 *   number  add(n) sub(n) mul(n) div(n) round abs min(n) max(n)
 *   test    contains(x) startswith(x) endswith(x) not
 *
 * Operators, loosest first: `? :`, `||`, `&&`, `== != < <= > >=`, `+ -`, `* /`, `!`, then `|`.
 *
 * It cannot loop, call anything outside this list or reach anything outside the context it is
 * given, and it is bounded: expression length, nesting depth, filter calls and output size all have
 * hard caps, so a template can never hang or flood a channel. A `{...}` that does not parse is left
 * as it was written, and the evaluator never throws.
 */

export const MAX_EXPRESSION = 500;
export const MAX_DEPTH = 20;
export const MAX_STEPS = 200;
export const MAX_VALUE = 2000;
export const MAX_OUTPUT = 4000;

type Value = string | number | boolean | Value[] | null | undefined;

class LangError extends Error {}

// ---- tokens ----------------------------------------------------------------------------------

type Tok =
	| { t: 'num'; v: number }
	| { t: 'str'; v: string }
	| { t: 'id'; v: string }
	| { t: 'op'; v: string };

const OPS = [
	'==',
	'!=',
	'<=',
	'>=',
	'&&',
	'||',
	'<',
	'>',
	'+',
	'-',
	'*',
	'/',
	'!',
	'?',
	':',
	'|',
	'(',
	')',
	',',
];

function tokenize(src: string): Tok[] {
	const out: Tok[] = [];
	let i = 0;
	while (i < src.length) {
		const c = src[i];
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (c === '"' || c === "'") {
			let j = i + 1;
			let s = '';
			while (j < src.length && src[j] !== c) {
				if (src[j] === '\\' && j + 1 < src.length) {
					const n = src[j + 1];
					s += n === 'n' ? '\n' : n;
					j += 2;
				} else s += src[j++];
			}
			if (j >= src.length) throw new LangError('unterminated string');
			out.push({ t: 'str', v: s.slice(0, MAX_VALUE) });
			i = j + 1;
			continue;
		}
		if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
			const m = /^[0-9]*\.?[0-9]+/.exec(src.slice(i))!;
			out.push({ t: 'num', v: Number(m[0]) });
			i += m[0].length;
			continue;
		}
		if (/[A-Za-z_]/.test(c)) {
			const m = /^[A-Za-z_][\w-]*(?:\.[\w-]+)*/.exec(src.slice(i))!;
			out.push({ t: 'id', v: m[0] });
			i += m[0].length;
			continue;
		}
		const op = OPS.find((o) => src.startsWith(o, i));
		if (!op) throw new LangError(`unexpected "${c}"`);
		out.push({ t: 'op', v: op });
		i += op.length;
	}
	return out;
}

// ---- values ----------------------------------------------------------------------------------

const isList = (v: Value): v is Value[] => Array.isArray(v);

export function show(v: Value): string {
	if (v === null || v === undefined) return '';
	if (isList(v)) return v.map(show).join(', ');
	return String(v);
}

const num = (v: Value): number => {
	if (typeof v === 'number') return v;
	if (typeof v === 'boolean') return v ? 1 : 0;
	if (isList(v)) return v.length;
	const n = Number(show(v).trim());
	return show(v).trim() === '' || Number.isNaN(n) ? 0 : n;
};

const truthy = (v: Value): boolean => {
	if (v === null || v === undefined || v === false || v === 0) return false;
	if (typeof v === 'string') return v !== '' && v.toLowerCase() !== 'false';
	if (isList(v)) return v.length > 0;
	return true;
};

const clip = (s: string) => (s.length > MAX_VALUE ? s.slice(0, MAX_VALUE) : s);
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const finite = (n: number) => (Number.isFinite(n) ? n : 0);

function equal(a: Value, b: Value): boolean {
	if (typeof a === 'number' || typeof b === 'number') {
		if (
			show(a).trim() !== '' &&
			show(b).trim() !== '' &&
			!Number.isNaN(Number(show(a))) &&
			!Number.isNaN(Number(show(b)))
		) {
			return num(a) === num(b);
		}
	}
	return show(a) === show(b);
}

// ---- filters ---------------------------------------------------------------------------------

type Filter = (v: Value, args: Value[]) => Value;

const FILTERS: Record<string, Filter> = {
	upper: (v) => show(v).toUpperCase(),
	lower: (v) => show(v).toLowerCase(),
	title: (v) => show(v).replace(/(^|[\s\-_'])(\p{L})/gu, (_, p, c) => p + c.toUpperCase()),
	trim: (v) => show(v).trim(),
	first: (v) => (isList(v) ? v[0] : (words(show(v))[0] ?? '')),
	last: (v) => (isList(v) ? v[v.length - 1] : (words(show(v)).at(-1) ?? '')),
	word: (v, [n]) => words(show(v))[Math.max(1, Math.floor(num(n))) - 1] ?? '',
	before: (v, [s]) => {
		const t = show(v);
		const k = show(s);
		const i = k ? t.indexOf(k) : -1;
		return i < 0 ? t : t.slice(0, i);
	},
	after: (v, [s]) => {
		const t = show(v);
		const k = show(s);
		const i = k ? t.indexOf(k) : -1;
		return i < 0 ? t : t.slice(i + k.length);
	},
	initials: (v) =>
		words(show(v))
			.map((w) => [...w][0] ?? '')
			.join('')
			.toUpperCase(),
	slug: (v) =>
		show(v)
			.normalize('NFKD')
			.replace(/[̀-ͯ]/g, '')
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, ''),
	truncate: (v, [n, tail]) => {
		const t = [...show(v)];
		const max = Math.max(0, Math.floor(num(n)));
		if (t.length <= max) return t.join('');
		const end = [...(tail === undefined ? '…' : show(tail))];
		// Never longer than asked: when there is no room for the tail, it is dropped.
		if (max <= end.length) return t.slice(0, max).join('');
		return t.slice(0, max - end.length).join('') + end.join('');
	},
	replace: (v, [from, to]) => (show(from) ? show(v).split(show(from)).join(show(to)) : show(v)),
	prefix: (v, [s]) => (show(v) ? show(s) + show(v) : ''),
	suffix: (v, [s]) => (show(v) ? show(v) + show(s) : ''),
	default: (v, [d]) => (truthy(v) || v === 0 ? v : d),
	length: (v) => (isList(v) ? v.length : [...show(v)].length),
	count: (v) => (isList(v) ? v.length : show(v) === '' ? 0 : 1),
	join: (v, [sep]) =>
		isList(v) ? v.map(show).join(sep === undefined ? ', ' : show(sep)) : show(v),
	sort: (v) => (isList(v) ? [...v].sort((a, b) => show(a).localeCompare(show(b))) : v),
	reverse: (v) => (isList(v) ? [...v].reverse() : [...show(v)].reverse().join('')),
	unique: (v) => (isList(v) ? [...new Set(v.map(show))] : v),
	take: (v, [n]) =>
		isList(v)
			? v.slice(0, Math.max(0, Math.floor(num(n))))
			: show(v).slice(0, Math.max(0, Math.floor(num(n)))),
	skip: (v, [n]) =>
		isList(v)
			? v.slice(Math.max(0, Math.floor(num(n))))
			: show(v).slice(Math.max(0, Math.floor(num(n)))),
	add: (v, [n]) => finite(num(v) + num(n)),
	sub: (v, [n]) => finite(num(v) - num(n)),
	mul: (v, [n]) => finite(num(v) * num(n)),
	div: (v, [n]) => (num(n) === 0 ? 0 : finite(num(v) / num(n))),
	round: (v) => Math.round(num(v)),
	abs: (v) => Math.abs(num(v)),
	min: (v, [n]) => Math.min(num(v), num(n)),
	max: (v, [n]) => Math.max(num(v), num(n)),
	contains: (v, [x]) => (isList(v) ? v.some((e) => equal(e, x)) : show(v).includes(show(x))),
	startswith: (v, [x]) => show(v).startsWith(show(x)),
	endswith: (v, [x]) => show(v).endsWith(show(x)),
	not: (v) => !truthy(v),
};

export const FILTER_NAMES = Object.keys(FILTERS);

// ---- parser and evaluator --------------------------------------------------------------------

class Parser {
	private i = 0;
	private steps = 0;
	constructor(
		private toks: Tok[],
		private ctx: unknown
	) {}

	run(): Value {
		if (!this.toks.length) throw new LangError('empty');
		const v = this.ternary(0);
		if (this.i < this.toks.length) throw new LangError('unexpected input');
		return v;
	}

	private peek = () => this.toks[this.i];
	private isOp = (v: string) => {
		const t = this.toks[this.i];
		return t?.t === 'op' && t.v === v;
	};
	private eat(v: string) {
		if (!this.isOp(v)) throw new LangError(`expected ${v}`);
		this.i++;
	}
	private deep(d: number) {
		if (d > MAX_DEPTH) throw new LangError('too deep');
	}

	private ternary(d: number): Value {
		this.deep(d);
		const cond = this.or(d + 1);
		if (!this.isOp('?')) return cond;
		this.i++;
		const a = this.ternary(d + 1);
		this.eat(':');
		const b = this.ternary(d + 1);
		return truthy(cond) ? a : b;
	}
	private or(d: number): Value {
		let l = this.and(d + 1);
		while (this.isOp('||')) {
			this.i++;
			const r = this.and(d + 1);
			l = truthy(l) ? l : r;
		}
		return l;
	}
	private and(d: number): Value {
		let l = this.cmp(d + 1);
		while (this.isOp('&&')) {
			this.i++;
			const r = this.cmp(d + 1);
			l = truthy(l) ? r : l;
		}
		return l;
	}
	private cmp(d: number): Value {
		const l = this.sum(d + 1);
		for (const op of ['==', '!=', '<=', '>=', '<', '>']) {
			if (!this.isOp(op)) continue;
			this.i++;
			const r = this.sum(d + 1);
			if (op === '==') return equal(l, r);
			if (op === '!=') return !equal(l, r);
			const bothNum = !Number.isNaN(Number(show(l))) && !Number.isNaN(Number(show(r)));
			const [x, y] = bothNum ? [num(l), num(r)] : [show(l), show(r)];
			return op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : x >= y;
		}
		return l;
	}
	private sum(d: number): Value {
		let l = this.prod(d + 1);
		while (this.isOp('+') || this.isOp('-')) {
			const op = (this.toks[this.i++] as { v: string }).v;
			const r = this.prod(d + 1);
			if (op === '-') l = finite(num(l) - num(r));
			// "+" adds numbers, and joins anything else as text.
			else if (typeof l === 'number' && typeof r === 'number') l = finite(l + r);
			else l = clip(show(l) + show(r));
		}
		return l;
	}
	private prod(d: number): Value {
		let l = this.unary(d + 1);
		while (this.isOp('*') || this.isOp('/')) {
			const op = (this.toks[this.i++] as { v: string }).v;
			const r = this.unary(d + 1);
			l = op === '*' ? finite(num(l) * num(r)) : num(r) === 0 ? 0 : finite(num(l) / num(r));
		}
		return l;
	}
	private unary(d: number): Value {
		this.deep(d);
		if (this.isOp('!')) {
			this.i++;
			return !truthy(this.unary(d + 1));
		}
		if (this.isOp('-')) {
			this.i++;
			return -num(this.unary(d + 1));
		}
		return this.pipe(d + 1);
	}
	private pipe(d: number): Value {
		let v = this.atom(d + 1);
		while (this.isOp('|')) {
			this.i++;
			const t = this.peek();
			if (t?.t !== 'id' || t.v.includes('.')) throw new LangError('filter name expected');
			this.i++;
			const fn = Object.hasOwn(FILTERS, t.v) ? FILTERS[t.v] : undefined;
			if (!fn) throw new LangError(`unknown filter ${t.v}`);
			const args: Value[] = [];
			if (this.isOp('(')) {
				this.i++;
				if (!this.isOp(')')) {
					args.push(this.ternary(d + 1));
					while (this.isOp(',')) {
						this.i++;
						args.push(this.ternary(d + 1));
					}
				}
				this.eat(')');
			}
			if (++this.steps > MAX_STEPS) throw new LangError('too many steps');
			v = fn(v, args);
			if (typeof v === 'string') v = clip(v);
		}
		return v;
	}
	private atom(d: number): Value {
		this.deep(d);
		const t = this.toks[this.i++];
		if (!t) throw new LangError('unexpected end');
		if (t.t === 'num' || t.t === 'str') return t.v;
		if (t.t === 'id') {
			if (t.v === 'true') return true;
			if (t.v === 'false') return false;
			if (t.v === 'null') return null;
			return lookup(this.ctx, t.v);
		}
		if (t.v === '(') {
			const v = this.ternary(d + 1);
			this.eat(')');
			return v;
		}
		throw new LangError(`unexpected ${t.v}`);
	}
}

/** A dotted path in the context; own properties only, so nothing leaks from the prototype chain. */
export function lookup(ctx: unknown, path: string): Value {
	let v: any = ctx;
	for (const part of path.split('.')) {
		if (v === null || v === undefined || typeof v !== 'object') return undefined;
		if (!Object.hasOwn(v, part)) return undefined;
		v = v[part];
	}
	return normalize(v);
}

function normalize(v: unknown): Value {
	if (v === null || v === undefined) return v as null | undefined;
	if (typeof v === 'string') return clip(v);
	if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
	if (typeof v === 'boolean') return v;
	if (typeof v === 'bigint') return clip(String(v));
	if (Array.isArray(v)) return v.slice(0, 200).map(normalize);
	if (v instanceof Set) return [...v].slice(0, 200).map(normalize);
	return undefined; // objects do not print
}

/** Evaluate one expression (the text between the braces). Throws LangError on bad input. */
export function evaluate(expression: string, ctx: unknown): Value {
	if (expression.length > MAX_EXPRESSION) throw new LangError('too long');
	return new Parser(tokenize(expression), ctx).run();
}

/** Whether the expression is a plain value path (`user.name`), which keeps its original behaviour. */
export const isPlainPath = (s: string) => /^[\w-]+(?:\.[\w-]+)*$/.test(s);

/** A quote starts a string only where a value can start, so the ' in "don't" is just a letter. */
function opensString(text: string, at: number): boolean {
	let k = at - 1;
	while (k >= 0 && /\s/.test(text[k])) k--;
	return k < 0 || !/[\w.]/.test(text[k]);
}

/**
 * Split a template into text and `{...}` pieces. A `}` inside a quoted string does not end the
 * expression. A `{` that never closes is plain text.
 */
export function splitTemplate(template: string): Array<{ text: string; expr?: string }> {
	const out: Array<{ text: string; expr?: string }> = [];
	let text = '';
	let i = 0;
	while (i < template.length) {
		if (template[i] !== '{') {
			text += template[i++];
			continue;
		}
		let j = i + 1;
		let quote = '';
		while (j < template.length) {
			const c = template[j];
			if (quote) {
				if (c === '\\') j++;
				else if (c === quote) quote = '';
			} else if ((c === '"' || c === "'") && opensString(template, j)) quote = c;
			else if (c === '}') break;
			j++;
		}
		if (j >= template.length) {
			text += template[i++];
			continue;
		}
		if (text) out.push({ text });
		text = '';
		out.push({ text: template.slice(i, j + 1), expr: template.slice(i + 1, j) });
		i = j + 1;
	}
	if (text) out.push({ text });
	return out;
}

/**
 * Render a template. `plain` handles a bare value path exactly as before (kept as written when the
 * path is missing); everything else goes through the language, and stays as written if it does not
 * parse. The result is capped at MAX_OUTPUT.
 */
export function renderTemplate(
	template: string,
	ctx: unknown,
	plain: (expr: string, original: string) => string
): string {
	let out = '';
	for (const piece of splitTemplate(template)) {
		if (piece.expr === undefined) {
			out += piece.text;
		} else if (
			isPlainPath(piece.expr.trim()) &&
			!/^(true|false|null)$/.test(piece.expr.trim())
		) {
			out += plain(piece.expr.trim(), piece.text);
		} else {
			try {
				out += show(evaluate(piece.expr, ctx));
			} catch {
				out += piece.text;
			}
		}
		if (out.length > MAX_OUTPUT) return out.slice(0, MAX_OUTPUT);
	}
	return out;
}
