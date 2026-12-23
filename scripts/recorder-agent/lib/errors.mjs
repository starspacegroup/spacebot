/** Exit codes the CLI uses. Each one maps to a different fix, so scripts can tell them apart. */
export const EXIT = Object.freeze({
	OK: 0,
	FAILURE: 1,
	USAGE: 2,
	MISSING_DEPENDENCY: 3,
	SERVER: 4,
	DISCORD: 5,
});

/** An error with an exit code and a hint that tells the owner what to do. */
export class AgentError extends Error {
	/**
	 * @param {string} message
	 * @param {{ code?: number, hint?: string, cause?: unknown }} [options]
	 */
	constructor(message, options = {}) {
		super(message, options.cause ? { cause: options.cause } : undefined);
		this.name = 'AgentError';
		this.exitCode = options.code ?? EXIT.FAILURE;
		this.hint = options.hint;
	}
}
