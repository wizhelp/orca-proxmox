# Changelog

Releases are tagged `vX.Y.Z`. Earlier releases are summarised in the Status table of
[docs/ROADMAP.md](docs/ROADMAP.md).

## 0.8.0

### Upgrading

- **Needs Orca 1.4.259 or newer** (`engines.orca`), for the automation, workspace and agent calls
  the new features use.
- **Orca asks you to approve the plugin again**: it now asks for `workspace:read` (find a
  workspace by name, list workspaces for alert agents), `agent:launch` (start an alert agent) and
  `automation:read` / `automation:write` (the daily report's one automation). Until you approve,
  those features notify once and do nothing; everything else works as before.
- **Off by default**: the command guard (`commandGuard`), alert agents (`alertAgent`) and the
  daily estate report (`dailyReport`). Nothing new runs or starts an agent until you turn it on.
- **On by default**: the estate file for agents (`estateFile`), `estate.md` and `estate.json` in
  the plugin's own folder on this machine. It holds no addresses, host names, URLs, paths, token
  ids or secrets; turn it off under Settings → Plugins → Proxmox and the files are removed. The
  new alerts *certificate expiring* and *cluster quorum lost* are on by default too, and mutable.

### Added

- **Command guard** (opt-in, off by default): `agent.tool.before` hook that refuses a shell
  command an agent in Orca is about to run when it would destroy or disrupt a Proxmox node or
  guest (`qm destroy`, `zfs destroy`, `rm -rf /etc/pve`, a node reboot, `pvesh delete`, an API
  `DELETE` …), on a node or guest the plugin knows or sent to one over `ssh`. Stops Claude Code;
  other agents are logged and notified. New settings `commandGuard`, `commandGuardMode` (block or
  warn only), `commandGuardEverywhere` and `commandGuardRules` (editable, with the palette command
  **Proxmox: Reset the command guard rules**). See [README](README.md#command-guard).
- **Certificates, subscriptions, quorum and datastore jobs**, read on the backup scan interval in
  the background with the existing read-only tokens: each PVE node's and PBS's certificate expiry
  (warning under 30 days, red under 7), each node's subscription (informational), each PVE
  cluster's quorum, and each PBS datastore's last verification, GC and prune run (PDM: from the
  task list). New alerts, on by default: `alertCertExpiring` (**Alert: certificate expiring**,
  under 7 days) and `alertQuorumLost` (**Alert: cluster quorum lost**). A call the token may not
  make is shown once and not asked again for 6 hours. See the README's *Certificates,
  subscriptions and quorum* for the endpoints and privileges.
- **Estate file and skill for bots and agents**, and an opt-in **daily estate report**: the
  background refresh writes the estate without addresses to `estate.md` and `estate.json`
  (versioned schema, `staleness`, problems first; mode 0600, atomic) in the plugin's own folder,
  on by default (`estateFile`, Settings → Plugins → Proxmox), with the palette command **Proxmox:
  Show where the estate file is** and the skill `skills/proxmox-estate/SKILL.md`. **Daily estate
  report** (`dailyReport`, off by default; `dailyReportTime`, `dailyReportAgent`,
  `dailyReportWorkspace`) keeps one Orca automation that has an agent write a short, read-only
  health summary; its runs show in Orca's Automations. Needs Orca 1.4.259 or newer
  (`engines.orca` raised for the `automation:*` capabilities) and asks for `workspace:read`,
  `automation:read` and `automation:write`, so Orca asks you to approve the plugin again. See
  [For bots and agents](README.md#for-bots-and-agents).
- **Alert agents (opt-in, off by default)**: when an alert of the chosen kinds fires (default
  *backup failed* and *disk almost full*), the plugin starts an agent (default `claude`) in a
  workspace you choose (Settings → Alert agents in the panel, or the palette command **Proxmox:
  Start alert agents in the focused workspace**). The agent gets the alert as fenced, untrusted
  data without addresses or secrets, the estate file to read when that is on and written (else a
  redacted estate summary), and the rule to investigate read-only and end with a short report
  (cause, impact, next step). At most one agent per alert
  key within the cooldown (default 6 h) and a daily cap (default 3), kept across restarts; every
  launch and skip is logged. New settings `alertAgent`, `alertAgentKinds`, `alertAgentWorkspace`,
  `alertAgentName`, `alertAgentCooldownHours`, `alertAgentDailyCap`. The plugin now asks for the
  `workspace:read` and `agent:launch` capabilities, so Orca asks to approve the update; on an Orca
  without `agent.launch`, or without that approval, the feature notifies once and does nothing.

## 0.7.0

### Upgrading

- **A token secret saved by the 0.1.0 pre-release** (installed from a build before the `v0.1.0`
  tag, which kept the secret unsealed) still is not trusted automatically. Before, the panel said
  *"No token secret is stored for this connection"* and logged a line on every refresh. Now it
  says *"Your token secret was saved by an older version of this plugin; enter it again."*, logs
  it once, and Settings shows the chip `secret from an older version`. Either enter the secret
  again (**Enter the secret** in the panel), or run the palette command **Proxmox: Use the token
  secret saved by an older version** (`proxmox.adoptLegacySecret`). The command keeps the saved
  secret only after it passes the same connection test as an import, then seals and binds it;
  otherwise it says why and changes nothing. See [SECURITY.md](SECURITY.md).
- **New alert settings**, all on by default, under Settings → Plugins → Proxmox:
  - `alertConnectionDown` (**Alert: connection down**): the connection itself (PDM, or a direct
    PVE or PBS) failed two refreshes in a row.
  - `alertBackOnline` (**Alert: back online**): that connection, or a remote that was alerted as
    unreachable, works again.
  - `alertDiskFull` (**Alert: disk almost full**): a guest disk, root disk, storage or datastore
    at 90 %, or full within 3 days at the recent rate. Once told, it stays quiet until use drops
    below 85 %.

  Turn off the ones you do not want; nothing else needs to change.

### Changed

- **Quiet, backed-off failures.** A failing refresh is logged when it starts or changes, and once
  when refreshes work again (`… works again, after failing for 12 min`), not on every tick. While
  the server is unreachable, times out or fails TLS, background refreshes back off to 30 s, 1, 2,
  5 and 10 min; they return to the normal interval when a refresh works, the configuration
  changes, or the panel is visible.
- **Readable network errors**: no route, host not answering, nothing listening on the port,
  name not resolving and dropped connections each get their own message and hint (naming the SSH
  tunnel where one is used), with the code kept at the end.
- **Token secret issues** are told apart: saved by the pre-release, key file missing, or sealed for
  other settings. Each has its own message, logged once.

### Development

- CI on GitHub Actions: types, typecheck, tests and manifest validation on macOS, Linux and
  Windows, with the orca CLI from a pinned Orca release.
- `npm run typecheck` works on a fresh checkout (it writes the plugin API types first), and `tsc`
  never emits `.js` files.
- `findSsh` builds the Windows `ssh.exe` path with Windows path rules on every OS, which fixes its
  test on macOS and Linux; behaviour on Windows is unchanged.
