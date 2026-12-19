# Sync exclusions

This fork adds per-device, gitignore-style rules for Google Drive synchronization.
In plugin settings, open **Sync exclusion rules** and select **Edit rules**.
The editor saves `google-drive-sync.ignore` at the vault root. You can also
create or edit that file directly. Rules are loaded before each sync.

For example:

```gitignore
# Skip all MP4 files
*.mp4
# Skip a folder at the vault root
/Archives/
# Keep a specific file when its parent is not excluded
!important.mp4
```

Rules are case-sensitive and use gitignore-style comments, wildcards, directory
patterns, and negation. As with gitignore, a file cannot be re-included if its
parent directory remains excluded.

Matched paths are skipped during upload and download and protected from sync
deletion. Existing local and remote copies are not removed by an exclusion.
Queued operations for excluded paths are discarded. Ancestor folders containing
excluded paths are protected from recursive deletion.

The rule file itself is never transferred, so configure each device separately.
The current plugin directory, the original plugin directory, and the community
plugin list are also kept local to protect plugin state and credentials.

Changing rules causes a rescan on the next sync. Review the resulting sync plan
before confirming it, especially when removing an exclusion.
