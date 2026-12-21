import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import YAML from 'yaml';
import { AgentError, EXIT } from './errors.mjs';

const BUILTIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');

export function userTemplateDir(env = process.env) {
	const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
	return path.join(base, 'spacebot-recorder', 'templates');
}

/** @param {any} a @param {any} b */
function merge(a, b) {
	if (b == null) return a;
	if (typeof a !== 'object' || Array.isArray(a) || a === null) return b;
	if (typeof b !== 'object' || Array.isArray(b)) return b;
	const out = { ...a };
	for (const [k, v] of Object.entries(b)) out[k] = k in a ? merge(a[k], v) : v;
	return out;
}

/**
 * What `file` sets that differs from `base`. A template copied whole from default.yaml sets
 * every key, so a key only counts as the owner's explicit choice when its value is not the
 * built-in one.
 * @param {any} base @param {any} file
 * @returns {any}
 */
function differing(base, file) {
	if (typeof file !== 'object' || file === null || Array.isArray(file)) {
		return JSON.stringify(base) === JSON.stringify(file) ? undefined : file;
	}
	/** @type {Record<string, any>} */
	const out = {};
	for (const [k, v] of Object.entries(file)) {
		const d = differing(base?.[k], v);
		const empty =
			typeof d === 'object' && d !== null && !Array.isArray(d) && Object.keys(d).length === 0;
		if (d !== undefined && !empty) out[k] = d;
	}
	return out;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * Load a template: the user's directory first, then the built-in one, merged over `default`.
 * @param {string} [name]
 * @param {{ userDir?: string }} [opts]
 */
export function loadTemplate(name = 'default', opts = {}) {
	return loadTemplateInfo(name, opts).tpl;
}

/**
 * Like loadTemplate, but also returns `explicit`: what the owner's own file (or the chosen
 * built-in) set. A brand fills in everything the owner did not set explicitly.
 * @param {string} [name]
 * @param {{ userDir?: string }} [opts]
 * @returns {{ tpl: any, explicit: any }}
 */
export function loadTemplateInfo(name = 'default', opts = {}) {
	if (!/^[A-Za-z0-9_-]+$/.test(name)) {
		throw new AgentError(
			`"${name}" is not a valid template name (letters, digits, - and _ only).`,
			{
				code: EXIT.USAGE,
			}
		);
	}
	const read = (/** @type {string} */ dir) => {
		const file = path.join(dir, `${name}.yaml`);
		return fs.existsSync(file) ? YAML.parse(fs.readFileSync(file, 'utf8')) : undefined;
	};
	const base = YAML.parse(fs.readFileSync(path.join(BUILTIN_DIR, 'default.yaml'), 'utf8'));
	const found =
		read(opts.userDir ?? userTemplateDir()) ?? (name === 'default' ? {} : read(BUILTIN_DIR));
	if (found === undefined) {
		throw new AgentError(`Template "${name}" was not found.`, {
			code: EXIT.USAGE,
			hint: `Looked in ${opts.userDir ?? userTemplateDir()} and the built-in templates.`,
		});
	}
	const tpl = merge(base, found);
	for (const key of ['background', 'panel', 'panel_border', 'text', 'muted']) {
		if (!HEX.test(tpl[key])) {
			throw new AgentError(`Template "${name}": ${key} must be a colour like #RRGGBB.`, {
				code: EXIT.USAGE,
			});
		}
	}
	if (
		!Array.isArray(tpl.palette) ||
		tpl.palette.length === 0 ||
		!tpl.palette.every((/** @type {string} */ c) => HEX.test(c))
	) {
		throw new AgentError(`Template "${name}": palette must be a list of #RRGGBB colours.`, {
			code: EXIT.USAGE,
		});
	}
	if (!(tpl.fps >= 5 && tpl.fps <= 60)) {
		throw new AgentError(`Template "${name}": fps must be between 5 and 60.`, {
			code: EXIT.USAGE,
		});
	}
	return { tpl, explicit: differing(base, found ?? {}) };
}

/**
 * Colour per speaker, in manifest order, wrapping around the palette.
 * @param {Array<{ user_id: string }>} speakers
 * @param {string[]} palette
 */
export function speakerColors(speakers, palette) {
	/** @type {Record<string, string>} */
	const out = {};
	speakers.forEach((s, i) => (out[s.user_id] = palette[i % palette.length]));
	return out;
}

/** Find a usable font file for drawtext: template first, then fontconfig, then common paths. @param {any} tpl */
export function resolveFontFile(tpl) {
	if (tpl.font_file && fs.existsSync(tpl.font_file)) return String(tpl.font_file);
	const candidates = [
		'/usr/share/fonts/liberation/LiberationSans-Bold.ttf',
		'/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
		'/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
		'/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
		'/usr/share/fonts/noto/NotoSans-Bold.ttf',
		'/Library/Fonts/Arial Bold.ttf',
		'/System/Library/Fonts/Supplemental/Arial Bold.ttf',
		'C:/Windows/Fonts/arialbd.ttf',
	];
	return candidates.find((f) => fs.existsSync(f)) ?? null;
}
