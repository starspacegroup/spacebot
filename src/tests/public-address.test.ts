import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const files = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
		e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]
	);

describe('public address', () => {
	// The API Keys page once told every server owner to connect to the dev host.
	// An address shown to people comes from the site they have open.
	it('no page or component shows the dev host', () => {
		const bad = [...files('src/routes'), ...files('src/lib')]
			.filter((f) => !f.includes('.test.'))
			.filter((f) => readFileSync(f, 'utf8').includes('spacebot-dev.starspace.group'));
		expect(bad).toEqual([]);
	});
});
