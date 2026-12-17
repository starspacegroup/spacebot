import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// A single on/off setting uses the shared Switch (src/lib/components/Switch.svelte).
// A bare checkbox stays only where the user picks items from a list, selects rows,
// or ticks a confirmation. The rule is in docs/admin-forms.md.
//
// This list is every file that may hold a bare `type="checkbox"`, with the number
// it holds and the reason. A new checkbox makes the test fail. Then decide:
// an on/off setting becomes a Switch; a list pick gets its count raised here.
const ALLOWED: Record<string, { count: number; why: string }> = {
	'src/lib/components/Switch.svelte': { count: 1, why: 'the Switch itself' },
	'src/lib/components/automations/AutomationEditor.svelte': {
		count: 1,
		why: 'pick trigger events from a list',
	},
	'src/lib/components/command-editor/CommandEditor.svelte': {
		count: 1,
		why: 'pick the option values a condition matches',
	},
	'src/routes/admin/[serverId]/api-keys/+page.svelte': {
		count: 1,
		why: 'pick scopes from a list',
	},
	'src/routes/admin/[serverId]/delete/+page.svelte': {
		count: 1,
		why: 'confirmation tick before a delete',
	},
	'src/routes/admin/[serverId]/import-export/+page.svelte': {
		count: 4,
		why: 'select rows to export, and select all',
	},
	'src/routes/admin/[serverId]/personality/+page.svelte': {
		count: 1,
		why: 'pick the personalities to show',
	},
	'src/lib/components/ui/Checkbox.svelte': {
		count: 1,
		why: 'the shared checkbox for list picks (roles, owner commands, permissions)',
	},
	'src/routes/admin/[serverId]/voice-chat/+page.svelte': {
		count: 1,
		why: 'pick voice channels from a list',
	},
	'src/routes/admin/superadmin/ai-models/+page.svelte': {
		count: 1,
		why: 'select models from the catalog',
	},
	'src/routes/admin/superadmin/connect/+page.svelte': {
		count: 2,
		why: 'pick scopes from a list',
	},
	'src/routes/admin/superadmin/status/+page.svelte': {
		count: 1,
		why: 'pick the components an incident affects',
	},
	'src/routes/connect/+page.svelte': { count: 1, why: 'pick scopes to approve' },
	'src/routes/admin/[serverId]/releases/+page.svelte': {
		count: 1,
		why: 'pick which events tell the hosts',
	},
	'src/routes/admin/[serverId]/releases/[releaseId]/+page.svelte': {
		count: 3,
		why: 'pick the questions, whether each is required, and the outputs',
	},
	'src/routes/contract/[token]/+page.svelte': {
		count: 2,
		why: 'tick a question the sender asked, and tick to agree to sign electronically',
	},
	'src/routes/sign/[guildId]/[releaseId]/+page.svelte': {
		count: 2,
		why: 'tick each clause to confirm it, and tick to agree to sign electronically',
	},
};

function svelteFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return svelteFiles(path);
		return entry.name.endsWith('.svelte') ? [path] : [];
	});
}

// The attribute in markup. A CSS selector such as `input[type='checkbox']` does not count.
const CHECKBOX = /(?<!\[)type=(["'])checkbox\1/g;

const found: Record<string, number> = {};
for (const file of svelteFiles('src')) {
	const count = readFileSync(file, 'utf8').match(CHECKBOX)?.length ?? 0;
	if (count > 0) found[file.split('\\').join('/')] = count;
}

describe('on/off settings use the shared Switch', () => {
	it('finds the Switch', () => {
		expect(found['src/lib/components/Switch.svelte']).toBe(1);
	});

	it('has no bare checkbox outside the allowed list picks', () => {
		const surprises = Object.entries(found)
			.filter(([file, count]) => count !== ALLOWED[file]?.count)
			.map(([file, count]) => `${file}: ${count} (allowed ${ALLOWED[file]?.count ?? 0})`);
		expect(
			surprises,
			'Use Switch for an on/off setting. For a list pick, update ALLOWED in this test.'
		).toEqual([]);
	});

	it('keeps the allowed list current', () => {
		const stale = Object.keys(ALLOWED).filter((file) => !found[file]);
		expect(stale, 'Remove these entries from ALLOWED.').toEqual([]);
	});

	it('puts the Rooms preset Enabled switch above the Name field', () => {
		const page = readFileSync('src/routes/admin/[serverId]/rooms/+page.svelte', 'utf8');
		const enabled = page.indexOf('name="enabled"');
		const name = page.indexOf('name="name"');
		expect(enabled).toBeGreaterThan(-1);
		expect(enabled).toBeLessThan(name);
	});
});
