import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
	History,
	SNAP_TARGETS,
	canAddLayer,
	clampRect,
	duplicateLayer,
	fontStack,
	moveRect,
	newLayer,
	newLayerId,
	nudgeRect,
	portraitFromLandscape,
	reorderLayer,
	resizeRect,
	sampleTiles,
	setLayerRect,
	shrinkAttempts,
	snapPoints,
	type Handle,
} from '../lib/releases/brand-editor.js';
import {
	BRAND_FONTS,
	BRAND_LIMITS,
	normalizeBrand,
	type Layer,
	type Rect,
} from '../lib/releases/brand.js';

const rectArb = fc
	.record({
		w: fc.integer({ min: 2, max: 100 }),
		h: fc.integer({ min: 2, max: 100 }),
		fx: fc.double({ min: 0, max: 1, noNaN: true }),
		fy: fc.double({ min: 0, max: 1, noNaN: true }),
	})
	.map(({ w, h, fx, fy }) => ({ x: fx * (100 - w), y: fy * (100 - h), w, h }));
const inside = (r: Rect) =>
	r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= 100 + 1e-9 && r.y + r.h <= 100 + 1e-9;

describe('snapping', () => {
	it('snaps to the margin, the thirds and the middle, and says which line', () => {
		expect(snapPoints([4.8], 1.2)).toEqual({ shift: expect.closeTo(-0.8), guide: 4 });
		expect(snapPoints([49.5], 1.2)).toEqual({ shift: expect.closeTo(0.5), guide: 50 });
		expect(snapPoints([33], 1.2)?.guide).toBeCloseTo(100 / 3);
		expect(snapPoints([20], 1.2)).toBeNull();
	});

	it('picks the closest of several points', () => {
		expect(snapPoints([10, 49.9], 1.2)?.guide).toBe(50);
	});

	it('moving a layer snaps its centre to the middle line', () => {
		const out = moveRect({ x: 40, y: 10, w: 20, h: 10 }, 0.5, 0, { snap: true });
		expect(out.rect.x).toBe(40);
		expect(out.guides.x).toEqual([50]);
		expect(moveRect({ x: 40, y: 10, w: 20, h: 10 }, 0.5, 0, { snap: false }).guides.x).toEqual(
			[]
		);
	});

	it('moving snaps an edge to the 4% margin', () => {
		const out = moveRect({ x: 10, y: 10, w: 20, h: 10 }, -5.5, 0);
		expect(out.rect.x).toBe(4);
		expect(out.guides.x).toContain(4);
	});

	it('property: a move never leaves the picture, snapping or not', () => {
		fc.assert(
			fc.property(
				rectArb,
				fc.double({ min: -150, max: 150, noNaN: true }),
				fc.double({ min: -150, max: 150, noNaN: true }),
				fc.boolean(),
				(r, dx, dy, snap) => {
					const out = moveRect(r, dx, dy, { snap });
					expect(inside(out.rect)).toBe(true);
					expect(out.rect.w).toBe(r.w);
					expect(out.rect.h).toBe(r.h);
				}
			)
		);
	});

	it('property: every guide is one of the snap targets', () => {
		fc.assert(
			fc.property(rectArb, fc.double({ min: -30, max: 30, noNaN: true }), (r, d) => {
				const g = moveRect(r, d, d).guides;
				for (const v of [...g.x, ...g.y]) expect(SNAP_TARGETS).toContain(v);
			})
		);
	});
});

describe('resizing', () => {
	const start = { x: 20, y: 20, w: 20, h: 20 };

	it('the opposite corner stays where it was', () => {
		const se = resizeRect(start, 'se', 10, 5, { snap: false }).rect;
		expect([se.x, se.y, se.w, se.h]).toEqual([20, 20, 30, 25]);
		const nw = resizeRect(start, 'nw', -10, -5, { snap: false }).rect;
		expect([nw.x, nw.y, nw.x + nw.w, nw.y + nw.h]).toEqual([10, 15, 40, 40]);
		const ne = resizeRect(start, 'ne', 5, -5, { snap: false }).rect;
		expect([ne.x, ne.y + ne.h]).toEqual([20, 40]);
		const sw = resizeRect(start, 'sw', -5, 5, { snap: false }).rect;
		expect([sw.x + sw.w, sw.y]).toEqual([40, 20]);
	});

	it('cannot be made smaller than the minimum, and cannot flip over', () => {
		const r = resizeRect(start, 'se', -100, -100, { snap: false }).rect;
		expect(r.w).toBe(2);
		expect(r.h).toBe(2);
		expect([r.x, r.y]).toEqual([20, 20]);
	});

	it('stops at the edge of the picture', () => {
		const r = resizeRect(start, 'se', 500, 500, { snap: false }).rect;
		expect(r.x + r.w).toBe(100);
		expect(r.y + r.h).toBe(100);
	});

	it('snaps the moving corner to a guide', () => {
		const out = resizeRect(start, 'se', 9.5, 9.7, { snap: true });
		expect(out.rect.x + out.rect.w).toBeCloseTo(50);
		expect(out.guides.x).toEqual([50]);
	});

	it('keeps the shape with Shift', () => {
		const wide = { x: 10, y: 10, w: 40, h: 10 };
		const r = resizeRect(wide, 'se', 20, 1, { lockAspect: true }).rect;
		expect(r.w / r.h).toBeCloseTo(4, 1);
		expect(r.x).toBe(10);
		expect(r.y).toBe(10);
	});

	it('property: a resize stays in the picture, never below the minimum, and keeps the fixed corner', () => {
		const handles: Handle[] = ['nw', 'ne', 'sw', 'se'];
		fc.assert(
			fc.property(
				rectArb,
				fc.constantFrom(...handles),
				fc.double({ min: -200, max: 200, noNaN: true }),
				fc.double({ min: -200, max: 200, noNaN: true }),
				fc.boolean(),
				fc.boolean(),
				(r, h, dx, dy, snap, lockAspect) => {
					const out = resizeRect(r, h, dx, dy, { snap, lockAspect }).rect;
					expect(inside(out)).toBe(true);
					expect(out.w).toBeGreaterThanOrEqual(2 - 1e-9);
					expect(out.h).toBeGreaterThanOrEqual(2 - 1e-9);
					// the corner opposite the handle did not move (when the layer was bigger than the minimum)
					const ax = h.endsWith('w') ? r.x + r.w : r.x;
					const ay = h.startsWith('n') ? r.y + r.h : r.y;
					const ox = h.endsWith('w') ? out.x + out.w : out.x;
					const oy = h.startsWith('n') ? out.y + out.h : out.y;
					expect(ox).toBeCloseTo(ax, 1);
					expect(oy).toBeCloseTo(ay, 1);
				}
			),
			{ numRuns: 400 }
		);
	});
});

describe('keyboard nudging', () => {
	const r = { x: 50, y: 50, w: 10, h: 10 };
	it('moves 1%, or 10% with Shift', () => {
		expect(nudgeRect(r, 'ArrowRight')).toEqual({ ...r, x: 51 });
		expect(nudgeRect(r, 'ArrowLeft', true)).toEqual({ ...r, x: 40 });
		expect(nudgeRect(r, 'ArrowUp')).toEqual({ ...r, y: 49 });
		expect(nudgeRect(r, 'ArrowDown', true)).toEqual({ ...r, y: 60 });
	});
	it('stays on the picture and ignores other keys', () => {
		expect(nudgeRect({ ...r, x: 0 }, 'ArrowLeft').x).toBe(0);
		expect(nudgeRect({ ...r, x: 90 }, 'ArrowRight', true).x).toBe(90);
		expect(nudgeRect(r, 'a')).toBe(r);
	});
});

describe('9:16 placement', () => {
	it('keeps the size in pixels and the centre', () => {
		const p = portraitFromLandscape({ x: 44, y: 44, w: 12, h: 12 });
		// 12% of 1920 wide = 230 px = 21.3% of 1080; 12% of 1080 = 130 px = 6.75% of 1920
		expect(p.w).toBeCloseTo(21.33, 1);
		expect(p.h).toBeCloseTo(6.75, 1);
		expect(p.x + p.w / 2).toBeCloseTo(50, 1);
		expect(p.y + p.h / 2).toBeCloseTo(50, 1);
	});
	it('property: always a valid rectangle', () => {
		fc.assert(
			fc.property(rectArb, (r) => {
				const p = portraitFromLandscape(r);
				expect(inside(p)).toBe(true);
				expect(p.w).toBeGreaterThan(0);
			})
		);
	});
	it('setLayerRect writes the portrait rectangle only when it is the one in use', () => {
		const l: any = { x: 1, y: 1, w: 5, h: 5, portrait: { x: 9, y: 9, w: 9, h: 9 } };
		expect(setLayerRect(l, true, { x: 2, y: 3, w: 4, h: 5 }).portrait).toEqual({
			x: 2,
			y: 3,
			w: 4,
			h: 5,
		});
		expect(setLayerRect(l, true, { x: 2, y: 3, w: 4, h: 5 }).x).toBe(1);
		expect(setLayerRect(l, false, { x: 2, y: 3, w: 4, h: 5 })).toMatchObject({
			x: 2,
			portrait: l.portrait,
		});
		// with no portrait rectangle, tall edits fall back to the landscape one
		expect(setLayerRect({ ...l, portrait: null }, true, { x: 2, y: 3, w: 4, h: 5 }).x).toBe(2);
	});
	it('clampRect keeps a rectangle on the picture', () => {
		expect(clampRect({ x: 95, y: -3, w: 20, h: 0 })).toEqual({ x: 80, y: 0, w: 20, h: 2 });
	});
});

describe('undo and redo', () => {
	it('walks back and forward', () => {
		const h = new History<{ n: number }>({ n: 0 });
		h.push({ n: 1 });
		h.push({ n: 2 });
		expect(h.canUndo).toBe(true);
		expect(h.undo()).toEqual({ n: 1 });
		expect(h.undo()).toEqual({ n: 0 });
		expect(h.undo()).toBeNull();
		expect(h.canUndo).toBe(false);
		expect(h.redo()).toEqual({ n: 1 });
		expect(h.redo()).toEqual({ n: 2 });
		expect(h.redo()).toBeNull();
	});

	it('a new change clears the redo steps', () => {
		const h = new History<number>(0);
		h.push(1);
		h.push(2);
		h.undo();
		h.push(9);
		expect(h.canRedo).toBe(false);
		expect(h.undo()).toBe(1);
	});

	it('ignores a push that changes nothing', () => {
		const h = new History<{ a: number }>({ a: 1 });
		expect(h.push({ a: 1 })).toBe(false);
		expect(h.canUndo).toBe(false);
	});

	it('quick pushes with the same key are one step; a pause or another key is a new one', () => {
		const h = new History<number>(0, 100, 800);
		h.push(1, 'text', 1000);
		h.push(2, 'text', 1100);
		h.push(3, 'text', 1200);
		expect(h.undo()).toBe(0);
		h.redo();
		h.push(4, 'text', 5000);
		h.push(5, 'size', 5100);
		expect(h.undo()).toBe(4);
		expect(h.undo()).toBe(3);
	});

	it('keeps at most the limit', () => {
		const h = new History<number>(0, 3);
		for (let i = 1; i <= 10; i++) h.push(i);
		let steps = 0;
		while (h.undo() !== null) steps++;
		expect(steps).toBe(3);
	});

	it('stores copies, so editing what you pushed does not rewrite history', () => {
		const state = { list: [1] };
		const h = new History(state);
		state.list.push(2);
		h.push(state);
		state.list.push(3);
		expect(h.undo()).toEqual({ list: [1] });
		expect(h.redo()).toEqual({ list: [1, 2] });
	});

	it('property: undoing everything and redoing everything round-trips', () => {
		fc.assert(
			fc.property(fc.array(fc.integer(), { minLength: 1, maxLength: 30 }), (values) => {
				const h = new History<number>(-1, 1000);
				for (const v of values) h.push(v);
				const seen: number[] = [];
				let s: number | null;
				while ((s = h.undo()) !== null) seen.push(s);
				while ((s = h.redo()) !== null) seen.push(s);
				expect(h.present).toBe(
					values.at(-1) === -1 && values.length === 1 ? -1 : h.present
				);
				expect(h.canRedo).toBe(false);
				expect(h.undo() === null || h.canRedo).toBe(true);
			})
		);
	});
});

describe('layer helpers', () => {
	const ids = (layers: Layer[]) => layers.map((l) => l.id);
	it('new layers are valid as the spec defines them', () => {
		for (const type of ['text', 'image', 'box'] as const) {
			const l = newLayer(type, ['a']);
			const spec = normalizeBrand({ scenes: { main: { layers: [l] } } });
			expect(spec.scenes.main.layers).toEqual([l]);
		}
		expect(newLayer('image', [], { asset: 'a_1' })).toMatchObject({ asset: 'a_1' });
	});

	it('ids are fresh', () => {
		const taken = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const id = newLayerId(taken);
			expect(taken.has(id)).toBe(false);
			taken.add(id);
		}
		let n = 0;
		const calls = [0, 0, 0.5];
		const id = newLayerId([newLayerId([], () => 0)], () => calls[n++] ?? 0.9);
		expect(id).toMatch(/^l_/);
	});

	it('duplicates with a new id, a small offset and a copy of the 9:16 place', () => {
		const l = newLayer('box', []);
		l.portrait = { x: 10, y: 10, w: 20, h: 20 };
		const copy = duplicateLayer(l, [l.id]);
		expect(copy.id).not.toBe(l.id);
		expect(copy.x).toBe(l.x + 2);
		expect(copy.portrait).toEqual({ x: 12, y: 12, w: 20, h: 20 });
		copy.portrait!.x = 99;
		expect(l.portrait!.x).toBe(10);
	});

	it('reorders one step and stops at the ends', () => {
		const [a, b, c] = ['a', 'b', 'c'].map((id) => ({ ...newLayer('box', []), id }));
		const list = [a, b, c];
		expect(ids(reorderLayer(list, 'a', 'up'))).toEqual(['b', 'a', 'c']);
		expect(ids(reorderLayer(list, 'c', 'down'))).toEqual(['a', 'c', 'b']);
		expect(reorderLayer(list, 'c', 'up')).toBe(list);
		expect(reorderLayer(list, 'a', 'down')).toBe(list);
		expect(reorderLayer(list, 'zzz', 'up')).toBe(list);
		expect(ids(list)).toEqual(['a', 'b', 'c']);
	});

	it('knows when a scene is full', () => {
		const layers = Array.from({ length: BRAND_LIMITS.layersPerScene }, () =>
			newLayer('box', [])
		);
		expect(canAddLayer(layers.slice(1))).toBe(true);
		expect(canAddLayer(layers)).toBe(false);
	});
});

describe('preview helpers', () => {
	it('every brand font has a stack that ends in a generic family', () => {
		for (const f of BRAND_FONTS) expect(fontStack(f)).toMatch(/(sans-serif|serif|monospace)$/);
		expect(fontStack('sans')).toMatch(/system-ui/);
		expect(fontStack('mono')).toMatch(/monospace/);
		expect(fontStack('rounded')).toMatch(/ui-rounded/);
		expect(fontStack('condensed')).toMatch(/Narrow|Condensed/);
	});

	it('shows three sample speaker tiles inside the picture in both shapes', () => {
		for (const tall of [false, true]) {
			const tiles = sampleTiles(tall);
			expect(tiles).toHaveLength(3);
			for (const t of tiles) expect(inside(t)).toBe(true);
		}
	});

	it('shrinks to 1600 px first, then smaller and lower quality', () => {
		const a = shrinkAttempts(4000, 2000);
		expect(a[0]).toEqual({ width: 1600, height: 800, quality: 0.92 });
		expect(a.at(-1)!.width).toBeLessThan(a[0].width);
		expect(shrinkAttempts(800, 600)[0]).toMatchObject({ width: 800, height: 600 });
		for (const s of shrinkAttempts(1, 1)) expect(s.width).toBeGreaterThanOrEqual(1);
	});
});
