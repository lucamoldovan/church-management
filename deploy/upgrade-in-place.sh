#!/usr/bin/env bash
set -Eeuo pipefail

# In-place Casa Painii upgrade. Keeps the existing SQLite database, state,
# secrets and .env. It never runs first-time setup or initializes a new DB.

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this script as root: sudo bash deploy/upgrade-in-place.sh" >&2
  exit 1
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
app_root="/opt/church-operations"
state_root="/var/lib/church-operations"
env_file="$app_root/.env"
backup_root="/var/backups/casa-painii"
unit="church-operations.service"
timestamp="$(date +%Y%m%d-%H%M%S)"
stage=""
old_app="$app_root.previous.$timestamp"
backup_file="$backup_root/casa-painii-$timestamp.tar.gz"
was_stopped=0
swapped=0

for command_name in awk curl tar npm node systemctl realpath install grep sleep cp mv rm mkdir chmod date mktemp; do
  command -v "$command_name" >/dev/null 2>&1 || { echo "Missing required command: $command_name" >&2; exit 1; }
done
[[ -d "$app_root" && -s "$env_file" ]] || { echo "Existing app or .env not found. This is an upgrade script, not a first-install script." >&2; exit 1; }
[[ -d "$state_root" ]] || { echo "Existing state directory $state_root is missing; refusing to initialize a replacement." >&2; exit 1; }
[[ -f "$repo_root/package.json" ]] || { echo "Repository package.json is missing." >&2; exit 1; }
[[ -f "$repo_root/deploy/church-operations.service" ]] || { echo "Server systemd unit is missing from this checkout." >&2; exit 1; }

read_env_value() {
  awk -v wanted="$1" '
    /^[[:space:]]*#/ { next }
    {
      line=$0
      separator=index(line,"=")
      if (!separator) next
      name=substr(line,1,separator-1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
      if (name != wanted) next
      value=substr(line,separator+1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
      if (value ~ /^".*"$/ || value ~ /^\047.*\047$/) value=substr(value,2,length(value)-2)
      print value
      exit
    }
  ' "$env_file"
}

database_path="$(read_env_value VEYRA_DATABASE_PATH)"
port="$(read_env_value CHURCH_PORT)"
[[ -n "$database_path" ]] || { echo "VEYRA_DATABASE_PATH is missing from the existing .env; refusing to guess the database location." >&2; exit 1; }
[[ "$database_path" == /* ]] || { echo "VEYRA_DATABASE_PATH must be an absolute path for this production upgrade: $database_path" >&2; exit 1; }
[[ -n "$port" ]] || port="8787"
[[ "$port" =~ ^[0-9]+$ ]] && (( port >= 1 && port <= 65535 )) || { echo "Invalid CHURCH_PORT: $port" >&2; exit 1; }
database_path="$(realpath -m "$database_path")"
case "$database_path" in "$state_root"/*) ;; *) echo "Database must remain inside $state_root; found $database_path" >&2; exit 1 ;; esac
[[ -s "$database_path" ]] || { echo "Existing database file is missing or empty: $database_path. No changes made." >&2; exit 1; }

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
(( node_major >= 22 )) || { echo "Node.js 22+ is required; found $(node --version)." >&2; exit 1; }

mkdir -p "$backup_root"
chmod 0700 "$backup_root"

cleanup() {
  status=$?
  if [[ -n "$stage" && -d "$stage" ]]; then rm -rf "$stage"; fi
  if (( status != 0 && was_stopped == 1 && swapped == 0 )); then
    systemctl start "$unit" >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

echo "[1/7] Building a separate release; production app and database remain untouched."
stage="$(mktemp -d /opt/church-operations.release.XXXXXX)"
tar --exclude=.git --exclude=node_modules --exclude=dist --exclude=.env -C "$repo_root" -cf - . | tar -C "$stage" -xf -
install -m 0600 "$env_file" "$stage/.env"
(
  cd "$stage"
  if [[ -f package-lock.json ]]; then
    npm ci --no-fund --no-audit
  else
    echo "No root package-lock.json in this repository; installing from workspace package manifests."
    npm install --no-fund --no-audit
  fi
  npm run build
  npm test
)

echo "[2/7] Checking the existing database read-only before stopping the service."
(
  cd "$stage"
  node - "$database_path" <<'NODE'
const Database = require("better-sqlite3");
const path = process.argv[2];
const db = new Database(path, { readonly: true, fileMustExist: true });
try {
  const result = db.pragma("integrity_check");
  if (!Array.isArray(result) || result.length !== 1 || result[0].integrity_check !== "ok") {
    throw new Error("SQLite integrity_check failed: " + JSON.stringify(result));
  }
  const version = db.pragma("user_version", { simple: true });
  if (!Number.isInteger(version) || version < 1 || version > 14) {
    throw new Error("Unexpected existing schema version: " + version);
  }
  console.log("Existing database verified; schema version " + version + ".");
} finally {
  db.close();
}
NODE
)

echo "[3/7] Stopping the service and creating a consistent full-state backup."
systemctl stop "$unit"
was_stopped=1
(
  cd "$stage"
  node - "$database_path" <<'NODE'
const Database = require("better-sqlite3");
const db = new Database(process.argv[2]);
try {
  db.pragma("wal_checkpoint(TRUNCATE)");
  const result = db.pragma("integrity_check");
  if (!Array.isArray(result) || result.length !== 1 || result[0].integrity_check !== "ok") {
    throw new Error("SQLite integrity_check failed before backup: " + JSON.stringify(result));
  }
} finally {
  db.close();
}
NODE
)
backup_stage="$(mktemp -d "$backup_root/.backup-stage.XXXXXX")"
tar -C /var/lib -cf "$backup_stage/state.tar" church-operations
cp -a "$env_file" "$backup_stage/env"
tar -czf "$backup_file" -C "$backup_stage" state.tar env
rm -rf "$backup_stage"
chmod 0600 "$backup_file"
echo "Backup created: $backup_file"

echo "[4/7] Swapping application code only. Existing state directory is not moved."
[[ ! -e "$old_app" ]] || { echo "Previous-release path already exists: $old_app" >&2; exit 1; }
mv "$app_root" "$old_app"
if ! mv "$stage" "$app_root"; then
  mv "$old_app" "$app_root"
  systemctl start "$unit" >/dev/null 2>&1 || true
  was_stopped=0
  echo "Could not move the staged release into place; previous application restored." >&2
  exit 1
fi
stage=""
swapped=1

echo "[5/7] Starting the upgraded application; additive SQLite migrations run on the existing file."
if ! systemctl start "$unit"; then
  echo "Service failed to start; restoring the previous release and matching database backup." >&2
  rollback=1
else
  rollback=0
fi

healthy=0
if (( rollback == 0 )); then
  for ((attempt=1; attempt<=40; attempt++)); do
    if response="$(curl --silent --show-error --fail --connect-timeout 2 --max-time 4 "http://127.0.0.1:$port/api/v1/health" 2>/dev/null)" &&
       grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"' <<< "$response"; then
      healthy=1
      break
    fi
    sleep 1
  done
  if (( healthy == 0 )); then
    echo "Health check failed; restoring the previous release and matching database backup." >&2
    rollback=1
  fi
fi

if (( rollback == 0 )); then
  echo "[6/7] Verifying the migrated database and schema version."
  if ! (
    cd "$app_root"
    node - "$database_path" <<'NODE'
const Database = require("better-sqlite3");
const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
try {
  const version = db.pragma("user_version", { simple: true });
  const result = db.pragma("integrity_check");
  if (version !== 14) throw new Error("Expected schema version 14, got " + version);
  if (!Array.isArray(result) || result.length !== 1 || result[0].integrity_check !== "ok") {
    throw new Error("SQLite integrity_check failed: " + JSON.stringify(result));
  }
  console.log("Schema version 14; SQLite integrity_check: ok.");
} finally {
  db.close();
}
NODE
  ); then
    rollback=1
  fi
fi

if (( rollback == 1 )); then
  systemctl stop "$unit" >/dev/null 2>&1 || true
  failed_app="$app_root.failed.$timestamp"
  mv "$app_root" "$failed_app"
  mv "$old_app" "$app_root"
  failed_state="$state_root.failed.$timestamp"
  mv "$state_root" "$failed_state"
  restore_stage="$(mktemp -d /var/lib/casa-painii-restore.XXXXXX)"
  tar -xzf "$backup_file" -C "$restore_stage"
  tar -xf "$restore_stage/state.tar" -C /var/lib
  install -m 0600 "$restore_stage/env" "$app_root/.env"
  rm -rf "$restore_stage"
  systemctl start "$unit"
  echo "Rollback restored the previous application and matching database backup." >&2
  echo "Failed release retained at $failed_app; failed state retained at $failed_state." >&2
  exit 1
fi

was_stopped=0
echo "[7/7] Upgrade completed."
systemctl --no-pager --full status "$unit"
echo
echo "Existing database preserved and migrated in place to schema 14."
echo "Backup: $backup_file"
echo "Previous application: $old_app"
echo "Keep both until dashboard, Planning Center sync and receiver status are verified."
