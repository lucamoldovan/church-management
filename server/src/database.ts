import Database from "better-sqlite3";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type VeyraDatabase = Database.Database;

const CURRENT_SCHEMA_VERSION = 14;

export function openDatabase(
  databasePath = process.env.VEYRA_DATABASE_PATH ?? "data/veyra.sqlite",
  options: { allowEmptyDatabase?: boolean } = {},
): VeyraDatabase {
  const production = process.env.NODE_ENV === "production";
  const allowEmptyDatabase = options.allowEmptyDatabase ?? (!production || databasePath === ":memory:" || process.env.VEYRA_ALLOW_EMPTY_DATABASE === "true");
  if (production && !allowEmptyDatabase && !process.env.VEYRA_DATABASE_PATH?.trim()) {
    throw new Error("VEYRA_DATABASE_PATH must explicitly point to the existing production database; refusing to create a new database.");
  }
  const resolvedPath = databasePath === ":memory:" ? databasePath : resolve(databasePath);

  if (resolvedPath !== ":memory:") {
    if (production && !allowEmptyDatabase) {
      if (!existsSync(resolvedPath)) {
        throw new Error(`Production database does not exist at ${resolvedPath}; refusing to create an empty database.`);
      }
      const databaseInfo = statSync(resolvedPath);
      if (!databaseInfo.isFile() || databaseInfo.size === 0) {
        throw new Error(`Production database at ${resolvedPath} is empty or is not a regular file; refusing to initialize it.`);
      }
    }
    const directory = dirname(resolvedPath);
    const absoluteDirectory = resolve(directory);
    const homeDirectory = process.env.HOME ? resolve(process.env.HOME) : "";
    if (absoluteDirectory === process.cwd() || (homeDirectory && absoluteDirectory === homeDirectory)) {
      throw new Error("Kasapini Dashboard database must live in a dedicated private subdirectory");
    }
    const unsafeTargets = new Set([
      "/", "/tmp", "/var", "/var/cache", "/var/lib", "/home", "/root",
      "/etc", "/usr", "/opt", "/run", "/mnt", "/media", "/dev", "/proc",
      "/sys", "/boot",
    ]);
    if (unsafeTargets.has(absoluteDirectory)) {
      throw new Error("Kasapini Dashboard database must live in a dedicated private directory");
    }
    mkdirSync(absoluteDirectory, { recursive: true, mode: 0o700 });
    const directoryInfo = lstatSync(absoluteDirectory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new Error("Kasapini Dashboard database directory must be a real directory, not a symlink");
    }
    chmodSync(absoluteDirectory, 0o700);

    if (existsSync(resolvedPath)) {
      const databaseInfo = lstatSync(resolvedPath);
      if (!databaseInfo.isFile() || databaseInfo.isSymbolicLink()) {
        throw new Error("Kasapini Dashboard database path must be a regular file, not a symlink");
      }
      chmodSync(resolvedPath, 0o600);
    } else {
      const descriptor = openSync(resolvedPath, "wx", 0o600);
      closeSync(descriptor);
    }
  }

  const database = new Database(resolvedPath);
  if (resolvedPath !== ":memory:") chmodSync(resolvedPath, 0o600);
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 5000");

  const currentVersion = database.pragma("user_version", { simple: true }) as number;
  if (production && !allowEmptyDatabase && currentVersion === 0) {
    database.close();
    throw new Error("Production database has schema version 0; refusing to run first-time setup against an unexpected database.");
  }
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    database.close();
    throw new Error(
      `Database schema version ${currentVersion} is newer than this Kasapini Dashboard server supports (${CURRENT_SCHEMA_VERSION})`,
    );
  }

  const migrate = database.transaction(() => {
    if (currentVersion < 1) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS operators (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL COLLATE NOCASE UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          operator_id TEXT NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS sessions_operator_id_idx ON sessions(operator_id);
        CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at);

        CREATE TABLE IF NOT EXISTS pairing_codes (
          id TEXT PRIMARY KEY,
          code_hash TEXT NOT NULL UNIQUE,
          created_by TEXT NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
          expires_at TEXT NOT NULL,
          used_at TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS pairing_codes_expires_at_idx ON pairing_codes(expires_at);

        CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          device_token_hash TEXT NOT NULL UNIQUE,
          platform TEXT NOT NULL DEFAULT 'unknown',
          software_version TEXT NOT NULL DEFAULT 'unknown',
          last_seen_at TEXT,
          last_ip TEXT,
          playback_mode TEXT NOT NULL DEFAULT 'unknown',
          ndi_source_name TEXT,
          uptime_seconds INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS devices_last_seen_at_idx ON devices(last_seen_at);
      `);
      database.pragma("user_version = 1");
    }

    if (currentVersion < 2) {
      database.exec(`
        ALTER TABLE devices ADD COLUMN credential_revoked_at TEXT;
        CREATE INDEX IF NOT EXISTS devices_credential_revoked_at_idx
          ON devices(credential_revoked_at);
      `);
      database.pragma("user_version = 2");
    }

    if (currentVersion < 3) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS media_assets (
          id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          storage_key TEXT NOT NULL UNIQUE,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
          sha256 TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS media_assets_created_at_idx
          ON media_assets(created_at DESC);

        CREATE TABLE IF NOT EXISTS playlists (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS playlists_name_idx
          ON playlists(name COLLATE NOCASE);

        CREATE TABLE IF NOT EXISTS playlist_items (
          id TEXT PRIMARY KEY,
          playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
          media_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
          position INTEGER NOT NULL CHECK (position >= 0),
          duration_seconds INTEGER NOT NULL CHECK (duration_seconds BETWEEN 1 AND 3600),
          UNIQUE (playlist_id, position)
        );

        CREATE INDEX IF NOT EXISTS playlist_items_media_id_idx
          ON playlist_items(media_id);
      `);
      database.pragma("user_version = 3");
    }

    if (currentVersion < 4) {
      database.exec(`
        ALTER TABLE devices
          ADD COLUMN discovered_sources_json TEXT NOT NULL DEFAULT '[]';
      `);
      database.pragma("user_version = 4");
    }
    if (currentVersion < 5) {
      database.exec(`
        ALTER TABLE devices ADD COLUMN config_version INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE devices ADD COLUMN assigned_ndi_source_name TEXT;
        ALTER TABLE devices ADD COLUMN assigned_ndi_source_address TEXT;
        ALTER TABLE devices ADD COLUMN fallback_playlist_id TEXT REFERENCES playlists(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS devices_fallback_playlist_id_idx
          ON devices(fallback_playlist_id);
      `);
      database.pragma("user_version = 5");
    }

    if (currentVersion < 6) {
      database.exec(`
        ALTER TABLE playlists ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
        CREATE TRIGGER IF NOT EXISTS devices_fallback_playlist_deleted
        BEFORE DELETE ON playlists
        BEGIN
          UPDATE devices
          SET config_version = config_version + 1,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE fallback_playlist_id = OLD.id;
        END;
      `);
      database.pragma("user_version = 6");
    }

    if (currentVersion < 7) {
      const operatorColumns = new Set(
        (database.pragma("table_info(operators)") as Array<{ name: string }>).map((column) => column.name),
      );
      if (!operatorColumns.has("display_name")) database.exec("ALTER TABLE operators ADD COLUMN display_name TEXT NOT NULL DEFAULT ''");
      if (!operatorColumns.has("role")) database.exec("ALTER TABLE operators ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
      if (!operatorColumns.has("department")) database.exec("ALTER TABLE operators ADD COLUMN department TEXT");
      if (!operatorColumns.has("active")) database.exec("ALTER TABLE operators ADD COLUMN active INTEGER NOT NULL DEFAULT 1");
      database.exec(
`

        UPDATE operators SET display_name = username WHERE display_name = '';

        CREATE TABLE IF NOT EXISTS church_services (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          starts_at TEXT,
          ends_at TEXT,
          status TEXT NOT NULL DEFAULT 'planned',
          location TEXT,
          notes TEXT,
          source TEXT NOT NULL DEFAULT 'local',
          external_id TEXT UNIQUE,
          raw_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS church_services_starts_idx ON church_services(starts_at);

        CREATE TABLE IF NOT EXISTS church_service_items (
          id TEXT PRIMARY KEY,
          service_id TEXT NOT NULL REFERENCES church_services(id) ON DELETE CASCADE,
          position INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          item_type TEXT NOT NULL DEFAULT 'other',
          duration_seconds INTEGER,
          assigned_to TEXT,
          notes TEXT,
          external_id TEXT UNIQUE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS church_service_items_service_idx ON church_service_items(service_id, position);

        CREATE TABLE IF NOT EXISTS church_events (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT,
          starts_at TEXT,
          ends_at TEXT,
          location TEXT,
          capacity INTEGER,
          status TEXT NOT NULL DEFAULT 'planned',
          source TEXT NOT NULL DEFAULT 'local',
          external_id TEXT UNIQUE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS church_events_starts_idx ON church_events(starts_at);

        CREATE TABLE IF NOT EXISTS church_groups (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT,
          leader TEXT,
          meeting_day TEXT,
          meeting_time TEXT,
          location TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          source TEXT NOT NULL DEFAULT 'local',
          external_id TEXT UNIQUE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS church_group_members (
          group_id TEXT NOT NULL REFERENCES church_groups(id) ON DELETE CASCADE,
          operator_id TEXT NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
          joined_at TEXT NOT NULL,
          PRIMARY KEY(group_id, operator_id)
        );

        CREATE TABLE IF NOT EXISTS propresenter_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          connected INTEGER NOT NULL DEFAULT 0,
          version TEXT,
          presentation_name TEXT,
          slide_index INTEGER,
          slide_count INTEGER,
          slide_text TEXT,
          last_checked_at TEXT,
          error TEXT
        );
      `);
      database.pragma("user_version = 7");
    }

    if (currentVersion < 8) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS service_people (
          id TEXT PRIMARY KEY, external_id TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, first_name TEXT, last_name TEXT, photo_url TEXT, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS service_teams (
          id TEXT PRIMARY KEY, external_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, sequence INTEGER, archived_at TEXT, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS service_positions (
          id TEXT PRIMARY KEY, external_id TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL REFERENCES service_teams(id) ON DELETE CASCADE, name TEXT NOT NULL, sequence INTEGER, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, UNIQUE(team_id, name)
        );
        CREATE TABLE IF NOT EXISTS service_team_memberships (
          id TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES service_people(id) ON DELETE CASCADE, position_id TEXT NOT NULL REFERENCES service_positions(id) ON DELETE CASCADE, schedule_preference TEXT, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, UNIQUE(person_id, position_id)
        );
        CREATE TABLE IF NOT EXISTS service_team_leaders (
          id TEXT PRIMARY KEY, external_id TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL REFERENCES service_teams(id) ON DELETE CASCADE,
          person_id TEXT NOT NULL REFERENCES service_people(id) ON DELETE CASCADE, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL,
          UNIQUE(team_id, person_id)
        );
        CREATE TABLE IF NOT EXISTS service_plan_teams (
          service_id TEXT NOT NULL REFERENCES church_services(id) ON DELETE CASCADE, team_id TEXT NOT NULL REFERENCES service_teams(id) ON DELETE CASCADE, position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(service_id, team_id)
        );
        CREATE TABLE IF NOT EXISTS service_plan_times (
          id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES church_services(id) ON DELETE CASCADE, external_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, starts_at TEXT, ends_at TEXT, time_type TEXT, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS service_plan_assignments (
          id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES church_services(id) ON DELETE CASCADE, person_id TEXT NOT NULL REFERENCES service_people(id) ON DELETE CASCADE, team_id TEXT REFERENCES service_teams(id) ON DELETE SET NULL, position_id TEXT REFERENCES service_positions(id) ON DELETE SET NULL, position_name TEXT, status TEXT, notes TEXT, plan_person_external_id TEXT NOT NULL UNIQUE, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS service_plan_assignments_service_idx ON service_plan_assignments(service_id, team_id, position_name);
        CREATE TABLE IF NOT EXISTS service_assignment_times (
          assignment_id TEXT NOT NULL REFERENCES service_plan_assignments(id) ON DELETE CASCADE, plan_time_id TEXT NOT NULL REFERENCES service_plan_times(id) ON DELETE CASCADE, PRIMARY KEY(assignment_id, plan_time_id)
        );
        CREATE TABLE IF NOT EXISTS service_item_assignments (
          id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES church_service_items(id) ON DELETE CASCADE, assignable_type TEXT NOT NULL, assignable_external_id TEXT NOT NULL, person_id TEXT REFERENCES service_people(id) ON DELETE SET NULL, position_id TEXT REFERENCES service_positions(id) ON DELETE SET NULL, display_name TEXT, external_id TEXT NOT NULL UNIQUE, raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS service_live_state (
          service_id TEXT PRIMARY KEY REFERENCES church_services(id) ON DELETE CASCADE, matched_item_id TEXT REFERENCES church_service_items(id) ON DELETE SET NULL, match_method TEXT, presentation_name TEXT, current_slide_text TEXT, current_slide_uuid TEXT, connected INTEGER NOT NULL DEFAULT 0, observed_at TEXT, stale_at TEXT, message TEXT
        );
        CREATE INDEX IF NOT EXISTS service_live_state_observed_idx ON service_live_state(observed_at);
      `);
      const churchServiceColumns = new Set((database.pragma("table_info(church_services)") as Array<{ name: string }>).map((column) => column.name));
      if (!churchServiceColumns.has("service_type_external_id")) database.exec("ALTER TABLE church_services ADD COLUMN service_type_external_id TEXT");
      if (!churchServiceColumns.has("service_type_name")) database.exec("ALTER TABLE church_services ADD COLUMN service_type_name TEXT");
      const churchServiceItemColumns = new Set((database.pragma("table_info(church_service_items)") as Array<{ name: string }>).map((column) => column.name));
      if (!churchServiceItemColumns.has("song_external_id")) database.exec("ALTER TABLE church_service_items ADD COLUMN song_external_id TEXT");
      if (!churchServiceItemColumns.has("arrangement_external_id")) database.exec("ALTER TABLE church_service_items ADD COLUMN arrangement_external_id TEXT");
      if (!churchServiceItemColumns.has("service_position")) database.exec("ALTER TABLE church_service_items ADD COLUMN service_position TEXT");
      database.exec("CREATE INDEX IF NOT EXISTS church_service_items_song_idx ON church_service_items(song_external_id)");
      database.pragma("user_version = 8");
    }

    if (currentVersion < 9) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS service_microphone_assignments (
          id TEXT PRIMARY KEY,
          service_id TEXT NOT NULL REFERENCES church_services(id) ON DELETE CASCADE,
          slot_key TEXT NOT NULL CHECK (slot_key IN ('mic-1', 'mic-2', 'mic-3', 'mic-4', 'mic-5', 'headset')),
          person_id TEXT NOT NULL REFERENCES service_people(id) ON DELETE CASCADE,
          updated_at TEXT NOT NULL,
          UNIQUE(service_id, slot_key),
          UNIQUE(service_id, person_id)
        );
        CREATE INDEX IF NOT EXISTS service_microphone_assignments_service_idx
          ON service_microphone_assignments(service_id, slot_key);
      `);
      database.pragma("user_version = 9");
    }

    if (currentVersion < 10) {
      // Older syncs stored whole Planning Center person payloads. Retain only names and IDs.
      database.exec("UPDATE service_people SET photo_url = NULL, raw_json = '{}'");
      database.pragma("user_version = 10");
    }

    if (currentVersion < 11) {
      database.exec(
        "CREATE TABLE IF NOT EXISTS music_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, platform TEXT NOT NULL DEFAULT 'macOS', agent_version TEXT NOT NULL DEFAULT 'unknown', last_seen_at TEXT, last_ip TEXT, created_at TEXT NOT NULL, revoked_at TEXT);\n" +
        "CREATE INDEX IF NOT EXISTS music_devices_last_seen_idx ON music_devices(last_seen_at);\n" +
        "CREATE TABLE IF NOT EXISTS music_pairing_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL REFERENCES operators(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL);\n" +
        "CREATE INDEX IF NOT EXISTS music_pairing_codes_expiry_idx ON music_pairing_codes(expires_at);\n" +
        "CREATE TABLE IF NOT EXISTS music_assets (id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES music_devices(id) ON DELETE CASCADE, agent_asset_id TEXT NOT NULL, display_name TEXT NOT NULL, file_sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes > 0), duration_seconds REAL NOT NULL, sample_rate INTEGER NOT NULL, channels INTEGER NOT NULL CHECK(channels IN (1,2)), master_ready INTEGER NOT NULL DEFAULT 0, original_key TEXT, key_confirmed INTEGER NOT NULL DEFAULT 0, registered INTEGER NOT NULL DEFAULT 0, last_seen_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(device_id, agent_asset_id));\n" +
        "CREATE INDEX IF NOT EXISTS music_assets_device_idx ON music_assets(device_id, registered);\n" +
        "CREATE TABLE IF NOT EXISTS music_jobs (id TEXT PRIMARY KEY, service_id TEXT REFERENCES church_services(id) ON DELETE SET NULL, service_item_id TEXT REFERENCES church_service_items(id) ON DELETE SET NULL, asset_id TEXT NOT NULL REFERENCES music_assets(id) ON DELETE RESTRICT, action TEXT NOT NULL CHECK(action IN ('protect_master','transpose')), status TEXT NOT NULL CHECK(status IN ('queued','processing_master','processing_preview','preview_ready','approved','processing_replace','completed','failed','cancelled')), source_key TEXT, target_key TEXT, semitones INTEGER, created_by TEXT REFERENCES operators(id) ON DELETE SET NULL, claimed_by TEXT REFERENCES music_devices(id) ON DELETE SET NULL, claimed_at TEXT, preview_storage_key TEXT, preview_sha256 TEXT, preview_size_bytes INTEGER, output_sha256 TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT);\n" +
        "CREATE INDEX IF NOT EXISTS music_jobs_queue_idx ON music_jobs(status, created_at);\n" +
        "CREATE INDEX IF NOT EXISTS music_jobs_asset_idx ON music_jobs(asset_id, created_at DESC);\n" +
        "CREATE TABLE IF NOT EXISTS music_job_events (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES music_jobs(id) ON DELETE CASCADE, actor_type TEXT NOT NULL, actor_id TEXT, event_type TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL);\n" +
        "CREATE INDEX IF NOT EXISTS music_job_events_job_idx ON music_job_events(job_id, created_at);"
      );
      database.pragma("user_version = 11");
    }

    if (currentVersion < 12) {
      const itemColumns = new Set((database.pragma("table_info(church_service_items)") as Array<{ name: string }>).map((column) => column.name));
      if (!itemColumns.has("song_key")) database.exec("ALTER TABLE church_service_items ADD COLUMN song_key TEXT");
      if (!itemColumns.has("song_key_minor")) database.exec("ALTER TABLE church_service_items ADD COLUMN song_key_minor INTEGER");
      if (!itemColumns.has("song_ending_key")) database.exec("ALTER TABLE church_service_items ADD COLUMN song_ending_key TEXT");
      if (!itemColumns.has("song_ending_minor")) database.exec("ALTER TABLE church_service_items ADD COLUMN song_ending_minor INTEGER");
      database.pragma("user_version = 12");
    }

    if (currentVersion < 13) {
      const assetColumns = new Set((database.pragma("table_info(music_assets)") as Array<{ name: string }>).map((column) => column.name));
      if (!assetColumns.has("asset_integrity_ok")) database.exec("ALTER TABLE music_assets ADD COLUMN asset_integrity_ok INTEGER NOT NULL DEFAULT 1");
      database.pragma("user_version = 13");
    }

    if (currentVersion < 14) {
      const jobColumns = new Set((database.pragma("table_info(music_jobs)") as Array<{ name: string }>).map((column) => column.name));
      if (!jobColumns.has("service_item_external_id")) database.exec("ALTER TABLE music_jobs ADD COLUMN service_item_external_id TEXT");
      if (!jobColumns.has("song_title")) database.exec("ALTER TABLE music_jobs ADD COLUMN song_title TEXT");
      database.pragma("user_version = 14");
    }
  });

  try {
    migrate();
    const now = new Date().toISOString();
    database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
    database.prepare("DELETE FROM pairing_codes WHERE expires_at <= ? OR used_at IS NOT NULL").run(now);
  } catch (error) {
    database.close();
    throw error;
  }

  return database;
}
