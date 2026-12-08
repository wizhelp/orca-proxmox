// The command guard's rules: the defaults, and the text a person edits in Settings. Pure.
//
// One rule per line, `name: expression`, or `name [nodes]: expression` for a rule that only
// applies on a Proxmox node. The expression is a JavaScript regular expression tested on each
// command an agent runs, written as its words joined by single spaces once quotes, sudo, env,
// paths and `bash -c` are taken off: `qm destroy 101 --purge`. A group named `running` holds a
// VMID: the rule then applies unless the plugin knows that guest is not running.

export type GuardRule = {
  name: string
  pattern: RegExp
  /** Only when the command runs on (or is sent to) a Proxmox node, not a guest. */
  nodesOnly: boolean
}

export type ParsedRules = {
  rules: GuardRule[]
  /** Lines that are not a rule, with why; logged, never shown to agents. */
  problems: string[]
}

/** The default rules, exactly as the `commandGuardRules` setting's default in orca-plugin.json. */
export const DEFAULT_RULES_TEXT = [
  '# One rule per line: "name: regular expression", tested on each command after sudo, env, paths,',
  '# quotes and "bash -c" are taken off (e.g. "qm destroy 101 --purge"). "[nodes]" after the name:',
  '# only on a Proxmox node. A group named "running" holds a VMID: the rule applies unless that',
  '# guest is known to be stopped. Put # before a rule to turn it off. Empty this field, or run',
  '# "Proxmox: Reset the command guard rules", to get the defaults back.',
  'guest-destroy: ^(qm|pct) destroy\\b',
  'guest-stop: ^(qm|pct) (stop|shutdown|reboot|reset|suspend)\\b(.*? (?<running>\\d+)\\b)?',
  'guest-delete-option: ^(qm|pct) set\\b.* --?delete\\b',
  'guest-unlink-disk: ^qm (disk )?unlink\\b',
  'guest-restore-over: ^(qmrestore|pct restore)\\b.* --force\\b',
  'storage-free: ^pvesm (free|remove)\\b',
  'backup-remove: ^(rm|unlink|shred)\\b.* \\S*vzdump-(qemu|lxc|openvz)-',
  'backup-forget: ^proxmox-backup-client (forget|prune|snapshot forget)\\b',
  'zfs-destroy: ^zfs destroy\\b',
  'zpool-destroy: ^zpool (destroy|labelclear)\\b',
  'lvm-remove: ^(lvm )?(lvremove|vgremove|pvremove)\\b',
  'wipefs: ^wipefs\\b.* (-[a-zA-Z]*[ao][a-zA-Z]*|--all|--offset)\\b',
  'mkfs-device: ^(mkfs(\\.\\S+)?|mke2fs|mkswap|mkdosfs|mkntfs)\\b.* /dev/\\S',
  'dd-device: ^dd\\b.* of=/dev/(sd|hd|vd|xvd|nvme|mmcblk|zd|dm-|md|mapper/|disk/|pve/|rbd|zvol/)',
  'pve-config-remove: ^(rm|shred|unlink|truncate)\\b.* /(etc/pve|var/lib/pve-cluster)(/|\\s|$)',
  'store-remove: ^rm\\b(?=.* (-\\w*[rR]\\w*|--recursive)( |$)).* /(var/lib/vz|mnt/datastore|mnt/pve|var/lib/proxmox-backup|etc/proxmox-backup)(/|\\s|$)',
  'node-power [nodes]: ^(reboot|poweroff|halt|shutdown)\\b|^systemctl\\b.* (reboot|poweroff|halt|kexec|soft-reboot)\\b|^(init|telinit) [06]$',
  'cluster-node: ^pvecm (delnode|expected)\\b',
  'ceph-destroy: ^(pveceph (pool|osd|mon|mgr|mds|fs) (destroy|delete)|ceph osd (purge|destroy|rm)|ceph (osd )?pool (delete|rm))\\b',
  'pbs-datastore-remove: ^proxmox-backup-manager datastore (remove|delete|rm)\\b',
  'api-delete: ^pvesh delete\\b',
  'api-power: ^pvesh (create|set) \\S*/nodes/[^/ ]+/((qemu|lxc)/(?<running>\\d+)/status/(stop|shutdown|reboot|reset|suspend)|status( |$))',
  'http-delete: ^(curl\\b(?=.* (-X ?|--request[ =]?)(DELETE|delete)\\b)|wget\\b(?=.* --method[ =]?(DELETE|delete)\\b)|https?\\b(?=.* (DELETE|delete) ))(?=.*:(8006|8007|8443)\\b)',
  'http-power: ^curl\\b(?=.*:(8006|8443)\\b).*/(qemu|lxc)/(?<running>\\d+)/status/(stop|shutdown|reboot|reset|suspend)\\b'
].join('\n')

const RULE_LINE = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(\s*\[nodes\])?\s*:\s*(.+)$/

/** Reads the setting's text; an empty field means the defaults (only comments: no rules). */
export function parseRules(text: string | undefined): ParsedRules {
  const source = typeof text === 'string' && text.trim() ? text : DEFAULT_RULES_TEXT
  const rules: GuardRule[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  source.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const m = RULE_LINE.exec(line)
    if (!m) {
      problems.push(`line ${index + 1}: not "name: expression"`)
      return
    }
    const name = m[1]
    if (seen.has(name)) {
      problems.push(`line ${index + 1}: rule "${name}" is named twice; the first one counts`)
      return
    }
    try {
      rules.push({ name, pattern: new RegExp(m[3].trim()), nodesOnly: !!m[2] })
      seen.add(name)
    } catch (error) {
      problems.push(`line ${index + 1}: rule "${name}" is not a valid regular expression (${error instanceof Error ? error.message : String(error)})`)
    }
  })
  return { rules, problems }
}
