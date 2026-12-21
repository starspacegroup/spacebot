/**
 * A superadmin's edit to a built-in changes one server, not all of them: the built-in is
 * copied into that server and switched off there. Run against the real schema.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { createSqliteD1 } from './helpers/sqlite-d1';
import {
	deleteCommand,
	forkBuiltInCommand,
	getCommandByName,
	getBuiltInCommandForGuild,
	getForkOfBuiltIn,
	setBuiltInCommandOverride,
	updateCommand,
} from '../lib/db/commands.js';

function realDb() {
	const db = createSqliteD1('');
	for (const f of readdirSync('migrations')
		.filter((n) => n.endsWith('.sql'))
		.sort()) {
		try {
			db.exec(readFileSync(`migrations/${f}`, 'utf8'));
		} catch {
			// a few old migrations alter tables the test does not need
		}
	}
	return db;
}

const A = '111111111111111111';
const B = '222222222222222222';

async function builtIn(db: any, name: string) {
	return (
		await db
			.prepare("SELECT id FROM commands WHERE guild_id = '__built_in__' AND name = ?")
			.bind(name)
			.first()
	).id as number;
}

describe('editing a built-in for one server', () => {
	it('copies it into that server and switches the original off there', async () => {
		const db = realDb();
		const id = await builtIn(db, 'room');

		const result = await forkBuiltInCommand(db, A, id, 'u1');
		expect(result.success).toBe(true);

		const copy = await getForkOfBuiltIn(db, A, id);
		expect(copy?.name).toBe('room');
		expect(copy?.forked_from).toBe(id);
		expect(copy?.options?.length).toBeGreaterThan(0);

		// In server A the copy answers; the built-in is off, so Discord lists one /room.
		expect((await getCommandByName(db, 'room', A))?.id).toBe(copy?.id);
		const off = await db
			.prepare(
				'SELECT enabled FROM built_in_command_overrides WHERE guild_id = ? AND command_id = ?'
			)
			.bind(A, id)
			.first();
		expect(off.enabled).toBe(0);
	});

	it('does not touch the built-in or any other server', async () => {
		const db = realDb();
		const id = await builtIn(db, 'room');
		const before = await db.prepare('SELECT * FROM commands WHERE id = ?').bind(id).first();

		const forked = await forkBuiltInCommand(db, A, id);
		await updateCommand(db, (forked as any).id, { description: 'Only for A' }, A);

		const after = await db.prepare('SELECT * FROM commands WHERE id = ?').bind(id).first();
		expect(after).toEqual(before);
		expect(await getForkOfBuiltIn(db, B, id)).toBeNull();
		const other = await db
			.prepare('SELECT 1 AS x FROM built_in_command_overrides WHERE guild_id = ?')
			.bind(B)
			.first();
		expect(other).toBeNull();
	});

	it('keeps the name when the copy is edited and saved', async () => {
		const db = realDb();
		const id = await builtIn(db, 'room');
		const forked: any = await forkBuiltInCommand(db, A, id);

		// The editor always sends the name back; it must not collide with the built-in.
		const saved = await updateCommand(db, forked.id, { name: 'room', description: 'x' }, A);
		expect(saved.success).toBe(true);
	});

	it('reuses the copy instead of making a second', async () => {
		const db = realDb();
		const id = await builtIn(db, 'room');
		const first: any = await forkBuiltInCommand(db, A, id);
		const second: any = await forkBuiltInCommand(db, A, id);
		expect(second.id).toBe(first.id);
		expect(second.existed).toBe(true);
	});

	it('brings the built-in back when the copy is deleted', async () => {
		const db = realDb();
		const id = await builtIn(db, 'room');
		const forked: any = await forkBuiltInCommand(db, A, id);

		const removed = await deleteCommand(db, forked.id, A);
		expect(removed.success).toBe(true);
		expect(await getForkOfBuiltIn(db, A, id)).toBeNull();
		const override = await db
			.prepare(
				'SELECT enabled FROM built_in_command_overrides WHERE guild_id = ? AND command_id = ?'
			)
			.bind(A, id)
			.first();
		expect(override?.enabled ?? null).toBeNull();
	});

	it('/help is on by default, and a server can turn it off', async () => {
		const db = realDb();
		for (const name of ['help']) {
			const id = await builtIn(db, name);
			expect(((await getBuiltInCommandForGuild(db, A, id)) as any).enabled).toBeTruthy();
			const set: any = await setBuiltInCommandOverride(db, A, id, { enabled: false });
			expect(set.success).toBe(true);
			expect(((await getBuiltInCommandForGuild(db, A, id)) as any).enabled).toBe(false);
			// another server is unaffected
			expect(((await getBuiltInCommandForGuild(db, B, id)) as any).enabled).toBeTruthy();
		}
	});

	it('can copy /help for one server like any other built-in', async () => {
		const db = realDb();
		const result: any = await forkBuiltInCommand(db, A, await builtIn(db, 'help'));
		expect(result.success).toBe(true);
	});

	it('still refuses a custom command named like a built-in', async () => {
		const db = realDb();
		const forked: any = await forkBuiltInCommand(db, A, await builtIn(db, 'room'));
		expect(forked.success).toBe(true);
		const other = await db
			.prepare(
				"INSERT INTO commands (guild_id,name,description,enabled,action_type,action_config) VALUES (?, 'mine','d',1,'RESPOND','{}')"
			)
			.bind(A)
			.run();
		const clash = await updateCommand(db, other.meta.last_row_id, { name: 'room' }, A);
		expect(clash.success).toBe(false);
	});
});
