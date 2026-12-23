// Who may use which part of a server's dashboard. Pure: the TS wrapper reads Discord and the
// database, reduces them to booleans, and asks these functions. Compiled to JS for
// src/lib/server/feature-access.ts (see scripts/build-dafny.mjs).
//
// `full` means the member is a SpaceBot superadmin, the server owner, or holds Administrator or
// Manage Server. Those members keep every feature, except the three SENSITIVE ones (Release
// Rooms, contracts, signed-record downloads): those need `strong` = superadmin, owner or
// Administrator. Manage Server alone is not enough for them, because they carry names, IPs and
// signed text. A role grants only the feature it was picked for, plus the dashboard door. Nothing
// here can grant Settings or any other page: the only inputs are the role flags.

module FeatureAccessCore {
  function Full(superAdmin: bool, owner: bool, administrator: bool, manageGuild: bool): bool {
    superAdmin || owner || administrator || manageGuild
  }

  function MayLogs(full: bool, roleLogs: bool): bool { full || roleLogs }
  function MayAutomations(full: bool, roleAutomations: bool): bool { full || roleAutomations }
  function MayCommands(full: bool, roleCommands: bool): bool { full || roleCommands }

  // The sensitive features. `strong` is not `full`: Manage Server alone does not reach them.
  function Strong(superAdmin: bool, owner: bool, administrator: bool): bool {
    superAdmin || owner || administrator
  }
  function MayReleases(strong: bool, roleReleases: bool): bool { strong || roleReleases }
  function MayContracts(strong: bool, roleContracts: bool): bool { strong || roleContracts }
  function MayRecords(strong: bool, roleRecords: bool): bool { strong || roleRecords }

  // The dashboard door: any role that grants a feature also lets the member in.
  function MayDashboard(full: bool, roleDashboard: bool, roleLogs: bool, roleAutomations: bool,
                        roleCommands: bool, roleReleases: bool, roleContracts: bool,
                        roleRecords: bool): bool {
    full || roleDashboard || roleLogs || roleAutomations || roleCommands
         || roleReleases || roleContracts || roleRecords
  }

  // ---- Proofs ----

  lemma FullKeepsEverything(s: bool, o: bool, a: bool, m: bool, rd: bool, rl: bool, ra: bool,
                            rc: bool, rr: bool, rt: bool, rk: bool)
    requires Full(s, o, a, m)
    ensures MayLogs(true, rl) && MayAutomations(true, ra) && MayCommands(true, rc)
    ensures MayDashboard(true, rd, rl, ra, rc, rr, rt, rk)
  {}

  // Superadmin, owner and Administrator keep the sensitive features too, with no role at all.
  lemma StrongKeepsEverything(s: bool, o: bool, a: bool, m: bool)
    requires Strong(s, o, a)
    ensures Full(s, o, a, m)
    ensures MayReleases(true, false) && MayContracts(true, false) && MayRecords(true, false)
  {}

  // Manage Server by itself is full but not strong: it never reaches the sensitive features.
  lemma ManageServerAloneIsNotStrong()
    ensures Full(false, false, false, true)
    ensures !Strong(false, false, false)
    ensures !MayReleases(Strong(false, false, false), false)
    ensures !MayContracts(Strong(false, false, false), false)
    ensures !MayRecords(Strong(false, false, false), false)
  {}

  // Empty role lists grant nothing: without full access and without a role, every answer is no.
  lemma NoRolesNoAccess()
    ensures !MayLogs(false, false) && !MayAutomations(false, false) && !MayCommands(false, false)
    ensures !MayReleases(false, false) && !MayContracts(false, false) && !MayRecords(false, false)
    ensures !MayDashboard(false, false, false, false, false, false, false, false)
  {}

  // A role for one feature grants that feature and the door, and no other feature.
  lemma LogsRoleIsolated()
    ensures MayLogs(false, true) && MayDashboard(false, false, true, false, false, false, false, false)
    ensures !MayAutomations(false, false) && !MayCommands(false, false)
    ensures !MayReleases(false, false) && !MayContracts(false, false) && !MayRecords(false, false)
  {}
  lemma AutomationsRoleIsolated()
    ensures MayAutomations(false, true) && MayDashboard(false, false, false, true, false, false, false, false)
    ensures !MayLogs(false, false) && !MayCommands(false, false)
    ensures !MayReleases(false, false) && !MayContracts(false, false) && !MayRecords(false, false)
  {}
  lemma CommandsRoleIsolated()
    ensures MayCommands(false, true) && MayDashboard(false, false, false, false, true, false, false, false)
    ensures !MayLogs(false, false) && !MayAutomations(false, false)
    ensures !MayReleases(false, false) && !MayContracts(false, false) && !MayRecords(false, false)
  {}
  lemma ReleasesRoleIsolated()
    ensures MayReleases(false, true) && MayDashboard(false, false, false, false, false, true, false, false)
    ensures !MayContracts(false, false) && !MayRecords(false, false)
    ensures !MayLogs(false, false) && !MayAutomations(false, false) && !MayCommands(false, false)
  {}
  lemma ContractsRoleIsolated()
    ensures MayContracts(false, true) && MayDashboard(false, false, false, false, false, false, true, false)
    ensures !MayReleases(false, false) && !MayRecords(false, false)
    ensures !MayLogs(false, false) && !MayAutomations(false, false) && !MayCommands(false, false)
  {}
  // Managing releases or contracts does not by itself let a member download signed records.
  lemma RecordsRoleIsolated()
    ensures MayRecords(false, true) && MayDashboard(false, false, false, false, false, false, false, true)
    ensures !MayReleases(false, false) && !MayContracts(false, false)
    ensures !MayLogs(false, false) && !MayAutomations(false, false) && !MayCommands(false, false)
  {}

  // The door is open exactly when something else is: any feature implies the dashboard.
  lemma FeatureImpliesDashboard(full: bool, strong: bool, rd: bool, rl: bool, ra: bool, rc: bool,
                                rr: bool, rt: bool, rk: bool)
    requires strong ==> full
    ensures MayLogs(full, rl) ==> MayDashboard(full, rd, rl, ra, rc, rr, rt, rk)
    ensures MayAutomations(full, ra) ==> MayDashboard(full, rd, rl, ra, rc, rr, rt, rk)
    ensures MayCommands(full, rc) ==> MayDashboard(full, rd, rl, ra, rc, rr, rt, rk)
    ensures MayReleases(strong, rr) ==> MayDashboard(full, rd, rl, ra, rc, rr, rt, rk)
    ensures MayContracts(strong, rt) ==> MayDashboard(full, rd, rl, ra, rc, rr, rt, rk)
    ensures MayRecords(strong, rk) ==> MayDashboard(full, rd, rl, ra, rc, rr, rt, rk)
  {}

  // Adding a role never takes access away.
  lemma MoreRolesNeverRemoveAccess(full: bool, strong: bool, rl: bool, rr: bool, rt: bool, rk: bool,
                                   rl2: bool, rr2: bool, rt2: bool, rk2: bool)
    requires rl ==> rl2
    requires rr ==> rr2
    requires rt ==> rt2
    requires rk ==> rk2
    ensures MayLogs(full, rl) ==> MayLogs(full, rl2)
    ensures MayReleases(strong, rr) ==> MayReleases(strong, rr2)
    ensures MayContracts(strong, rt) ==> MayContracts(strong, rt2)
    ensures MayRecords(strong, rk) ==> MayRecords(strong, rk2)
  {}

  // Without full or strong access, a feature answer depends on its own role only.
  lemma FeatureDependsOnItsOwnRole(rl: bool, ra: bool, rc: bool, rr: bool, rt: bool, rk: bool)
    ensures MayLogs(false, rl) == rl
    ensures MayAutomations(false, ra) == ra
    ensures MayCommands(false, rc) == rc
    ensures MayReleases(false, rr) == rr
    ensures MayContracts(false, rt) == rt
    ensures MayRecords(false, rk) == rk
  {}
}
