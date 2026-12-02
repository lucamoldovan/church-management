# Casa Painii Music Prep agent

This is the local ProPresenter-side worker. It runs on the Mac mini that owns the ProPresenter MP3 files. The Debian server never mounts or edits the Mac's filesystem.

## Responsibilities

- Scans only the configured ProPresenter Media/Assets folder for MP3 files.
- Reports file metadata and SHA-256 hashes to Casa Painii.
- Protects the original master only after a production operator requests it in the dashboard.
- Renders previews locally from the protected original master.
- Uploads only the preview MP3 so staff can listen in the dashboard.
- Re-checks the current asset hash and performs the transactional replacement locally after explicit approval.
- Reports job completion or failure to the server.

The agent never accepts arbitrary paths or shell commands from the server. A job references an asset ID already discovered under the configured media folder.

## Install

From this directory on the ProPresenter Mac mini:

```bash
chmod +x bootstrap.sh install-launch-agent.sh
./bootstrap.sh
```

Generate a pairing code in Casa Painii > Music Prep > Connect Mac mini. Then pair:

```bash
.venv/bin/python agent.py pair \
  --server-url http://192.168.0.67:8787 \
  --code 000000000000 \
  --device-name "ProPresenter Mac mini" \
  --assets-root "$HOME/Desktop/ProPresenter/Media/Assets"
```

Replace the example pairing code with the one displayed by the dashboard. Pairing codes expire after ten minutes and can only be used once.

Install automatic startup:

```bash
./install-launch-agent.sh
```

The LaunchAgent starts after the ProPresenter macOS user logs in and restarts the worker if it exits. Logs are written to:

`~/Library/Application Support/CasaPainiiMusicAgent/logs/`

## Safety model

1. A production operator registers an MP3 in the dashboard.
2. The operator explicitly requests **Protect original master**. The agent validates the MP3 and creates an immutable master under `~/Library/Application Support/CasaPainiiMusicPrep/Masters/`.
3. A production operator confirms the original key. Automatic key detection remains a suggestion and is not silently trusted.
4. The dashboard creates a preview job for a Planning Center song and target key.
5. The agent renders from the protected master and uploads the preview.
6. A production operator listens and approves.
7. The agent verifies that the current ProPresenter file still matches the expected hash, creates a recovery copy and atomically replaces the MP3.
8. The dashboard records the completion.

The original master is never overwritten. The current ProPresenter file is never replaced if its hash has changed unexpectedly.

ProPresenter can cache audio already loaded into memory. After replacement, verify playback in ProPresenter; a media reload or restart may be required.

## Network

The agent initiates all connections to the Casa Painii server. No inbound port or SSH access to the Mac mini is required. HTTPS is preferred; the existing private-LAN HTTP setup can be used only on the trusted church network.
