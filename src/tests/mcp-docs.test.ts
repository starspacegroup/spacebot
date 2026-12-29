import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { API_KEY_SCOPES } from '$lib/db/api-keys';
import { getDoc } from '$lib/server/docs';
import { MCP_TOOLS } from '$lib/server/mcp-tools';

const endpoint = readFileSync('src/routes/api/v1/mcp/+server.ts', 'utf8');

describe('MCP developer docs', () => {
	const doc = getDoc('mcp');

	it('list every tool the server has, with its permission', () => {
		expect(MCP_TOOLS.length).toBeGreaterThan(0);
		for (const tool of MCP_TOOLS) {
			expect(doc?.html).toContain(`<code>${tool.name}</code>`);
			expect(doc?.html).toContain(`<code>${tool.requiredScope}</code>`);
		}
		expect(doc?.html).not.toContain('<!-- mcp-tools -->');
	});

	it('every listed tool runs, and needs a permission a key can have', () => {
		for (const tool of MCP_TOOLS) {
			expect(endpoint).toContain(`case '${tool.name}'`);
			expect(Object.keys(API_KEY_SCOPES)).toContain(tool.requiredScope);
		}
		const run = [
			...endpoint.slice(endpoint.indexOf('function executeTool')).matchAll(/case '(\w+)'/g),
		];
		expect(run.map((m) => m[1]).sort()).toEqual(MCP_TOOLS.map((t) => t.name).sort());
	});
});
