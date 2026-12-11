import { getAvatarUrl } from '$lib/utils/avatar.js';
import { memberInfo } from './member-info.js';

export type AvatarParams = {
	/** With the id, lets the picture be the one the member has now, not the one an old event carried. */
	serverId?: string | null;
	id: string | null | undefined;
	avatar?: string | null;
	discriminator?: string | null;
	size?: number;
};

/**
 * Svelte action for an `<img>` showing a member's picture.
 *
 * - It shows their current picture (server picture, then their own), looked up in one batched
 *   request per page, rather than whichever an old log row happened to hold.
 * - An animated avatar stands still until the pointer is over its row, as in Discord.
 * - If the picture fails to load it falls back to the default one, once.
 */
export function memberAvatar(img: HTMLImageElement, initial: AvatarParams) {
	let p = initial;
	let current: string | null = null;
	let hovering = false;
	let failed = false;
	let token = 0;

	const paint = () => {
		if (!p.id) return;
		img.src = failed
			? getAvatarUrl(p.id, null, p.discriminator ?? '0', p.size ?? 64)
			: getAvatarUrl(
					p.id,
					current ?? p.avatar,
					p.discriminator ?? '0',
					p.size ?? 64,
					hovering
				);
	};

	const row = (img.closest('li, tr, [data-avatar-row]') as HTMLElement | null) ?? img;
	const enter = () => {
		hovering = true;
		paint();
	};
	const leave = () => {
		hovering = false;
		paint();
	};
	const broke = () => {
		if (failed) return;
		failed = true;
		paint();
	};
	row.addEventListener('mouseenter', enter);
	row.addEventListener('mouseleave', leave);
	img.addEventListener('error', broke);

	const start = () => {
		const mine = ++token;
		current = null;
		failed = false;
		if (p.serverId && p.id) {
			// Wait for the member's current picture so the old one never flashes first.
			memberInfo(p.serverId, p.id).then((card) => {
				if (mine !== token) return;
				current = card?.avatar ?? null;
				paint();
			});
		} else {
			paint();
		}
	};
	start();

	return {
		update(next: AvatarParams) {
			const same =
				next.id === p.id && next.serverId === p.serverId && next.avatar === p.avatar;
			p = next;
			if (!same) start();
		},
		destroy() {
			token++;
			row.removeEventListener('mouseenter', enter);
			row.removeEventListener('mouseleave', leave);
			img.removeEventListener('error', broke);
		},
	};
}
