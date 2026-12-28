# AGENTS.md

This is a StartOS service-package repository — it builds a `.s9pk` for StartOS.

Develop it inside a StartOS packaging workspace created by `start-cli s9pk init-workspace`,
which provides the packaging guide and agent context one level up. If you're reading this in a
bare clone with no workspace, the full guide is at <https://docs.start9.com/packaging>.

## Traps in this package

- Never patch slskd or rebuild its image. The additional terms in `LICENSE` forbid distributing a
  modified version under the name slskd; this package ships the unmodified upstream image.
- Keep `/mnt/volumes/<name>`, `/mnt/filebrowser` and `/mnt/nextexplorer` as the mount roots. Lidarr
  uses the same ones, and it imports from the paths slskd and Soularr report.
- Keep incomplete downloads on the same mount as the download folder. slskd renames a finished file
  into place, and a rename fails across mount points.
- Don't return `sdk.Daemons.dynamic` from `main`. It leaves the last result of a removed health check
  on the dashboard, so Sharing would still show a folder after the user stops sharing it.
- Soularr's config parser expands `$`. User text written into `config.ini` must exclude it
  (`folderPattern` and the file-type pattern do) or double it, as `main.ts` does for volume names.
