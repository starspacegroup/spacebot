// Who may moderate whom, proved, compiled to JS for src/lib/server/moderation-gate.ts.
// Pure: the TS wrapper reads roles and owner from Discord and passes plain values in.
// "Top" is the position of a member's highest role (0 when they have only @everyone).

module ModerationGateCore {
  datatype Verdict = Allowed | TargetIsOwner | MissingPermission | NotAboveTarget

  // `bypass` is a platform superadmin acting from the dashboard. They skip the permission and
  // rank checks, but nobody ever acts on the server owner.
  function Decide(bypass: bool, modIsOwner: bool, hasPermission: bool,
                  modTop: int, targetTop: int, targetIsOwner: bool): Verdict
  {
    if targetIsOwner then TargetIsOwner
    else if bypass then Allowed
    else if !hasPermission then MissingPermission
    else if modIsOwner then Allowed
    else if modTop > targetTop then Allowed
    else NotAboveTarget
  }

  // ---- Proofs ----

  lemma OwnerIsNeverATarget(bypass: bool, modIsOwner: bool, perm: bool, m: int, t: int)
    ensures Decide(bypass, modIsOwner, perm, m, t, true) == TargetIsOwner
  {}

  lemma NoPermissionNoAction(modIsOwner: bool, m: int, t: int, targetIsOwner: bool)
    ensures Decide(false, modIsOwner, false, m, t, targetIsOwner) != Allowed
  {}

  lemma EqualOrLowerRankIsRefused(perm: bool, m: int, t: int)
    requires m <= t
    ensures Decide(false, false, perm, m, t, false) != Allowed
  {}

  lemma AllowedMeansAuthorised(bypass: bool, modIsOwner: bool, perm: bool, m: int, t: int, targetIsOwner: bool)
    ensures Decide(bypass, modIsOwner, perm, m, t, targetIsOwner) == Allowed ==>
      !targetIsOwner && (bypass || (perm && (modIsOwner || m > t)))
  {}

  lemma HigherRankWithPermissionIsAllowed(m: int, t: int)
    requires m > t
    ensures Decide(false, false, true, m, t, false) == Allowed
  {}
}
