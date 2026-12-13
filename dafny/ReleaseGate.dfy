// Who may be in a release room, proved, compiled to JS for src/lib/server/release-gate.ts.
// Pure: the TS wrapper reads signatures, roles, sessions and stage status from the database and Discord
// and passes plain values in. Times are Unix seconds; 0 means "not set".

module ReleaseGateCore {
  datatype Kind = Screening | Green | Main
  datatype Status = NoStatus | Waiting | Approved | Admitted | Declined
  datatype Verdict = Allowed | NeedsSignature | NeedsApproval | NeedsAdmission | SessionNotLive | WasDeclined

  // A signature counts only while it is active, unexpired and current for the release's rules.
  //  - needsCurrentVersion: the signature must be for the newest text.
  //  - periodSeconds: it lapses that long after it was signed (0 = never lapses by age).
  //  - everySession: while a session is live it must have been signed since the session began.
  function SignatureValid(active: bool, now: int, expiresAt: int, signedVersion: int, latestVersion: int,
                          needsCurrentVersion: bool, signedAt: int, periodSeconds: int,
                          everySession: bool, sessionStart: int): bool
  {
    active
    && (expiresAt == 0 || now < expiresAt)
    && (!needsCurrentVersion || signedVersion == latestVersion)
    && (periodSeconds == 0 || now < signedAt + periodSeconds)
    && (!everySession || sessionStart == 0 || signedAt >= sessionStart)
  }

  // May this member be in this room right now?
  //  gateOn      the feature and this release are both switched on.
  //  exempt      a host or staff member who skips signing and the waiting rooms.
  //  mustSign    this member falls under the release's "who must sign" rule.
  //  signed      SignatureValid for this member.
  //  screeningOn / greenOn   the release has those waiting rooms.
  //  admissionAuto           admission to the main room needs no host (a cleared guest just walks in).
  //  sessionRequired / sessionLive   the main room is only open during a live session.
  function Decide(gateOn: bool, exempt: bool, mustSign: bool, signed: bool, kind: Kind,
                  screeningOn: bool, greenOn: bool, admissionAuto: bool,
                  sessionRequired: bool, sessionLive: bool, status: Status): Verdict
  {
    if !gateOn || exempt || !mustSign then Allowed
    else if status == Declined then WasDeclined
    else if !signed then NeedsSignature
    else match kind
      case Screening => Allowed
      case Green =>
        if screeningOn && (status == NoStatus || status == Waiting) then NeedsApproval else Allowed
      case Main =>
        if sessionRequired && !sessionLive then SessionNotLive
        else if screeningOn && (status == NoStatus || status == Waiting) then NeedsApproval
        else if (screeningOn || greenOn) && !admissionAuto && status != Admitted then NeedsAdmission
        else Allowed
  }

  // ---- Proofs ----

  lemma SwitchedOffNeverBlocks(exempt: bool, mustSign: bool, signed: bool, kind: Kind, s: bool, g: bool,
                               a: bool, sr: bool, sl: bool, st: Status)
    ensures Decide(false, exempt, mustSign, signed, kind, s, g, a, sr, sl, st) == Allowed
  {}

  lemma HostsAndStaffAlwaysPass(mustSign: bool, signed: bool, kind: Kind, s: bool, g: bool, a: bool,
                                sr: bool, sl: bool, st: Status)
    ensures Decide(true, true, mustSign, signed, kind, s, g, a, sr, sl, st) == Allowed
  {}

  lemma NoSignatureNoEntry(kind: Kind, s: bool, g: bool, a: bool, sr: bool, sl: bool, st: Status)
    ensures Decide(true, false, true, false, kind, s, g, a, sr, sl, st) != Allowed
  {}

  lemma DeclinedIsNeverAllowed(signed: bool, kind: Kind, s: bool, g: bool, a: bool, sr: bool, sl: bool)
    ensures Decide(true, false, true, signed, kind, s, g, a, sr, sl, Declined) == WasDeclined
  {}

  // The main room: allowed means the member is cleared by every step the release has.
  lemma MainRoomAllowedMeansCleared(exempt: bool, mustSign: bool, signed: bool, s: bool, g: bool, a: bool,
                                    sr: bool, sl: bool, st: Status)
    ensures Decide(true, exempt, mustSign, signed, Main, s, g, a, sr, sl, st) == Allowed ==>
      exempt || !mustSign ||
      (signed && st != Declined
        && (!sr || sl)
        && (!s || (st != NoStatus && st != Waiting))
        && ((!(s || g) || a) || st == Admitted))
  {}

  lemma ScreeningRoomNeedsOnlyASignature(st: Status, s: bool, g: bool, a: bool, sr: bool, sl: bool)
    requires st != Declined
    ensures Decide(true, false, true, true, Screening, s, g, a, sr, sl, st) == Allowed
  {}

  lemma ClosedSessionKeepsMainShut(st: Status, s: bool, g: bool, a: bool)
    ensures Decide(true, false, true, true, Main, s, g, a, true, false, st) ==
            (if st == Declined then WasDeclined else SessionNotLive)
  {}

  lemma AdmittedGuestWithValidSignatureEntersMain(s: bool, g: bool, a: bool, sr: bool, sl: bool)
    requires !sr || sl
    ensures Decide(true, false, true, true, Main, s, g, a, sr, sl, Admitted) == Allowed
  {}

  // Signatures
  lemma RevokedOrInactiveNeverCounts(now: int, e: int, sv: int, lv: int, nc: bool, sa: int, p: int, es: bool, ss: int)
    ensures !SignatureValid(false, now, e, sv, lv, nc, sa, p, es, ss)
  {}

  lemma ExpiredNeverCounts(now: int, e: int, sv: int, lv: int, nc: bool, sa: int, p: int, es: bool, ss: int)
    requires e != 0 && now >= e
    ensures !SignatureValid(true, now, e, sv, lv, nc, sa, p, es, ss)
  {}

  lemma OldVersionNeverCountsWhenCurrentIsRequired(now: int, e: int, sv: int, lv: int, sa: int, p: int, es: bool, ss: int)
    requires sv != lv
    ensures !SignatureValid(true, now, e, sv, lv, true, sa, p, es, ss)
  {}

  lemma FreshCurrentSignatureCounts(now: int, sv: int, sa: int, ss: int)
    requires sa <= now && ss <= sa
    ensures SignatureValid(true, now, 0, sv, sv, true, sa, 0, true, ss)
  {}

  lemma LapsedPeriodNeverCounts(now: int, e: int, sv: int, lv: int, nc: bool, sa: int, p: int, es: bool, ss: int)
    requires p != 0 && now >= sa + p
    ensures !SignatureValid(true, now, e, sv, lv, nc, sa, p, es, ss)
  {}
}
