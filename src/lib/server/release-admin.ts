/** Shared by the Release Rooms admin pages: who may open them, and reading the editor's forms. */
import { checkRelease } from '$lib/releases/engine.js';
import { getGuildChannels, CHANNEL_TYPES } from '$lib/db/guild-channels.js';
import { getRolesFromCache } from '$lib/db/guild-cache.js';

import { featurePageGuard, requireFeature } from './feature-guard.js';

export { requireFullAdmin } from './token-admin.js';

/** The release list and editor: Administrators, or a role the server picked for Release Rooms. */
export const releaseAdminGuard = (event: any) => featurePageGuard(event, 'releases');
/** An action on a release: the same rule. */
export const requireReleases = (event: any) => requireFeature(event, 'releases');
/**
 * A signature as a member without the records role may see it: who signed, when and its status,
 * but not the IP, browser, typed name, answers or the text they were shown.
 */
export function redactSignature<T extends Record<string, any>>(s: T): T {
	return {
		...s,
		ip: null,
		userAgent: null,
		signedName: null,
		fieldValues: {},
		renderedText: null,
	};
}
/** Signed-record downloads (ZIP, CSV, a signature's record): their own switch. */
export const requireRecords = (event: any) => requireFeature(event, 'records');

const num = (v: FormDataEntryValue | null) => {
	const s = String(v ?? '').trim();
	return s === '' ? null : Number(s);
};
const list = (fd: FormData, name: string) => fd.getAll(name).map(String).filter(Boolean);

/** The release editor's form, as the engine's raw input (the engine does the checking). */
export function readReleaseForm(fd: FormData) {
	const fields = ['legal_name', 'email', 'handle', 'note', 'over18']
		.filter((k) => fd.get(`field_${k}`) === 'on')
		.map((key) => ({ key, required: fd.get(`required_${key}`) === 'on' }));
	return checkRelease({
		name: fd.get('name'),
		enabled: fd.get('enabled') === 'on',
		signMethod: fd.get('signMethod'),
		signWhere: fd.get('signWhere'),
		fields,
		minAge: num(fd.get('minAge')),
		expiryMode: fd.get('expiryMode'),
		expiryDays: num(fd.get('expiryDays')),
		expiryDate: String(fd.get('expiryDate') ?? '') || null,
		resignMode: fd.get('resignMode'),
		resignPeriodDays: num(fd.get('resignPeriodDays')),
		allowRevoke: fd.get('allowRevoke') === 'on',
		mustMode: fd.get('mustMode'),
		mustRoleIds: list(fd, 'mustRoleIds'),
		mayMode: fd.get('mayMode'),
		mayRoleIds: list(fd, 'mayRoleIds'),
		hideUntilSigned: fd.get('hideUntilSigned') === 'on',
		admissionMode: fd.get('admissionMode'),
		waitingTimeoutMinutes: num(fd.get('waitingTimeoutMinutes')),
		guestCap: num(fd.get('guestCap')),
		sessionRequired: fd.get('sessionRequired') === 'on',
		coversRecording: fd.get('coversRecording') === 'on',
		recordingNotice: fd.get('recordingNotice'),
		recordMode: fd.get('recordMode'),
		recordAgentId: num(fd.get('recordAgentId')),
		recordOutputs: list(fd, 'recordOutputs'),
		transcribeProvider: fd.get('transcribeProvider'),
		language: fd.get('language'),
		template: fd.get('template'),
		counterparty: fd.get('counterparty'),
		governingLaw: fd.get('governingLaw'),
		captureNetwork: fd.get('captureNetwork') === 'on',
		recordRetentionDays: num(fd.get('recordRetentionDays')),
	});
}

/** Voice channels and roles for the pickers (from the cache the gateway keeps). */
export async function pickerData(db: any, serverId: string) {
	const [channels, roles] = await Promise.all([
		getGuildChannels(db, serverId).catch(() => []),
		getRolesFromCache(db, serverId).catch(() => []),
	]);
	return {
		voiceChannels: channels
			.filter((c: any) => c.type === CHANNEL_TYPES.VOICE || c.type === CHANNEL_TYPES.STAGE)
			.map((c: any) => ({ id: c.channelId, name: c.name })),
		textChannels: channels
			.filter(
				(c: any) => c.type === CHANNEL_TYPES.TEXT || c.type === CHANNEL_TYPES.ANNOUNCEMENT
			)
			.map((c: any) => ({ id: c.channelId, name: c.name })),
		roles: roles
			.filter((r: any) => r.name !== '@everyone' && !r.managed)
			.map((r: any) => ({ id: String(r.role_id), name: String(r.name) })),
	};
}

export const csvCell = (v: unknown) => {
	let s = String(v ?? '');
	// A cell that starts like a formula would run in a spreadsheet.
	if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
	return `"${s.replace(/"/g, '""')}"`;
};
