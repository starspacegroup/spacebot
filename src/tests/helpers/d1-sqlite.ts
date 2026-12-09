/**
 * A D1-shaped wrapper over node:sqlite, so a test can run the real migration SQL and the real
 * queries instead of a hand-written fake. Only what the code under test uses: prepare/bind
 * (positional and ?N), first, all, run, batch.
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function d1(sqlFiles: string[] = [], cut?: Record<string, string>) {
	const raw = new DatabaseSync(':memory:');
	for (const file of sqlFiles) {
		let sql = readFileSync(file, 'utf8');
		const marker = cut?.[file];
		if (marker && sql.includes(marker)) sql = sql.slice(0, sql.indexOf(marker));
		raw.exec(sql);
	}
	const make = (sql: string, args: unknown[] = []) => ({
		bind: (...a: unknown[]) => make(sql, a),
		first: async () => (raw.prepare(sql).get(...(args as any)) as any) ?? null,
		all: async () => ({ results: raw.prepare(sql).all(...(args as any)) as any[] }),
		run: async () => {
			const r = raw.prepare(sql).run(...(args as any));
			return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
		},
		__sql: sql,
		__args: args,
	});
	return {
		raw,
		prepare: (sql: string) => make(sql),
		batch: async (stmts: any[]) => {
			raw.exec('BEGIN');
			try {
				for (const s of stmts) await s.run();
				raw.exec('COMMIT');
			} catch (e) {
				raw.exec('ROLLBACK');
				throw e;
			}
			return [];
		},
	};
}
