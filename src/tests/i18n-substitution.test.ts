import { describe, expect, it } from 'vitest';
import { t } from '../lib/i18n.js';

describe('placeholder values are plain text', () => {
	it('keeps $& and $1 in a value as written', () => {
		expect(t('en', 'adash.tiles.commandsSplit', { custom: '$&', builtIn: '$1' })).toBe(
			'$& custom, $1 built-in'
		);
	});
});
