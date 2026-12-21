/**
 * Who may be in a release room. The decision is the proved Dafny core (dafny/ReleaseGate.dfy,
 * compiled to ./generated/release-gate-core.js). This wrapper moves facts into it: the signature
 * from the database, the member's roles from Discord, the live session, where the guest stands in
 * the waiting rooms. It never decides anything itself.
 *
 * Fail shut: anything missing or unreadable means the member is not cleared.
 */
import BigNumber from 'bignumber.js';
import { ReleaseGateCore } from './generated/release-gate-core.js';
import { mustSign, type Release } from '../releases/engine.js';

const core = ReleaseGateCore.__default;
const big = (n: number) => new BigNumber(Math.trunc(n));

export type RoomKind = 'main' | 'green' | 'screening';
export type StageStatus = 'none' | 'waiting' | 'approved' | 'admitted' | 'declined';
export type AccessVerdict =
	| 'allowed'
	| 'needs_signature'
	| 'needs_approval'
	| 'needs_admission'
	| 'session_not_live'
	| 'declined';

export type SignatureFacts = {
	status: 'active' | 'revoked' | 'superseded';
	expiresAt: number;
	version: number;
	signedAt: number;
} | null;

/** Does this signature count right now for this release? */
export function signatureCounts(
	sig: SignatureFacts,
	release: Pick<Release, 'expiryMode' | 'resignMode' | 'resignPeriodDays'>,
	latestVersion: number,
	sessionStart: number | null,
	now: number
): boolean {
	if (!sig) return false;
	return core.SignatureValid(
		sig.status === 'active',
		big(now),
		big(sig.expiresAt),
		big(sig.version),
		big(latestVersion),
		release.resignMode === 'version' || release.expiryMode === 'on_new_version',
		big(sig.signedAt),
		big(
			release.resignMode === 'period' && release.resignPeriodDays
				? release.resignPeriodDays * 86400
				: 0
		),
		release.resignMode === 'session',
		big(sessionStart ?? 0)
	);
}

const kinds = {
	main: () => ReleaseGateCore.Kind.create_Main(),
	green: () => ReleaseGateCore.Kind.create_Green(),
	screening: () => ReleaseGateCore.Kind.create_Screening(),
};
const statuses = {
	none: () => ReleaseGateCore.Status.create_NoStatus(),
	waiting: () => ReleaseGateCore.Status.create_Waiting(),
	approved: () => ReleaseGateCore.Status.create_Approved(),
	admitted: () => ReleaseGateCore.Status.create_Admitted(),
	declined: () => ReleaseGateCore.Status.create_Declined(),
};

export type AccessInput = {
	featureOn: boolean;
	release: Release;
	/** A host or staff member: skips signing and the waiting rooms. */
	exempt: boolean;
	memberRoleIds: string[];
	signed: boolean;
	kind: RoomKind;
	/** The release has these waiting rooms. */
	screeningOn: boolean;
	greenOn: boolean;
	sessionLive: boolean;
	status: StageStatus;
};

export function decideAccess(i: AccessInput): AccessVerdict {
	const v = core.Decide(
		i.featureOn && i.release.enabled,
		i.exempt,
		mustSign(i.release, i.memberRoleIds),
		i.signed,
		kinds[i.kind](),
		i.screeningOn,
		i.greenOn,
		i.release.admissionMode === 'auto',
		i.release.sessionRequired,
		i.sessionLive,
		statuses[i.status]()
	);
	if (v.is_Allowed) return 'allowed';
	if (v.is_NeedsSignature) return 'needs_signature';
	if (v.is_NeedsApproval) return 'needs_approval';
	if (v.is_NeedsAdmission) return 'needs_admission';
	if (v.is_SessionNotLive) return 'session_not_live';
	return 'declined';
}

/** A line to tell a guest why they are not in yet. */
export const VERDICT_MESSAGE: Record<Exclude<AccessVerdict, 'allowed'>, string> = {
	needs_signature: 'You need to sign the release before you can join this room.',
	needs_approval: 'A host has to approve you first. You can wait in the screening room.',
	needs_admission: 'A host will let you on when the show is ready.',
	session_not_live: 'This room opens when a host starts the session.',
	declined: 'A host has turned you away from this session.',
};
