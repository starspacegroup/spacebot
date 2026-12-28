<script lang="ts">
	import Switch from '$lib/components/Switch.svelte';
	import { deserialize } from '$app/forms';
	import { beforeNavigate, invalidateAll } from '$app/navigation';
	import { getTranslator } from '$lib/i18n.js';
	import { toast } from '$lib/toast.svelte.js';
	import {
		ASSET_LIMITS,
		BRAND_FONTS,
		BRAND_LIMITS,
		SCENE_NAMES,
		expandTokens,
		layerRect,
		toBase64,
		type BrandSpec,
		type Layer,
		type LayerType,
		type Rect,
		type SceneName,
	} from '$lib/releases/brand.js';
	import {
		History,
		NO_GUIDES,
		canAddLayer,
		clamp,
		clampRect,
		clone,
		duplicateLayer,
		fontStack,
		isArrow,
		moveRect,
		newLayer,
		nudgeRect,
		portraitFromLandscape,
		reorderLayer,
		resizeRect,
		sampleTiles,
		setLayerRect,
		shrinkAttempts,
		type Guides,
		type Handle,
	} from '$lib/releases/brand-editor.js';

	const { data } = $props();
	const tr = getTranslator();

	// The draft the owner is editing. `saved` is what the server holds, as text, to see changes.
	const initial = () => clone(data.brand as BrandSpec);
	let spec = $state<BrandSpec>(initial());
	let savedText = $state(JSON.stringify(initial()));
	const history = new History<BrandSpec>(initial());
	let canUndo = $state(false);
	let canRedo = $state(false);

	let scene = $state<SceneName>('intro');
	let tall = $state(false);
	let selectedId = $state<string | null>(null);
	let guides = $state<Guides>(NO_GUIDES);
	let busy = $state(false);
	let dropping = $state(false);
	let canvasEl = $state<HTMLDivElement | null>(null);
	let fileInput = $state<HTMLInputElement | null>(null);
	let fileAddsLayer = false;

	const assets = $derived(data.assets);
	const layers = $derived(spec.scenes[scene].layers);
	const selected = $derived(layers.find((l: Layer) => l.id === selectedId) ?? null);
	const dirty = $derived(JSON.stringify(spec) !== savedText);
	const sceneSeconds = $derived(scene === 'main' ? null : spec.scenes[scene].seconds);
	const assetUrl = (id: string) => `/api/releases/${data.serverId}/assets/${id}`;
	const assetKnown = (id: string | null) =>
		!!id && assets.some((a: { id: string }) => a.id === id);
	const sampleValues = $derived({
		title: tr('brand.sampleTitle'),
		date: new Date().toLocaleDateString(undefined, { dateStyle: 'long' }),
		brand: spec.brand.name,
	});

	function sync() {
		canUndo = history.canUndo;
		canRedo = history.canRedo;
	}
	const snapshot = (): BrandSpec => clone($state.snapshot(spec) as BrandSpec);

	/** Change the draft and record one undo step (steps with the same key merge when quick). */
	function commit(change: (s: BrandSpec) => void, key: string | null = null) {
		const next = snapshot();
		change(next);
		spec = next;
		history.push(next, key);
		sync();
	}
	function undo() {
		const prev = history.undo();
		if (prev) spec = prev;
		sync();
	}
	function redo() {
		const next = history.redo();
		if (next) spec = next;
		sync();
	}
	const sceneLayers = (s: BrandSpec) => s.scenes[scene].layers;
	function patchLayer(id: string, patch: Partial<Layer> | Record<string, unknown>, key?: string) {
		commit(
			(s) => {
				const l = sceneLayers(s).find((x) => x.id === id);
				if (l) Object.assign(l, patch);
			},
			key ? `${key}:${id}` : null
		);
	}

	// --- Layers ---------------------------------------------------------------------------
	function addLayer(type: LayerType, asset: string | null = null) {
		if (!canAddLayer(layers))
			return toast.error(tr('brand.layerLimit', { n: BRAND_LIMITS.layersPerScene }));
		const made = newLayer(
			type,
			layers.map((l: Layer) => l.id),
			{
				asset,
				panel: spec.brand.panel,
				text: tr('brand.newText'),
			}
		);
		commit((s) => sceneLayers(s).push(made));
		selectedId = made.id;
	}
	function removeLayer(id: string) {
		commit((s) => {
			s.scenes[scene].layers = sceneLayers(s).filter((l) => l.id !== id);
		});
		if (selectedId === id) selectedId = null;
	}
	function copyLayer(id: string) {
		const src = layers.find((l: Layer) => l.id === id);
		if (!src) return;
		if (!canAddLayer(layers))
			return toast.error(tr('brand.layerLimit', { n: BRAND_LIMITS.layersPerScene }));
		const copy = duplicateLayer(
			src,
			layers.map((l: Layer) => l.id)
		);
		commit((s) => sceneLayers(s).push(copy));
		selectedId = copy.id;
	}
	function order(id: string, dir: 'up' | 'down') {
		commit((s) => {
			s.scenes[scene].layers = reorderLayer(sceneLayers(s), id, dir);
		});
	}
	function setRect(l: Layer, key: keyof Rect, value: number) {
		if (!Number.isFinite(value)) return;
		const r = { ...layerRect(l, tall) };
		r[key] = value;
		const moved = setLayerRect(l, tall, clampRect(r, 1));
		patchLayer(
			l.id,
			tall && l.portrait
				? { portrait: moved.portrait }
				: { x: moved.x, y: moved.y, w: moved.w, h: moved.h },
			'rect'
		);
	}
	function setPortrait(l: Layer, on: boolean) {
		patchLayer(l.id, { portrait: on ? portraitFromLandscape(l) : null });
		if (on) tall = true;
	}
	function layerLabel(l: Layer) {
		if (l.type === 'text')
			return expandTokens(l.text, sampleValues).slice(0, 28) || tr('brand.layer.text');
		if (l.type === 'image')
			return (
				assets.find((a: { id: string; name: string }) => a.id === l.asset)?.name ??
				tr('brand.layer.image')
			);
		return tr('brand.layer.box');
	}
	const icons = { text: 'T', image: '▣', box: '■' } as const;

	// --- Pointer: move and resize -----------------------------------------------------------
	type Drag = {
		pointerId: number;
		id: string;
		handle: Handle | null;
		start: Rect;
		x: number;
		y: number;
		width: number;
		height: number;
	};
	let drag: Drag | null = null;

	function pointerDown(e: PointerEvent, l: Layer, handle: Handle | null = null) {
		if (e.button !== 0 || !canvasEl) return;
		e.stopPropagation();
		selectedId = l.id;
		const box = canvasEl.getBoundingClientRect();
		drag = {
			pointerId: e.pointerId,
			id: l.id,
			handle,
			start: layerRect(l, tall),
			x: e.clientX,
			y: e.clientY,
			width: box.width,
			height: box.height,
		};
		(e.currentTarget as Element).setPointerCapture(e.pointerId);
		canvasEl.focus({ preventScroll: true });
	}
	function pointerMove(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.pointerId) return;
		const dx = ((e.clientX - drag.x) / drag.width) * 100;
		const dy = ((e.clientY - drag.y) / drag.height) * 100;
		const opts = { snap: !e.altKey, lockAspect: e.shiftKey, threshold: 1.2 };
		const out = drag.handle
			? resizeRect(drag.start, drag.handle, dx, dy, opts)
			: moveRect(drag.start, dx, dy, opts);
		guides = out.guides;
		const i = layers.findIndex((l: Layer) => l.id === drag!.id);
		if (i >= 0)
			spec.scenes[scene].layers[i] = setLayerRect(
				spec.scenes[scene].layers[i],
				tall,
				out.rect
			);
	}
	function pointerUp(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.pointerId) return;
		drag = null;
		guides = NO_GUIDES;
		history.push(snapshot());
		sync();
	}
	function canvasDown(e: PointerEvent) {
		if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.bg) selectedId = null;
	}

	// --- Keyboard ---------------------------------------------------------------------------
	function canvasKey(e: KeyboardEvent) {
		if (!selected) return;
		if (isArrow(e.key)) {
			e.preventDefault();
			const r = nudgeRect(layerRect(selected, tall), e.key, e.shiftKey);
			const moved = setLayerRect(selected, tall, r);
			patchLayer(
				selected.id,
				tall && selected.portrait
					? { portrait: moved.portrait }
					: { x: moved.x, y: moved.y },
				'nudge'
			);
		} else if (e.key === 'Delete' || e.key === 'Backspace') {
			e.preventDefault();
			removeLayer(selected.id);
		} else if (e.key === 'Escape') selectedId = null;
	}
	function windowKey(e: KeyboardEvent) {
		const t = e.target as HTMLElement | null;
		// Inside a field the browser's own undo is the right one.
		if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
		if (!(e.ctrlKey || e.metaKey)) return;
		const k = e.key.toLowerCase();
		if (k === 'z' && !e.shiftKey) (e.preventDefault(), undo());
		else if ((k === 'z' && e.shiftKey) || k === 'y') (e.preventDefault(), redo());
	}

	// --- Server -----------------------------------------------------------------------------
	async function post(action: string, fields: Record<string, string>) {
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.set(k, v);
		try {
			const res = await fetch(`?/${action}`, {
				method: 'POST',
				body,
				headers: { 'x-sveltekit-action': 'true' },
			});
			const result = deserialize(await res.text());
			if (result.type === 'success')
				return { ok: true as const, data: (result.data ?? {}) as any };
			const d = (result.type === 'failure' ? result.data : {}) as any;
			return { ok: false as const, code: String(d?.code ?? 'failed') };
		} catch {
			return { ok: false as const, code: 'failed' };
		}
	}
	const problem = (code: string) => {
		const key = `brand.err.${code}`;
		const text = tr(key);
		toast.error(text === key ? tr('brand.err.failed') : text);
	};

	async function save() {
		if (busy) return;
		busy = true;
		const sent = snapshot();
		const r = await post('save', { spec: JSON.stringify(sent) });
		busy = false;
		if (!r.ok) return problem(r.code);
		savedText = JSON.stringify(r.data.spec);
		// The server may have corrected something: show what is really stored.
		if (JSON.stringify(sent) !== savedText) {
			spec = clone(r.data.spec);
			history.push(spec);
			sync();
		}
		toast.success(tr('brand.saved'));
	}
	async function reset() {
		if (busy || !confirm(tr('brand.resetConfirm'))) return;
		busy = true;
		const r = await post('reset', {});
		busy = false;
		if (!r.ok) return problem(r.code);
		const fresh = clone(r.data.spec as BrandSpec);
		fresh.brand.name = fresh.brand.name || spec.brand.name;
		spec = fresh;
		savedText = JSON.stringify(fresh);
		history.reset(fresh);
		selectedId = null;
		sync();
		toast.success(tr('brand.resetDone'));
	}

	// --- Images -----------------------------------------------------------------------------
	/** Shrink to fit the limits: max 1600 px and under 1 MB, as WebP (PNG if WebP is missing). */
	async function prepareImage(file: File): Promise<{ name: string; data: string; mime: string }> {
		if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw new Error('unsupported');
		const bitmap = await createImageBitmap(file).catch(() => {
			throw new Error('badImage');
		});
		const big = Math.max(bitmap.width, bitmap.height) > 1600 || file.size > ASSET_LIMITS.bytes;
		if (!big)
			return {
				name: file.name,
				mime: file.type,
				data: toBase64(new Uint8Array(await file.arrayBuffer())),
			};
		const canvas = document.createElement('canvas');
		for (const step of shrinkAttempts(bitmap.width, bitmap.height)) {
			canvas.width = step.width;
			canvas.height = step.height;
			canvas.getContext('2d')!.drawImage(bitmap, 0, 0, step.width, step.height);
			let blob = await new Promise<Blob | null>((ok) =>
				canvas.toBlob(ok, 'image/webp', step.quality)
			);
			// A browser without WebP encoding hands back a PNG.
			if (!blob)
				blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/png'));
			if (blob && blob.size <= ASSET_LIMITS.bytes * 0.95) {
				bitmap.close?.();
				return {
					name:
						file.name.replace(/\.\w+$/, '') +
						(blob.type === 'image/png' ? '.png' : '.webp'),
					mime: blob.type,
					data: toBase64(new Uint8Array(await blob.arrayBuffer())),
				};
			}
		}
		throw new Error('tooBig');
	}

	async function upload(file: File, addAsLayer: boolean) {
		if (busy) return;
		if (assets.length >= data.limits.assets) return problem('limit');
		busy = true;
		try {
			const img = await prepareImage(file);
			const r = await post('uploadAsset', img);
			if (!r.ok) return problem(r.code);
			await invalidateAll();
			toast.success(tr('brand.uploaded'));
			if (addAsLayer) addLayer('image', r.data.asset.id);
		} catch (e) {
			problem(e instanceof Error ? e.message : 'failed');
		} finally {
			busy = false;
		}
	}
	function pickFile(addAsLayer: boolean) {
		if (addAsLayer && !canAddLayer(layers))
			return toast.error(tr('brand.layerLimit', { n: BRAND_LIMITS.layersPerScene }));
		fileAddsLayer = addAsLayer;
		fileInput?.click();
	}
	function fileChosen(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (file) upload(file, fileAddsLayer);
	}
	function dropped(e: DragEvent, addAsLayer: boolean) {
		e.preventDefault();
		dropping = false;
		const file = [...(e.dataTransfer?.files ?? [])].find((f) => f.type.startsWith('image/'));
		if (file) upload(file, addAsLayer);
	}
	const dragOver = (e: DragEvent) => {
		if (e.dataTransfer?.types?.includes('Files')) {
			e.preventDefault();
			dropping = true;
		}
	};

	async function importIcon() {
		if (busy) return;
		busy = true;
		const r = await post('importIcon', {});
		busy = false;
		if (!r.ok) return problem(r.code);
		await invalidateAll();
		toast.success(tr('brand.uploaded'));
	}
	async function removeAsset(id: string) {
		if (busy || !confirm(tr('brand.asset.deleteConfirm'))) return;
		busy = true;
		const r = await post('deleteAsset', { id });
		busy = false;
		if (!r.ok) return problem(r.code);
		// The server cleared the saved brand; clear the draft and the saved copy the same way.
		const wipe = (s: BrandSpec) => {
			if (s.brand.logo === id) s.brand.logo = null;
			if (s.brand.background_image === id) s.brand.background_image = null;
			for (const name of SCENE_NAMES)
				for (const l of s.scenes[name].layers)
					if (l.type === 'image' && l.asset === id) l.asset = null;
		};
		const saved: BrandSpec = JSON.parse(savedText);
		wipe(saved);
		savedText = JSON.stringify(saved);
		commit(wipe);
		await invalidateAll();
	}

	// --- Brand panel ------------------------------------------------------------------------
	const setBrand = (patch: Partial<BrandSpec['brand']>, key: string | null = null) =>
		commit((s) => Object.assign(s.brand, patch), key);
	const colorFields = ['accent', 'background', 'panel', 'text'] as const;
	function setPalette(i: number, value: string) {
		commit((s) => (s.brand.palette[i] = value.toUpperCase()), `pal${i}`);
	}
	const addPalette = () =>
		commit(
			(s) =>
				s.brand.palette.length < BRAND_LIMITS.paletteSize &&
				s.brand.palette.push(s.brand.accent)
		);
	const removePalette = (i: number) => commit((s) => s.brand.palette.splice(i, 1));

	beforeNavigate(({ cancel, willUnload }) => {
		if (!dirty) return;
		if (willUnload) cancel();
		else if (!confirm(tr('brand.unsavedLeave'))) cancel();
	});

	const tiles = $derived(sampleTiles(tall));
	const dim = $derived(spec.brand.background_dim);
	const fieldNum = (e: Event) => (e.currentTarget as HTMLInputElement).valueAsNumber;
	const fieldVal = (e: Event) => (e.currentTarget as HTMLInputElement).value;
</script>

<svelte:head>
	<title>{tr('brand.title')} · {data.guild?.name || 'Server'}</title>
</svelte:head>

<svelte:window onkeydown={windowKey} />

<div class="page app-page">
	<header class="head">
		<div>
			<a class="back" href="/admin/{data.serverId}/releases">← {tr('brand.back')}</a>
			<h1>🎨 {tr('brand.title')}</h1>
			<p class="sub">{tr('brand.intro')}</p>
		</div>
		<div class="actions">
			{#if dirty}<span class="dirty">{tr('brand.dirty')}</span>{/if}
			<button type="button" class="ghost" onclick={undo} disabled={!canUndo} title="Ctrl+Z"
				>↶ {tr('brand.undo')}</button
			>
			<button
				type="button"
				class="ghost"
				onclick={redo}
				disabled={!canRedo}
				title="Ctrl+Shift+Z">↷ {tr('brand.redo')}</button
			>
			<button type="button" class="danger" onclick={reset} disabled={busy}
				>{tr('brand.reset')}</button
			>
			<button type="button" class="primary" onclick={save} disabled={busy || !dirty}
				>{tr('brand.save')}</button
			>
		</div>
	</header>

	<div class="layout">
		<div class="stage-col">
			<section class="card c-canvas">
				<div class="bar">
					<div class="tabs" role="tablist" aria-label={tr('brand.scenes')}>
						{#each SCENE_NAMES as name (name)}
							<button
								type="button"
								role="tab"
								aria-selected={scene === name}
								class:active={scene === name}
								onclick={() => {
									scene = name;
									selectedId = null;
								}}>{tr(`brand.scene.${name}`)}</button
							>
						{/each}
					</div>
					<div class="tabs" role="group" aria-label={tr('brand.ratio')}>
						<button type="button" class:active={!tall} onclick={() => (tall = false)}
							>16:9</button
						>
						<button type="button" class:active={tall} onclick={() => (tall = true)}
							>9:16</button
						>
					</div>
					{#if sceneSeconds !== null}
						<label class="inline-field">
							<span>{tr('brand.seconds')}</span>
							<input
								type="number"
								min={BRAND_LIMITS.secondsMin}
								max={BRAND_LIMITS.secondsMax}
								step="0.5"
								value={sceneSeconds}
								onchange={(e) =>
									commit((s) => {
										(s.scenes as any)[scene].seconds = clamp(
											fieldNum(e) || 3,
											BRAND_LIMITS.secondsMin,
											BRAND_LIMITS.secondsMax
										);
									})}
							/>
						</label>
					{/if}
				</div>

				<div class="bar">
					<span class="bar-label">{tr('brand.add')}</span>
					<button type="button" class="ghost" onclick={() => addLayer('text')}
						>+ {tr('brand.layer.text')}</button
					>
					<button
						type="button"
						class="ghost"
						onclick={() => pickFile(true)}
						disabled={busy}>+ {tr('brand.layer.image')}</button
					>
					<button type="button" class="ghost" onclick={() => addLayer('box')}
						>+ {tr('brand.layer.box')}</button
					>
					<span class="hint">{layers.length}/{BRAND_LIMITS.layersPerScene}</span>
				</div>

				<div class="stage" class:tall>
					<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
					<div
						class="canvas"
						class:tall
						class:dropping
						role="group"
						aria-label={tr('brand.canvas', { scene: tr(`brand.scene.${scene}`) })}
						tabindex="0"
						bind:this={canvasEl}
						style:background={spec.brand.background}
						style:font-family={fontStack(spec.brand.font)}
						onpointerdown={canvasDown}
						onpointermove={pointerMove}
						onpointerup={pointerUp}
						onpointercancel={pointerUp}
						onkeydown={canvasKey}
						ondragover={dragOver}
						ondragleave={() => (dropping = false)}
						ondrop={(e) => dropped(e, true)}
					>
						{#if spec.brand.background_image && assetKnown(spec.brand.background_image)}
							<img
								class="bgimg"
								data-bg="1"
								src={assetUrl(spec.brand.background_image)}
								alt=""
								draggable="false"
							/>
							<div class="dim" data-bg="1" style:opacity={dim}></div>
						{/if}

						{#if scene === 'main'}
							{#each tiles as t, i (i)}
								<div
									class="tile"
									style:left="{t.x}%"
									style:top="{t.y}%"
									style:width="{t.w}%"
									style:height="{t.h}%"
									style:background={spec.brand.panel}
								>
									<span
										class="avatar"
										style:background={spec.brand.palette[
											i % Math.max(1, spec.brand.palette.length)
										] || spec.brand.accent}
									></span>
									<span
										class="nametag"
										style:color={spec.brand.text}
										style:border-color={spec.brand.accent}
										>{tr('brand.sampleSpeaker', { n: i + 1 })}</span
									>
								</div>
							{/each}
						{/if}

						{#each layers as l (l.id)}
							{@const r = layerRect(l, tall)}
							<div
								class="layer"
								class:selected={l.id === selectedId}
								role="button"
								tabindex="0"
								aria-label={layerLabel(l)}
								style:left="{r.x}%"
								style:top="{r.y}%"
								style:width="{r.w}%"
								style:height="{r.h}%"
								onpointerdown={(e) => pointerDown(e, l)}
								onfocus={() => (selectedId = l.id)}
							>
								<div class="art" style:opacity={l.opacity}>
									{#if l.type === 'text'}
										<span
											class="text"
											style:font-size="{l.size}cqh"
											style:color={l.color}
											style:font-weight={l.weight === 'bold' ? 700 : 400}
											style:text-align={l.align}
											>{expandTokens(l.text, sampleValues)}</span
										>
									{:else if l.type === 'box'}
										<div
											class="fill"
											style:background={l.fill}
											style:border-radius="calc(min({r.w}cqw, {r.h}cqh) * {l.radius /
												100})"
										></div>
									{:else if l.asset && assetKnown(l.asset)}
										<img
											src={assetUrl(l.asset)}
											alt=""
											draggable="false"
											style:object-fit={l.fit}
											style:border-radius="calc(min({r.w}cqw, {r.h}cqh) * {l.radius /
												100})"
										/>
									{:else}
										<div class="missing">▣</div>
									{/if}
								</div>
							</div>
						{/each}

						{#if selected}
							{@const sel = selected}
							{@const r = layerRect(sel, tall)}
							<div
								class="frame"
								style:left="{r.x}%"
								style:top="{r.y}%"
								style:width="{r.w}%"
								style:height="{r.h}%"
							>
								{#each ['nw', 'ne', 'sw', 'se'] as const as h (h)}
									<!-- svelte-ignore a11y_no_static_element_interactions -->
									<div
										class="handle {h}"
										onpointerdown={(e) => pointerDown(e, sel, h)}
									></div>
								{/each}
							</div>
						{/if}

						{#each guides.x as g (g)}<div
								class="guide v"
								style:left="{g}%"
							></div>{/each}
						{#each guides.y as g (g)}<div class="guide h" style:top="{g}%"></div>{/each}
					</div>
				</div>
				<p class="hint">{tr('brand.keys')}</p>
				{#if scene === 'main'}<p class="hint">{tr('brand.scene.mainHelp')}</p>{/if}
			</section>

			<section class="card c-layers">
				<h2>{tr('brand.layers')}</h2>
				<ul class="list">
					{#each [...layers].reverse() as l (l.id)}
						<li class:active={l.id === selectedId}>
							<button type="button" class="pick" onclick={() => (selectedId = l.id)}>
								<span class="icon" aria-hidden="true">{icons[l.type]}</span>
								<span class="name">{layerLabel(l)}</span>
							</button>
							<span class="row-actions">
								<button
									type="button"
									class="mini"
									title={tr('brand.layer.front')}
									aria-label={tr('brand.layer.front')}
									onclick={() => order(l.id, 'up')}>↑</button
								>
								<button
									type="button"
									class="mini"
									title={tr('brand.layer.back')}
									aria-label={tr('brand.layer.back')}
									onclick={() => order(l.id, 'down')}>↓</button
								>
								<button
									type="button"
									class="mini"
									title={tr('brand.layer.duplicate')}
									aria-label={tr('brand.layer.duplicate')}
									onclick={() => copyLayer(l.id)}>⧉</button
								>
								<button
									type="button"
									class="mini bad"
									title={tr('brand.layer.delete')}
									aria-label={tr('brand.layer.delete')}
									onclick={() => removeLayer(l.id)}>✕</button
								>
							</span>
						</li>
					{:else}
						<li class="muted">{tr('brand.layers.empty')}</li>
					{/each}
				</ul>
			</section>
		</div>

		<div class="side-col">
			<section class="card c-inspector">
				<h2>{tr('brand.inspector')}</h2>
				{#if !selected}
					<p class="muted">{tr('brand.inspector.none')}</p>
				{:else}
					{@const l = selected}
					{@const r = layerRect(l, tall)}
					{#if l.type === 'text'}
						<label class="field">
							<span>{tr('brand.f.text')}</span>
							<input
								type="text"
								maxlength={BRAND_LIMITS.textLength}
								value={l.text}
								oninput={(e) => patchLayer(l.id, { text: fieldVal(e) }, 'text')}
							/>
							<small
								>{tr('brand.tokens')}
								<code>{'{title}'}</code> <code>{'{date}'}</code>
								<code>{'{brand}'}</code></small
							>
						</label>
						<label class="field">
							<span>{tr('brand.f.size')}: {l.size}</span>
							<input
								type="range"
								min={BRAND_LIMITS.sizeMin}
								max={BRAND_LIMITS.sizeMax}
								step="0.5"
								value={l.size}
								oninput={(e) => patchLayer(l.id, { size: fieldNum(e) }, 'size')}
							/>
						</label>
						<div class="two">
							<label class="field">
								<span>{tr('brand.f.color')}</span>
								<input
									type="color"
									value={l.color}
									oninput={(e) =>
										patchLayer(
											l.id,
											{ color: fieldVal(e).toUpperCase() },
											'color'
										)}
								/>
							</label>
							<label class="field">
								<span>{tr('brand.f.weight')}</span>
								<select
									value={l.weight}
									onchange={(e) => patchLayer(l.id, { weight: fieldVal(e) })}
								>
									<option value="normal">{tr('brand.f.weight.normal')}</option>
									<option value="bold">{tr('brand.f.weight.bold')}</option>
								</select>
							</label>
						</div>
						<label class="field">
							<span>{tr('brand.f.align')}</span>
							<select
								value={l.align}
								onchange={(e) => patchLayer(l.id, { align: fieldVal(e) })}
							>
								<option value="left">{tr('brand.f.align.left')}</option>
								<option value="center">{tr('brand.f.align.center')}</option>
								<option value="right">{tr('brand.f.align.right')}</option>
							</select>
						</label>
					{:else if l.type === 'image'}
						<label class="field">
							<span>{tr('brand.f.image')}</span>
							<select
								value={l.asset ?? ''}
								onchange={(e) => patchLayer(l.id, { asset: fieldVal(e) || null })}
							>
								<option value="">{tr('brand.none')}</option>
								{#each assets as a (a.id)}<option value={a.id}>{a.name}</option
									>{/each}
							</select>
						</label>
						<div class="two">
							<label class="field">
								<span>{tr('brand.f.fit')}</span>
								<select
									value={l.fit}
									onchange={(e) => patchLayer(l.id, { fit: fieldVal(e) })}
								>
									<option value="contain">{tr('brand.f.fit.contain')}</option>
									<option value="cover">{tr('brand.f.fit.cover')}</option>
								</select>
							</label>
							<label class="field">
								<span>{tr('brand.f.radius')}: {l.radius}</span>
								<input
									type="range"
									min="0"
									max={BRAND_LIMITS.radiusMax}
									value={l.radius}
									oninput={(e) =>
										patchLayer(l.id, { radius: fieldNum(e) }, 'radius')}
								/>
							</label>
						</div>
					{:else}
						<div class="two">
							<label class="field">
								<span>{tr('brand.f.fill')}</span>
								<input
									type="color"
									value={l.fill}
									oninput={(e) =>
										patchLayer(
											l.id,
											{ fill: fieldVal(e).toUpperCase() },
											'fill'
										)}
								/>
							</label>
							<label class="field">
								<span>{tr('brand.f.radius')}: {l.radius}</span>
								<input
									type="range"
									min="0"
									max={BRAND_LIMITS.radiusMax}
									value={l.radius}
									oninput={(e) =>
										patchLayer(l.id, { radius: fieldNum(e) }, 'radius')}
								/>
							</label>
						</div>
					{/if}
					<label class="field">
						<span>{tr('brand.f.opacity')}: {Math.round(l.opacity * 100)}%</span>
						<input
							type="range"
							min="0"
							max="1"
							step="0.05"
							value={l.opacity}
							oninput={(e) => patchLayer(l.id, { opacity: fieldNum(e) }, 'opacity')}
						/>
					</label>
					<div class="four">
						{#each [['x', 'brand.f.x'], ['y', 'brand.f.y'], ['w', 'brand.f.w'], ['h', 'brand.f.h']] as const as [k, label] (k)}
							<label class="field">
								<span>{tr(label)}</span>
								<input
									type="number"
									min="0"
									max="100"
									step="0.5"
									value={r[k]}
									onchange={(e) => setRect(l, k, fieldNum(e))}
								/>
							</label>
						{/each}
					</div>
					<Switch
						checked={!!l.portrait}
						label={tr('brand.f.portrait')}
						description={tr('brand.f.portraitHelp')}
						onchange={(on) => setPortrait(l, on)}
					/>
				{/if}
			</section>

			<section class="card c-brand">
				<h2>{tr('brand.panel')}</h2>
				<label class="field">
					<span>{tr('brand.name')}</span>
					<input
						type="text"
						maxlength={BRAND_LIMITS.nameLength}
						value={spec.brand.name}
						oninput={(e) => setBrand({ name: fieldVal(e) }, 'name')}
					/>
				</label>
				<div class="colors">
					{#each colorFields as k (k)}
						<label class="field">
							<span>{tr(`brand.c.${k}`)}</span>
							<input
								type="color"
								value={spec.brand[k]}
								oninput={(e) =>
									setBrand(
										{ [k]: fieldVal(e).toUpperCase() } as Partial<
											BrandSpec['brand']
										>,
										`c-${k}`
									)}
							/>
						</label>
					{/each}
				</div>
				<label class="field">
					<span>{tr('brand.font')}</span>
					<select
						value={spec.brand.font}
						onchange={(e) =>
							setBrand({ font: fieldVal(e) as BrandSpec['brand']['font'] })}
					>
						{#each BRAND_FONTS as f (f)}<option value={f}
								>{tr(`brand.font.${f}`)}</option
							>{/each}
					</select>
				</label>
				<label class="field">
					<span>{tr('brand.logo')}</span>
					<select
						value={spec.brand.logo ?? ''}
						onchange={(e) => setBrand({ logo: fieldVal(e) || null })}
					>
						<option value="">{tr('brand.none')}</option>
						{#each assets as a (a.id)}<option value={a.id}>{a.name}</option>{/each}
					</select>
				</label>
				<label class="field">
					<span>{tr('brand.bgImage')}</span>
					<select
						value={spec.brand.background_image ?? ''}
						onchange={(e) => setBrand({ background_image: fieldVal(e) || null })}
					>
						<option value="">{tr('brand.none')}</option>
						{#each assets as a (a.id)}<option value={a.id}>{a.name}</option>{/each}
					</select>
				</label>
				{#if spec.brand.background_image}
					<label class="field">
						<span>{tr('brand.dim')}: {Math.round(dim * 100)}%</span>
						<input
							type="range"
							min="0"
							max={BRAND_LIMITS.dimMax}
							step="0.05"
							value={dim}
							oninput={(e) => setBrand({ background_dim: fieldNum(e) }, 'dim')}
						/>
					</label>
				{/if}
				<fieldset class="palette">
					<legend>{tr('brand.palette')}</legend>
					<small>{tr('brand.palette.help')}</small>
					<div class="swatches">
						{#each spec.brand.palette as c, i (i)}
							<span class="swatch">
								<input
									type="color"
									value={c}
									aria-label={tr('brand.palette')}
									oninput={(e) => setPalette(i, fieldVal(e))}
								/>
								<button
									type="button"
									class="mini bad"
									aria-label={tr('brand.palette.remove')}
									onclick={() => removePalette(i)}>✕</button
								>
							</span>
						{/each}
						{#if spec.brand.palette.length < BRAND_LIMITS.paletteSize}
							<button type="button" class="ghost" onclick={addPalette}
								>+ {tr('brand.palette.add')}</button
							>
						{/if}
					</div>
				</fieldset>
			</section>

			<section
				class="card c-library"
				class:dropping
				role="group"
				aria-label={tr('brand.library')}
				ondragover={dragOver}
				ondragleave={() => (dropping = false)}
				ondrop={(e) => dropped(e, false)}
			>
				<h2>{tr('brand.library')}</h2>
				<p class="sub">
					{tr('brand.library.help', { n: assets.length, max: data.limits.assets })}
				</p>
				<div class="row-actions wrap">
					<button
						type="button"
						class="ghost"
						onclick={() => pickFile(false)}
						disabled={busy}>⬆ {tr('brand.upload')}</button
					>
					<button type="button" class="ghost" onclick={importIcon} disabled={busy}
						>{tr('brand.serverIcon')}</button
					>
				</div>
				<input
					bind:this={fileInput}
					class="file"
					type="file"
					accept="image/png,image/jpeg,image/webp"
					onchange={fileChosen}
				/>
				<p class="drop">{tr('brand.drop')}</p>
				<ul class="assets">
					{#each assets as a (a.id)}
						<li>
							<img src={assetUrl(a.id)} alt="" loading="lazy" />
							<span class="meta"
								><strong>{a.name}</strong>
								<small>{a.width}×{a.height} · {Math.ceil(a.bytes / 1024)} KB</small
								></span
							>
							<span class="row-actions wrap">
								<button
									type="button"
									class="ghost sm"
									onclick={() => addLayer('image', a.id)}
									>{tr('brand.asset.addLayer')}</button
								>
								<button
									type="button"
									class="ghost sm"
									onclick={() => setBrand({ logo: a.id })}
									>{tr('brand.asset.logo')}</button
								>
								<button
									type="button"
									class="ghost sm"
									onclick={() => setBrand({ background_image: a.id })}
									>{tr('brand.asset.background')}</button
								>
								<button
									type="button"
									class="mini bad"
									onclick={() => removeAsset(a.id)}
									aria-label={tr('brand.asset.delete')}>✕</button
								>
							</span>
						</li>
					{:else}
						<li class="muted">{tr('brand.library.empty')}</li>
					{/each}
				</ul>
			</section>
		</div>
	</div>
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: flex-end;
		gap: var(--space-4);
	}
	h1,
	h2 {
		margin: 0;
	}
	h2 {
		font-size: 1.05rem;
	}
	.back {
		display: inline-block;
		margin-bottom: var(--space-2);
		color: var(--color-text-muted);
		font-size: 0.9rem;
		text-decoration: none;
	}
	.sub,
	.hint,
	.muted,
	small {
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.sub,
	.hint {
		margin: 0;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
	}
	.dirty {
		color: var(--color-warning-text);
		font-size: 0.9rem;
		font-weight: 600;
	}

	.layout {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 22rem;
		gap: var(--space-5);
		align-items: start;
	}
	.stage-col,
	.side-col {
		display: flex;
		flex-direction: column;
		gap: var(--space-5);
		min-width: 0;
	}
	/* One column on a phone, in the order a person works: picture, selected layer, the rest. */
	@media (max-width: 60rem) {
		.layout {
			display: flex;
			flex-direction: column;
			align-items: stretch;
		}
		.stage-col,
		.side-col {
			display: contents;
		}
		.c-canvas {
			order: 1;
		}
		.c-inspector {
			order: 2;
		}
		.c-layers {
			order: 3;
		}
		.c-brand {
			order: 4;
		}
		.c-library {
			order: 5;
		}
	}

	.card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		padding: var(--space-4);
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}
	.card.dropping,
	.canvas.dropping {
		outline: 2px dashed var(--color-primary);
		outline-offset: -2px;
	}

	.bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
	}
	.bar-label {
		font-size: 0.9rem;
		color: var(--color-text-muted);
	}
	.tabs {
		display: inline-flex;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
	}
	.tabs button {
		background: transparent;
		border: 0;
		padding: var(--space-2) var(--space-3);
		cursor: pointer;
		color: inherit;
		font: inherit;
	}
	.tabs button.active {
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
	}
	.inline-field {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		font-size: 0.9rem;
	}
	.inline-field input {
		width: 5rem;
	}

	/* The stage keeps the picture's shape. cqh/cqw inside it are percents of the picture, which is
	   how the preview draws text at "size percent of the height", the same as the video. */
	.stage {
		display: flex;
		justify-content: center;
		align-items: flex-start;
		background: var(--color-background-alt);
		border-radius: var(--radius-md);
		padding: var(--space-3);
	}
	.canvas {
		position: relative;
		container-type: size;
		width: 100%;
		aspect-ratio: 16 / 9;
		overflow: hidden;
		border-radius: var(--radius-sm);
		user-select: none;
		touch-action: pan-y;
		max-width: max(20rem, calc((100vh - 20rem) * 16 / 9));
	}
	.canvas.tall {
		width: auto;
		height: min(70vh, 36rem);
		aspect-ratio: 9 / 16;
		max-width: 100%;
	}
	.canvas:focus-visible {
		outline: 2px solid var(--color-primary);
		outline-offset: 2px;
	}
	.bgimg,
	.dim {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
	}
	.bgimg {
		object-fit: cover;
	}
	.dim {
		/* The video's own darkening layer, not a theme surface: always black. */
		background: black;
	}
	.tile {
		position: absolute;
		border-radius: 1.5cqh;
		display: flex;
		align-items: center;
		justify-content: center;
		pointer-events: none;
		overflow: hidden;
	}
	.avatar {
		width: 14cqh;
		height: 14cqh;
		border-radius: 50%;
		opacity: 0.85;
	}
	.nametag {
		position: absolute;
		left: 3%;
		bottom: 4%;
		font-size: 3cqh;
		border-left: 0.6cqh solid;
		padding-left: 1cqh;
	}
	.layer {
		position: absolute;
		cursor: move;
		touch-action: none;
	}
	.layer:focus-visible {
		outline: 1px dashed var(--color-primary);
	}
	.layer:hover:not(.selected) {
		outline: 1px solid var(--color-primary-light);
	}
	.art {
		width: 100%;
		height: 100%;
		display: flex;
		align-items: center;
		overflow: hidden;
		pointer-events: none;
	}
	.text {
		display: block;
		width: 100%;
		line-height: 1.2;
		overflow-wrap: anywhere;
	}
	.fill,
	.art img {
		width: 100%;
		height: 100%;
	}
	.missing {
		width: 100%;
		height: 100%;
		display: grid;
		place-items: center;
		color: var(--color-text-muted);
		border: 1px dashed var(--color-border-strong);
		background: rgba(128, 128, 128, 0.2);
	}
	.frame {
		position: absolute;
		pointer-events: none;
		outline: 2px solid var(--color-primary);
		outline-offset: 0;
	}
	.handle {
		position: absolute;
		width: 1.5rem;
		height: 1.5rem;
		pointer-events: auto;
		touch-action: none;
		display: grid;
		place-items: center;
	}
	.handle::after {
		content: '';
		width: 0.75rem;
		height: 0.75rem;
		background: var(--color-fixed-text-light, white);
		border: 2px solid var(--color-primary);
		border-radius: 2px;
	}
	.handle.nw {
		left: 0;
		top: 0;
		transform: translate(-50%, -50%);
		cursor: nwse-resize;
	}
	.handle.se {
		right: 0;
		bottom: 0;
		transform: translate(50%, 50%);
		cursor: nwse-resize;
	}
	.handle.ne {
		right: 0;
		top: 0;
		transform: translate(50%, -50%);
		cursor: nesw-resize;
	}
	.handle.sw {
		left: 0;
		bottom: 0;
		transform: translate(-50%, 50%);
		cursor: nesw-resize;
	}
	.guide {
		position: absolute;
		background: #ff4fa3;
		pointer-events: none;
	}
	.guide.v {
		top: 0;
		bottom: 0;
		width: 1px;
	}
	.guide.h {
		left: 0;
		right: 0;
		height: 1px;
	}

	.list,
	.assets {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	.list li,
	.assets li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		padding: var(--space-2) var(--space-3);
	}
	.list li.active {
		border-color: var(--color-primary);
		background: var(--color-primary-soft);
	}
	.pick {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: var(--space-2);
		background: transparent;
		border: 0;
		color: inherit;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.icon {
		width: 1.5rem;
		text-align: center;
		color: var(--color-text-muted);
	}
	.row-actions {
		display: inline-flex;
		gap: var(--space-1);
	}
	.row-actions.wrap {
		flex-wrap: wrap;
	}
	.assets li {
		flex-wrap: wrap;
		justify-content: flex-start;
	}
	.assets img {
		width: 3rem;
		height: 3rem;
		object-fit: contain;
		background: repeating-conic-gradient(#8884 0% 25%, transparent 0% 50%) 0 0 / 12px 12px;
		border-radius: var(--radius-sm);
	}
	.meta {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-width: 6rem;
	}
	.drop {
		margin: 0;
		padding: var(--space-3);
		border: 1px dashed var(--color-border-strong);
		border-radius: var(--radius-md);
		text-align: center;
		color: var(--color-text-muted);
		font-size: 0.9rem;
	}
	.file {
		display: none;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
		min-width: 0;
	}
	.field input[type='color'] {
		width: 100%;
		height: 2.5rem;
		padding: 0;
	}
	.two {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--space-3);
	}
	.four {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: var(--space-2);
	}
	.colors {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: var(--space-2);
	}
	@media (max-width: 30rem) {
		.four,
		.colors {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
	fieldset.palette {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-3);
	}
	.swatches {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
	}
	.swatch {
		display: inline-flex;
		align-items: center;
		gap: var(--space-1);
	}
	.swatch input {
		width: 2.5rem;
		height: 2rem;
		padding: 0;
	}

	.primary,
	.ghost,
	.danger,
	.mini {
		font: inherit;
		cursor: pointer;
		border-radius: var(--radius-md);
	}
	.primary {
		background: var(--color-primary-button);
		color: var(--color-primary-button-text);
		padding: var(--space-2) var(--space-4);
		border: 0;
		font-weight: 600;
	}
	.ghost {
		background: transparent;
		color: inherit;
		border: 1px solid var(--color-border);
		padding: var(--space-2) var(--space-3);
	}
	.ghost.sm {
		padding: var(--space-1) var(--space-2);
		font-size: 0.85rem;
	}
	.danger {
		background: transparent;
		color: var(--color-danger-text);
		border: 1px solid currentColor;
		padding: var(--space-2) var(--space-3);
	}
	.mini {
		background: transparent;
		color: inherit;
		border: 1px solid var(--color-border);
		min-width: 2rem;
		min-height: 2rem;
		padding: 0;
	}
	.mini.bad {
		color: var(--color-danger-text);
	}
	button:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	code {
		font-size: 0.85em;
	}

	.sub {
		max-width: 80ch;
	}
	/* A wide screen shows the two settings columns beside the picture. */
	@media (min-width: 100rem) {
		.layout {
			grid-template-columns: minmax(0, 1fr) minmax(0, 46rem);
		}
		.side-col {
			display: grid;
			grid-template-columns: repeat(2, minmax(0, 1fr));
			grid-template-rows: auto 1fr;
		}
		.c-brand {
			grid-column: 2;
			grid-row: 1 / span 2;
		}
		.c-library {
			grid-column: 1;
		}
	}

	/* Four swatches do not fit their names in one side column. */
	.colors {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
</style>
