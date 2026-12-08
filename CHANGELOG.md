# Changelog

Releases are tagged `vX.Y.Z`. Earlier releases are summarised in the Status table of
[docs/ROADMAP.md](docs/ROADMAP.md).

## Unreleased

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
