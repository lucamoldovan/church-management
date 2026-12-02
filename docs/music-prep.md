# Casa Painii Music Prep

Music Prep is a same-origin module in the existing Casa Painii dashboard. It does not run a second web server and does not give the Debian server filesystem access to the ProPresenter Mac mini.

## Components

- **Dashboard:** Music Prep page for Mac mini pairing, discovered MP3 registration, original-key confirmation, Sunday service/song selection, preview listening and replacement approval.
- **Casa Painii API:** Fastify routes for agent pairing, heartbeat, asset inventory, job queue, preview upload/streaming, approvals and audit events.
- **Mac mini agent:** Python background worker. It initiates all connections to the server and performs every local audio operation.
- **Audio engine:** Vendored from the hardened `web/white-navy-music-prep` branch of `lucamoldovan/intro-transpose`. Original masters and replacement backups stay on the Mac mini.

## Planning Center key source

During Services sync, rundown items are requested with `include=song,arrangement,key`. The selected Planning Center arrangement key is imported from its `Key` resource (`starting_key` and `starting_minor`) and exposed as `songKey` / `songKeyMinor` in the service workspace.

Music Prep uses that key as the default target key for the selected song. It does **not** assume that the intro MP3 is already in that key: the original asset key is confirmed separately. If Planning Center has no key selected for the service item, staff choose the target key manually.

Planning Center remains read-only. Casa Painii does not write keys or service changes back to Planning Center.

## Server deployment

The Music Prep API and dashboard are built with the normal project commands:

```bash
npm install
npm run build
npm test
```

The schema migrates from the existing version 10 installation to version 14 automatically. The migration is additive: it creates Music Prep tables, adds nullable song-key columns, and adds immutable song-title snapshots to Music Prep jobs. It does not recreate operators, services, Planning Center people, teams, NDI devices, media assets or playlists. Preview files are stored in a private `music-previews` directory beside the configured `VEYRA_DATABASE_PATH`; set `MUSIC_PREVIEW_DIRECTORY` explicitly if the deployment uses a custom state layout.

The Mac mini agent requires an authenticated device credential. Pairing codes are 12 digits, expire after ten minutes and can be used once. Agent tokens are stored as hashes in SQLite and can be revoked from Music Prep.

## Mac mini installation

Copy or clone the `music-agent/` directory onto the ProPresenter Mac mini, then:

```bash
cd music-agent
chmod +x bootstrap.sh install-launch-agent.sh
./bootstrap.sh
```

Generate a pairing code in Casa Painii > Music Prep > Connect Mac mini, then pair the Mac:

```bash
.venv/bin/python agent.py pair \
  --server-url http://192.168.0.67:8787 \
  --code YOUR_12_DIGIT_CODE \
  --device-name "ProPresenter Mac mini" \
  --assets-root "$HOME/Desktop/ProPresenter/Media/Assets"
```

Install automatic startup:

```bash
./install-launch-agent.sh
```

The LaunchAgent runs after the ProPresenter macOS user logs in. No Terminal window needs to stay open. See [music-agent/README.md](../music-agent/README.md) for troubleshooting and logs.

## Safety workflow

1. The agent scans MP3 files in the configured ProPresenter assets directory and reports metadata and hashes. The server stores asset IDs and metadata, not local file paths.
2. A production operator registers an asset.
3. The operator explicitly requests protection of the original master. The master is created and verified locally.
4. The operator confirms the original key. Key detection may be used as a suggestion later; it is never silently treated as confirmation.
5. The operator selects a Planning Center service song and target key. The Planning Center arrangement key is preselected when available.
6. The Mac mini renders a preview from the protected master and uploads only that preview.
7. A production operator listens in the dashboard and explicitly approves it.
8. The agent verifies that the local cached preview still matches the exact SHA-256 hash that was approved, rechecks the current ProPresenter file hash, creates a recovery copy and performs the transactional replacement.
9. The agent reports the final hash and the server records the job event.

The agent never accepts an arbitrary file path or shell command from the server. It resolves job asset IDs only against its own discovered inventory. A stale or changed ProPresenter MP3 causes the job to stop rather than overwrite unexpected content. The agent reports whether the live asset still matches its protected-master history, so the dashboard can block new jobs when that integrity check fails.

## First live test

Do not start with the actual Sunday intro. Register a disposable test MP3 in the same ProPresenter Media/Assets directory, protect its master, create a preview, listen to it, approve it and verify that the local backup and manifest were created. Then verify ProPresenter playback; ProPresenter may need to reload media already cached in memory.

Use HTTPS whenever practical. If the existing private-LAN HTTP mode is used, keep the server and Mac mini on the trusted church LAN because the agent bearer token travels over that connection.


## Existing-installation upgrade (Debian)

Use the in-place upgrade script from a checked-out copy of this branch. It requires the existing `.env` and database file, builds a release in a separate staging directory, stops the service only for the backup/swap, archives `/var/lib/church-operations` plus the existing `.env`, and keeps the previous application directory. It does not run first-time setup or create a new production database. The script checks the existing database path and integrity before swapping code. After startup it verifies the migrated schema and health endpoint. If startup or verification fails, it restores both the previous application and the matching database/state backup.

Run it from the repository checkout:

```bash
sudo bash deploy/upgrade-in-place.sh
```

The script expects `VEYRA_DATABASE_PATH` in the existing `/opt/church-operations/.env` to be an absolute path inside `/var/lib/church-operations`. Keep the generated backup and previous release until the upgraded service has been verified. Do not restore only old application code after schema migration: the previous app cannot understand the newer schema.
