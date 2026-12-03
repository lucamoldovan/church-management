#!/usr/bin/env python3
"""Casa Painii local Music Prep agent for the ProPresenter Mac mini."""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import soundfile as sf

from audio_engine import (
    asset_id,
    create_master,
    expected_asset_hash,
    master_status,
    recover_pending_transaction,
    render_transposed,
    replace_asset_transaction,
    sha256_file,
    validate_audio,
)

VERSION = "0.1.0"
APP_ROOT = Path.home() / "Library" / "Application Support" / "CasaPainiiMusicAgent"
CONFIG_PATH = APP_ROOT / "config.json"
JOBS_ROOT = APP_ROOT / "jobs"
DEFAULT_ASSETS_ROOT = Path.home() / "Desktop" / "ProPresenter" / "Media" / "Assets"


def ensure_app_dirs() -> None:
    APP_ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    JOBS_ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        APP_ROOT.chmod(0o700)
        JOBS_ROOT.chmod(0o700)
    except OSError:
        pass


def save_config(config: dict[str, Any]) -> None:
    ensure_app_dirs()
    temporary = CONFIG_PATH.with_suffix(".tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(config, stream, indent=2)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.chmod(0o600)
    os.replace(temporary, CONFIG_PATH)


def load_config() -> dict[str, Any]:
    try:
        value = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(value, dict) and value.get("serverUrl") and value.get("deviceToken"):
            return value
    except (OSError, ValueError):
        pass
    raise RuntimeError("The Music Prep agent is not paired. Run the pair command first.")


def api_request(config: dict[str, Any], path: str, payload: dict[str, Any] | None = None,
                method: str = "POST", binary: bytes | None = None,
                content_type: str = "application/json") -> Any:
    url = config["serverUrl"].rstrip("/") + path
    headers = {"Accept": "application/json", "User-Agent": "CasaPainiiMusicAgent/" + VERSION}
    if config.get("deviceToken"):
        headers["Authorization"] = "Bearer " + config["deviceToken"]
    data = binary
    if binary is not None:
        headers["Content-Type"] = content_type
    elif payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read()
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        try:
            message = json.loads(detail).get("error", detail)
        except ValueError:
            message = detail
        raise RuntimeError(f"Casa Painii server returned HTTP {error.code}: {message}") from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise RuntimeError(f"Could not reach Casa Painii server: {error}") from error


def pair(args: argparse.Namespace) -> None:
    server_url = args.server_url.rstrip("/")
    if not server_url.startswith(("http://", "https://")):
        raise RuntimeError("Server URL must begin with http:// or https://.")
    request = urllib.request.Request(
        server_url + "/api/v1/music-agent/pair",
        data=json.dumps({
            "code": args.code,
            "deviceName": args.device_name,
            "platform": "macOS",
            "version": VERSION,
        }).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            result = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Pairing failed: {error.read().decode('utf-8', errors='replace')}") from error
    config = {
        "serverUrl": server_url,
        "deviceId": result["deviceId"],
        "deviceToken": result["deviceToken"],
        "deviceName": args.device_name,
        "assetsRoot": str(Path(args.assets_root).expanduser().resolve()),
        "assets": {},
    }
    save_config(config)
    print("Paired successfully. Device credentials are stored in macOS Application Support.")
    print("Next, install the LaunchAgent to start Music Prep automatically after login.")


def scan_assets(config: dict[str, Any]) -> list[dict[str, Any]]:
    root = Path(config["assetsRoot"]).expanduser().resolve()
    if not root.is_dir():
        raise RuntimeError(f"Configured ProPresenter assets folder does not exist: {root}")
    known: dict[str, str] = {}
    discovered: list[dict[str, Any]] = []
    for path in sorted(root.rglob("*"), key=lambda item: str(item).casefold()):
        if path.suffix.lower() != ".mp3" or path.is_symlink() or not path.is_file():
            continue
        try:
            info = sf.info(str(path))
            if info.frames < 1 or info.channels not in (1, 2) or info.duration <= 0 or info.duration > 3600:
                continue
            key = asset_id(path)
            known[key] = str(path.resolve())
            master, manifest = master_status(path)
            integrity_ok = True
            if master.exists():
                try:
                    if not manifest:
                        integrity_ok = False
                    else:
                        recovery_message = recover_pending_transaction(path, manifest)
                        integrity_ok = not (recovery_message and "needs attention" in recovery_message)
                        integrity_ok = integrity_ok and sha256_file(path) == expected_asset_hash(manifest)
                except (OSError, ValueError, KeyError):
                    integrity_ok = False
            discovered.append({
                "agentAssetId": key,
                "displayName": path.name,
                "fileSha256": sha256_file(path),
                "sizeBytes": path.stat().st_size,
                "durationSeconds": float(info.duration),
                "sampleRate": int(info.samplerate),
                "channels": int(info.channels),
                "masterReady": bool(manifest),
                "assetIntegrityOk": integrity_ok,
            })
        except (OSError, RuntimeError, ValueError):
            continue
    config["assets"] = known
    save_config(config)
    return discovered


def sync_assets(config: dict[str, Any]) -> None:
    assets = scan_assets(config)
    api_request(config, "/api/v1/music-agent/assets/sync", {"assets": assets})
    print(f"Discovered and synchronized {len(assets)} MP3 asset(s).")


def local_asset(config: dict[str, Any], agent_asset_id: str) -> Path:
    raw = config.get("assets", {}).get(agent_asset_id)
    if not raw:
        sync_assets(config)
        raw = config.get("assets", {}).get(agent_asset_id)
    if not raw:
        raise RuntimeError("The requested ProPresenter asset is no longer in the configured media folder.")
    path = Path(raw)
    if path.is_symlink() or not path.is_file() or path.suffix.lower() != ".mp3":
        raise RuntimeError("The registered ProPresenter MP3 is missing or unsafe.")
    return path


def verify_master_and_current_file(path: Path) -> tuple[Path, dict[str, Any]]:
    master, manifest = master_status(path)
    if not manifest:
        raise RuntimeError("No verified original master exists. Use Protect original master in the dashboard first.")
    warning = recover_pending_transaction(path, manifest)
    if warning and "needs attention" in warning:
        raise RuntimeError(warning)
    if sha256_file(path) != expected_asset_hash(manifest):
        raise RuntimeError("The ProPresenter MP3 changed outside Music Prep. Replacement was stopped; inspect the file first.")
    return master, manifest


def render_job(path: Path, job: dict[str, Any], cache_path: Path) -> Path:
    master, _manifest = verify_master_and_current_file(path)
    semitones = job.get("semitones")
    if isinstance(semitones, bool) or not isinstance(semitones, int) or not -12 <= semitones <= 12:
        raise RuntimeError("The server supplied an invalid pitch-shift interval.")
    cache_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix="casa-painii-job-") as work:
        if semitones == 0:
            output = Path(work) / "validated-output.mp3"
            shutil.copy2(master, output)
            validate_audio(output)
        else:
            output = render_transposed(master, semitones, Path(work))
        shutil.copy2(output, cache_path)
    validate_audio(cache_path)
    return cache_path


def process_job(config: dict[str, Any], job: dict[str, Any]) -> None:
    job_id = str(job["id"])
    cache_path = JOBS_ROOT / (job_id + ".mp3")
    phase = job.get("phase")
    try:
        path = local_asset(config, str(job["agentAssetId"]))
        if phase == "protect_master":
            _existing_master, manifest = master_status(path)
            if manifest:
                verify_master_and_current_file(path)
            else:
                create_master(path)
            api_request(config, f"/api/v1/music-agent/jobs/{job_id}/complete", {})
            sync_assets(config)
            print(f"Protected original master: {path.name}")
            return

        if phase == "preview":
            rendered = render_job(path, job, cache_path)
            api_request(
                config,
                f"/api/v1/music-agent/jobs/{job_id}/preview",
                binary=rendered.read_bytes(),
                content_type="audio/mpeg",
            )
            print(f"Preview ready for approval: {path.name}")
            return

        if phase == "replace":
            expected_preview_hash = job.get("previewSha256")
            if not isinstance(expected_preview_hash, str) or len(expected_preview_hash) != 64:
                raise RuntimeError("The approved preview hash is missing. Create a fresh preview before replacing the asset.")
            if not cache_path.is_file():
                raise RuntimeError("The locally approved preview is missing. No replacement was made; create a fresh preview.")
            if sha256_file(cache_path) != expected_preview_hash:
                raise RuntimeError("The local preview differs from the preview approved in the dashboard. No replacement was made.")
            validate_audio(cache_path)
            _master, manifest = verify_master_and_current_file(path)
            current_hash = sha256_file(path)
            if current_hash == expected_preview_hash:
                # The previous run may have completed the atomic swap but lost its server acknowledgement.
                output_hash = current_hash
            else:
                output_hash, _backup = replace_asset_transaction(cache_path, path, manifest)
            if output_hash != expected_preview_hash:
                raise RuntimeError("The replaced MP3 does not match the preview approved in the dashboard.") 
            api_request(config, f"/api/v1/music-agent/jobs/{job_id}/complete", {"outputSha256": output_hash})
            try:
                cache_path.unlink()
            except OSError:
                pass
            sync_assets(config)
            print(f"Replaced ProPresenter asset and verified hash: {path.name}")
            return

        raise RuntimeError(f"Unsupported Music Prep job phase: {phase}")
    except Exception as error:
        try:
            api_request(config, f"/api/v1/music-agent/jobs/{job_id}/fail", {"error": str(error)[:1000]})
        except Exception as report_error:
            print(f"Could not report job failure: {report_error}", file=sys.stderr)
        raise


def run_forever() -> None:
    config = load_config()
    last_heartbeat = 0.0
    last_scan = 0.0
    print(f"Casa Painii Music Agent running as {config.get('deviceName', config['deviceId'])}.")
    while True:
        now = time.monotonic()
        try:
            if now - last_heartbeat >= 15:
                api_request(config, "/api/v1/music-agent/heartbeat", {"version": VERSION})
                last_heartbeat = now
            if now - last_scan >= 60:
                sync_assets(config)
                last_scan = now
            result = api_request(config, "/api/v1/music-agent/jobs/claim", {})
            job = result.get("job")
            if job:
                process_job(config, job)
                continue
        except KeyboardInterrupt:
            print("Music Prep agent stopped.")
            return
        except Exception as error:
            print(f"Music Prep agent: {error}", file=sys.stderr)
        time.sleep(5)


def main() -> None:
    parser = argparse.ArgumentParser(description="Casa Painii ProPresenter Music Prep agent")
    commands = parser.add_subparsers(dest="command", required=True)
    pair_parser = commands.add_parser("pair", help="Pair this Mac mini with Casa Painii")
    pair_parser.add_argument("--server-url", required=True)
    pair_parser.add_argument("--code", required=True)
    pair_parser.add_argument("--device-name", default="ProPresenter Mac mini")
    pair_parser.add_argument("--assets-root", default=str(DEFAULT_ASSETS_ROOT))
    commands.add_parser("run", help="Run the background Music Prep agent")
    commands.add_parser("scan", help="Scan and synchronize registered ProPresenter media")
    args = parser.parse_args()
    if args.command == "pair":
        pair(args)
    elif args.command == "scan":
        config = load_config()
        sync_assets(config)
    else:
        run_forever()


if __name__ == "__main__":
    main()
