import { createRedactor } from './redact.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * A logger that redacts every line. No code path writes to the console around it.
 * @param {{ redact?: ReturnType<typeof createRedactor>, level?: keyof typeof LEVELS, write?: (line: string) => void }} [options]
 */
export function createLogger(options = {}) {
	const redact = options.redact ?? createRedactor();
	const min = LEVELS[options.level ?? 'info'];
	const write = options.write ?? ((line) => process.stderr.write(`${line}\n`));
	/** @param {keyof typeof LEVELS} level */
	const emit =
		(level) =>
		(/** @type {unknown[]} */ ...args) => {
			if (LEVELS[level] < min) return;
			const message = args.map((a) => (typeof a === 'string' ? a : redact(a))).join(' ');
			write(
				`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${redact(message)}`
			);
		};
	return {
		redact,
		debug: emit('debug'),
		info: emit('info'),
		warn: emit('warn'),
		error: emit('error'),
	};
}

/** @typedef {ReturnType<typeof createLogger>} Logger */

/** A logger that drops everything (tests). */
export function silentLogger() {
	return createLogger({ write: () => {} });
}
