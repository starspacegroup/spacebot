/**
 * Whether a log entry's target is a person. Targets can also be channels, roles or messages,
 * and only a person's id may be looked up as a member.
 */
export function targetIsMember(log: {
	event_type?: string | null;
	event_category?: string | null;
	target_id?: string | null;
}): boolean {
	if (!log.target_id || !/^\d{17,20}$/.test(String(log.target_id))) return false;
	return /^MEMBER_/.test(log.event_type ?? '') || log.event_category === 'moderation';
}
