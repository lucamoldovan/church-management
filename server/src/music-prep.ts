import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { VeyraDatabase } from "./database.js";

type Operator = { id: string; username: string };
type Guard = (request: FastifyRequest, reply: FastifyReply) => Operator | null;
interface Options {
  database: VeyraDatabase;
  pairingSecret: Buffer;
  hashToken: (token: string) => string;
  requireOperator: Guard;
  requireAdmin: Guard;
  requireProductionOperator: Guard;
  previewDirectory?: string;
}
const NOTES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
const KEYS = new Set([...NOTES.map((note) => note + " Major"), ...NOTES.map((note) => note + " Minor")]);
const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;

function cleanText(value: unknown, maximum: number): string | null {
  if (typeof value !== "string") return null;
  const result = [...value].filter((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f).join("").trim();
  return result && result.length <= maximum ? result : null;
}
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value); }
function shiftBetween(source: string, target: string): number {
  const index = (key: string) => NOTES.indexOf(key.slice(0, key.lastIndexOf(" ")));
  return (index(target) - index(source) + 5) % 12 - 5;
}
function previewRoot(path: string): string {
  const root = resolve(path);
  if (new Set(["/", "/tmp", "/var", "/var/lib", "/home", "/root", "/etc", "/opt", "/usr", "/mnt", "/media"]).has(root)) {
    throw new Error("Music Prep preview storage must be a dedicated subdirectory.");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Music Prep preview storage must be a real directory.");
  chmodSync(root, 0o700);
  return root;
}

export function registerMusicPrepRoutes(app: FastifyInstance, options: Options): void {
  const db = options.database;
  const previewDirectory = options.previewDirectory ?? process.env.MUSIC_PREVIEW_DIRECTORY ?? join(dirname(resolve(process.env.VEYRA_DATABASE_PATH ?? "data/veyra.sqlite")), "music-previews");
  const codeHash = (code: string) => createHmac("sha256", options.pairingSecret).update(code).digest("hex");
  const authenticate = (request: FastifyRequest, reply: FastifyReply): { id: string } | null => {
    const header = request.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) { reply.code(401).send({ error: "Music agent authentication required" }); return null; }
    const row = db.prepare("SELECT id FROM music_devices WHERE token_hash = ? AND revoked_at IS NULL")
      .get(options.hashToken(token)) as { id: string } | undefined;
    if (!row) { reply.code(401).send({ error: "Invalid or revoked music agent credential" }); return null; }
    return row;
  };

  app.get("/api/v1/music-prep/status", async (request, reply) => {
    if (!options.requireOperator(request, reply)) return;
    const rows = db.prepare("SELECT id, name, platform, agent_version AS agentVersion, last_seen_at AS lastSeenAt, last_ip AS lastIp, created_at AS createdAt, revoked_at AS revokedAt FROM music_devices ORDER BY name COLLATE NOCASE").all() as Array<Record<string, unknown>>;
    return {
      devices: rows.map((row) => {
        const age = row.lastSeenAt ? Date.now() - Date.parse(String(row.lastSeenAt)) : Number.POSITIVE_INFINITY;
        return { ...row, status: row.revokedAt ? "revoked" : age <= 45_000 ? "online" : age <= 120_000 ? "stale" : "offline" };
      }),
      assetCount: (db.prepare("SELECT COUNT(*) AS count FROM music_assets WHERE registered = 1").get() as { count: number }).count,
      pendingJobs: (db.prepare("SELECT COUNT(*) AS count FROM music_jobs WHERE status NOT IN ('completed','failed','cancelled')").get() as { count: number }).count,
    };
  });

  app.post("/api/v1/music-prep/pairing-codes", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const operator = options.requireAdmin(request, reply);
    if (!operator) return;
    const code = randomInt(0, 1_000_000_000_000).toString().padStart(12, "0");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
    db.prepare("DELETE FROM music_pairing_codes").run();
    db.prepare("INSERT INTO music_pairing_codes (id, code_hash, created_by, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(randomUUID(), codeHash(code), operator.id, expiresAt, now.toISOString());
    return reply.code(201).send({ code, expiresAt });
  });

  app.post<{ Body: Record<string, unknown> }>("/api/v1/music-agent/pair", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = request.body ?? {};
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const name = cleanText(body.deviceName, 64);
    if (!/^\d{12}$/.test(code) || !name) return reply.code(400).send({ error: "A 12-digit pairing code and device name are required." });
    const id = randomUUID(), token = randomBytes(32).toString("base64url"), now = new Date().toISOString();
    const paired = db.transaction(() => {
      const row = db.prepare("SELECT id, expires_at, used_at FROM music_pairing_codes WHERE code_hash = ?")
        .get(codeHash(code)) as { id: string; expires_at: string; used_at: string | null } | undefined;
      if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) return false;
      if (db.prepare("UPDATE music_pairing_codes SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now, row.id).changes !== 1) return false;
      db.prepare("INSERT INTO music_devices (id, name, token_hash, platform, agent_version, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, name, options.hashToken(token), cleanText(body.platform, 80) ?? "macOS", cleanText(body.version, 40) ?? "unknown", now);
      return true;
    });
    if (!paired()) return reply.code(403).send({ error: "Pairing code is invalid, expired or already used." });
    return reply.code(201).send({ deviceId: id, deviceToken: token, heartbeatIntervalSeconds: 15, pollIntervalSeconds: 5 });
  });

  app.post<{ Body: Record<string, unknown> }>("/api/v1/music-agent/heartbeat", async (request, reply) => {
    const device = authenticate(request, reply); if (!device) return;
    const now = new Date().toISOString();
    db.prepare("UPDATE music_devices SET last_seen_at = ?, last_ip = ?, agent_version = ? WHERE id = ?")
      .run(now, request.ip.slice(0, 80), cleanText(request.body?.version, 40) ?? "unknown", device.id);
    return { ok: true, serverTime: now };
  });

  app.post<{ Body: { assets?: unknown } }>("/api/v1/music-agent/assets/sync", async (request, reply) => {
    const device = authenticate(request, reply); if (!device) return;
    const assets = request.body?.assets;
    if (!Array.isArray(assets) || assets.length > 500) return reply.code(400).send({ error: "Provide up to 500 discovered MP3 assets." });
    const now = new Date().toISOString();
    const upsert = db.prepare("INSERT INTO music_assets (id, device_id, agent_asset_id, display_name, file_sha256, size_bytes, duration_seconds, sample_rate, channels, master_ready, asset_integrity_ok, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(device_id, agent_asset_id) DO UPDATE SET display_name=excluded.display_name, file_sha256=excluded.file_sha256, size_bytes=excluded.size_bytes, duration_seconds=excluded.duration_seconds, sample_rate=excluded.sample_rate, channels=excluded.channels, master_ready=excluded.master_ready, asset_integrity_ok=excluded.asset_integrity_ok, last_seen_at=excluded.last_seen_at, updated_at=excluded.updated_at");
    const sync = db.transaction(() => {
      for (const raw of assets) {
        if (!raw || typeof raw !== "object") continue;
        const row = raw as Record<string, unknown>;
        const assetId = typeof row.agentAssetId === "string" ? row.agentAssetId : "";
        const name = cleanText(row.displayName, 180);
        const fileSha = row.fileSha256;
        const sizeBytes = typeof row.sizeBytes === "number" ? row.sizeBytes : Number.NaN;
        const durationSeconds = typeof row.durationSeconds === "number" ? row.durationSeconds : Number.NaN;
        const sampleRate = typeof row.sampleRate === "number" ? row.sampleRate : Number.NaN;
        const channels = typeof row.channels === "number" ? row.channels : Number.NaN;
        const assetIntegrityOk = row.assetIntegrityOk !== false ? 1 : 0;
        if (!/^[a-f0-9]{20}$/i.test(assetId) || !name || !isHash(fileSha) ||
            !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > 2_000_000_000 ||
            !Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 3600 ||
            !Number.isInteger(sampleRate) || sampleRate < 8000 || ![1, 2].includes(channels)) continue;
        const existing = db.prepare("SELECT id FROM music_assets WHERE device_id = ? AND agent_asset_id = ?")
          .get(device.id, assetId) as { id: string } | undefined;
        upsert.run(existing?.id ?? randomUUID(), device.id, assetId, name, fileSha, sizeBytes, durationSeconds, sampleRate, channels, row.masterReady === true ? 1 : 0, assetIntegrityOk, now, now, now);
      }
    });
    sync();
    db.prepare("UPDATE music_devices SET last_seen_at = ?, last_ip = ? WHERE id = ?").run(now, request.ip.slice(0, 80), device.id);
    return { synced: assets.length, syncedAt: now };
  });

  app.get("/api/v1/music-prep/assets", async (request, reply) => {
    if (!options.requireOperator(request, reply)) return;
    const rows = db.prepare("SELECT a.id, a.display_name AS displayName, a.file_sha256 AS fileSha256, a.size_bytes AS sizeBytes, a.duration_seconds AS durationSeconds, a.sample_rate AS sampleRate, a.channels, a.master_ready AS masterReady, a.asset_integrity_ok AS assetIntegrityOk, a.original_key AS originalKey, a.key_confirmed AS keyConfirmed, a.registered, a.last_seen_at AS lastSeenAt, d.id AS deviceId, d.name AS deviceName, d.last_seen_at AS deviceLastSeenAt, d.revoked_at AS deviceRevokedAt FROM music_assets a JOIN music_devices d ON d.id = a.device_id ORDER BY a.display_name COLLATE NOCASE").all() as Array<Record<string, unknown>>;
    return { assets: rows.map((row) => ({ ...row, masterReady: row.masterReady === 1, assetIntegrityOk: row.assetIntegrityOk === 1, keyConfirmed: row.keyConfirmed === 1, registered: row.registered === 1, deviceOnline: !row.deviceRevokedAt && Boolean(row.deviceLastSeenAt) && Date.now() - Date.parse(String(row.deviceLastSeenAt)) <= 45_000, assetPresent: Boolean(row.lastSeenAt) && Date.now() - Date.parse(String(row.lastSeenAt)) <= 120_000 })) };
  });

  app.post<{ Params: { assetId: string } }>("/api/v1/music-prep/assets/:assetId/register", async (request, reply) => {
    if (!options.requireProductionOperator(request, reply)) return;
    const result = db.prepare("UPDATE music_assets SET registered = 1, updated_at = ? WHERE id = ? AND last_seen_at >= ? AND asset_integrity_ok = 1 AND EXISTS (SELECT 1 FROM music_devices d WHERE d.id = music_assets.device_id AND d.revoked_at IS NULL)").run(new Date().toISOString(), request.params.assetId, new Date(Date.now() - 120_000).toISOString());
    if (!result.changes) return reply.code(404).send({ error: "Music asset not found." });
    return { registered: true };
  });

  app.put<{ Params: { assetId: string }; Body: { originalKey?: unknown } }>("/api/v1/music-prep/assets/:assetId/key", async (request, reply) => {
    if (!options.requireProductionOperator(request, reply)) return;
    const key = request.body?.originalKey;
    if (typeof key !== "string" || !KEYS.has(key)) return reply.code(400).send({ error: "Choose a supported musical key." });
    const result = db.prepare("UPDATE music_assets SET original_key = ?, key_confirmed = 1, updated_at = ? WHERE id = ? AND registered = 1 AND last_seen_at >= ? AND asset_integrity_ok = 1 AND EXISTS (SELECT 1 FROM music_devices d WHERE d.id = music_assets.device_id AND d.revoked_at IS NULL)")
      .run(key, new Date().toISOString(), request.params.assetId, new Date(Date.now() - 120_000).toISOString());
    if (!result.changes) return reply.code(404).send({ error: "Registered music asset not found." });
    return { saved: true, originalKey: key, keyConfirmed: true };
  });

  app.post<{ Params: { assetId: string } }>("/api/v1/music-prep/assets/:assetId/protect-master", async (request, reply) => {
    const operator = options.requireProductionOperator(request, reply); if (!operator) return;
    const asset = db.prepare("SELECT id, master_ready AS masterReady FROM music_assets WHERE id = ? AND registered = 1 AND last_seen_at >= ? AND asset_integrity_ok = 1 AND EXISTS (SELECT 1 FROM music_devices d WHERE d.id = music_assets.device_id AND d.revoked_at IS NULL)")
      .get(request.params.assetId, new Date(Date.now() - 120_000).toISOString()) as { id: string; masterReady: number } | undefined;
    if (!asset) return reply.code(404).send({ error: "Registered music asset not found." });
    if (asset.masterReady) return reply.code(409).send({ error: "This asset already has a protected original master." });
    if (db.prepare("SELECT id FROM music_jobs WHERE asset_id = ? AND status NOT IN ('completed','failed','cancelled')").get(asset.id)) {
      return reply.code(409).send({ error: "A Music Prep job is already active for this asset." });
    }
    const now = new Date().toISOString(), id = randomUUID();
    db.prepare("INSERT INTO music_jobs (id, asset_id, action, status, created_by, created_at, updated_at) VALUES (?, ?, 'protect_master', 'queued', ?, ?, ?)")
      .run(id, asset.id, operator.id, now, now);
    db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'operator', ?, 'queued', 'Protect original master requested', ?)")
      .run(randomUUID(), id, operator.id, now);
    return reply.code(201).send({ jobId: id, status: "queued" });
  });

  app.post<{ Body: { serviceId?: unknown; serviceItemId?: unknown; assetId?: unknown; targetKey?: unknown } }>("/api/v1/music-prep/jobs", async (request, reply) => {
    const operator = options.requireProductionOperator(request, reply); if (!operator) return;
    const body = request.body ?? {};
    if (typeof body.serviceId !== "string" || typeof body.serviceItemId !== "string" || typeof body.assetId !== "string" || typeof body.targetKey !== "string" || !KEYS.has(body.targetKey)) {
      return reply.code(400).send({ error: "Select a service song, registered MP3 asset and valid target key." });
    }
    const item = db.prepare("SELECT i.id, i.title, i.external_id AS externalId, i.item_type AS itemType FROM church_service_items i JOIN church_services s ON s.id = i.service_id WHERE i.id = ? AND i.service_id = ? AND s.source = 'planning_center'")
      .get(body.serviceItemId, body.serviceId) as { id: string; title: string; externalId: string | null; itemType: string } | undefined;
    if (!item) return reply.code(404).send({ error: "The selected song does not belong to this Planning Center service." });
    if (item.itemType.toLowerCase() !== "song") return reply.code(400).send({ error: "Music Prep can only target a song rundown item." });
    const asset = db.prepare("SELECT id, device_id AS deviceId, original_key AS originalKey, key_confirmed AS keyConfirmed, master_ready AS masterReady, asset_integrity_ok AS assetIntegrityOk, registered, last_seen_at AS lastSeenAt FROM music_assets WHERE id = ?")
      .get(body.assetId) as { id: string; deviceId: string; originalKey: string | null; keyConfirmed: number; masterReady: number; assetIntegrityOk: number; registered: number; lastSeenAt: string } | undefined;
    if (!asset || asset.registered !== 1) return reply.code(404).send({ error: "Registered music asset not found." });
    if (Date.now() - Date.parse(asset.lastSeenAt) > 120_000) return reply.code(409).send({ error: "The MP3 asset is no longer present on the Mac mini." });
    if (asset.assetIntegrityOk !== 1) return reply.code(409).send({ error: "The ProPresenter MP3 differs from its protected master history. Inspect and recover the asset before transposing." });
    if (!asset.masterReady) return reply.code(409).send({ error: "Protect the original master before creating a transpose job." });
    if (!asset.originalKey || asset.keyConfirmed !== 1) return reply.code(409).send({ error: "Confirm the original key for this asset before transposing." });
    const device = db.prepare("SELECT id, last_seen_at AS lastSeenAt FROM music_devices WHERE id = ? AND revoked_at IS NULL").get(asset.deviceId) as { id: string; lastSeenAt: string | null } | undefined;
    if (!device || !device.lastSeenAt || Date.now() - Date.parse(device.lastSeenAt) > 45_000) return reply.code(409).send({ error: "The Mac mini agent is offline." });
    if (db.prepare("SELECT id FROM music_jobs WHERE asset_id = ? AND status NOT IN ('completed','failed','cancelled')").get(asset.id)) {
      return reply.code(409).send({ error: "A Music Prep job is already active for this asset." });
    }
    const semitones = shiftBetween(asset.originalKey, body.targetKey);
    const now = new Date().toISOString(), id = randomUUID();
    db.prepare("INSERT INTO music_jobs (id, service_id, service_item_id, service_item_external_id, song_title, asset_id, action, status, source_key, target_key, semitones, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'transpose', 'queued', ?, ?, ?, ?, ?, ?)")
      .run(id, body.serviceId, body.serviceItemId, item.externalId, item.title, asset.id, asset.originalKey, body.targetKey, semitones, operator.id, now, now);
    db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'operator', ?, 'queued', ?, ?)")
      .run(randomUUID(), id, operator.id, asset.originalKey + " to " + body.targetKey + " (" + (semitones >= 0 ? "+" : "") + semitones + " semitones)", now);
    return reply.code(201).send({ jobId: id, status: "queued", sourceKey: asset.originalKey, targetKey: body.targetKey, semitones });
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/music-prep/jobs/:jobId/cancel", async (request, reply) => {
    const operator = options.requireProductionOperator(request, reply); if (!operator) return;
    const now = new Date().toISOString();
    const changed = db.prepare("UPDATE music_jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('queued','preview_ready','approved')")
      .run(now, request.params.jobId);
    if (!changed.changes) return reply.code(409).send({ error: "This job is already processing or cannot be cancelled." });
    db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'operator', ?, 'cancelled', 'Job cancelled by production operator', ?)")
      .run(randomUUID(), request.params.jobId, operator.id, now);
    return { cancelled: true, status: "cancelled" };
  });

  app.get("/api/v1/music-prep/jobs", async (request, reply) => {
    if (!options.requireOperator(request, reply)) return;
    const jobs = db.prepare("SELECT j.id, j.action, j.status, j.source_key AS sourceKey, j.target_key AS targetKey, j.semitones, j.error, j.created_at AS createdAt, j.updated_at AS updatedAt, j.completed_at AS completedAt, j.preview_storage_key AS previewStorageKey, j.service_id AS serviceId, j.service_item_id AS serviceItemId, service_item_external_id AS serviceItemExternalId, s.title AS serviceTitle, COALESCE(j.song_title, i.title) AS songTitle, a.display_name AS assetName FROM music_jobs j LEFT JOIN church_services s ON s.id = j.service_id LEFT JOIN church_service_items i ON i.id = j.service_item_id JOIN music_assets a ON a.id = j.asset_id ORDER BY j.created_at DESC LIMIT 50").all() as Array<Record<string, unknown>>;
    return { jobs: jobs.map(({ previewStorageKey, ...job }) => ({ ...job, hasPreview: Boolean(previewStorageKey) })) };
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/music-prep/jobs/:jobId/approve", async (request, reply) => {
    const operator = options.requireProductionOperator(request, reply); if (!operator) return;
    const now = new Date().toISOString();
    const changed = db.prepare("UPDATE music_jobs SET status = 'approved', updated_at = ? WHERE id = ? AND action = 'transpose' AND status = 'preview_ready'").run(now, request.params.jobId);
    if (!changed.changes) return reply.code(409).send({ error: "This job is not waiting for approval." });
    db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'operator', ?, 'approved', 'Preview approved for local replacement', ?)").run(randomUUID(), request.params.jobId, operator.id, now);
    return { approved: true, status: "approved" };
  });

  app.addContentTypeParser("audio/mpeg", { parseAs: "buffer", bodyLimit: MAX_PREVIEW_BYTES }, (_request, body, done) => done(null, body));
  app.get<{ Params: { jobId: string } }>("/api/v1/music-prep/jobs/:jobId/preview", async (request, reply) => {
    if (!options.requireOperator(request, reply)) return;
    const row = db.prepare("SELECT preview_storage_key AS storageKey FROM music_jobs WHERE id = ? AND preview_storage_key IS NOT NULL")
      .get(request.params.jobId) as { storageKey: string } | undefined;
    if (!row) return reply.code(404).send({ error: "Preview not found." });
    try {
      const root = previewRoot(previewDirectory), path = resolve(root, row.storageKey);
      if (dirname(path) !== root || !existsSync(path) || lstatSync(path).isSymbolicLink()) return reply.code(404).send({ error: "Preview not found." });
      return reply.type("audio/mpeg").header("Cache-Control", "private, no-store").send(readFileSync(path));
    } catch (error) {
      request.log.error({ err: error }, "Music Prep preview could not be read");
      return reply.code(404).send({ error: "Preview is unavailable." });
    }
  });

  app.post("/api/v1/music-agent/jobs/claim", async (request, reply) => {
    const device = authenticate(request, reply); if (!device) return;
    const now = new Date().toISOString();
    const leaseCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
    const claim = db.transaction(() => {
      const row = db.prepare("SELECT j.id, j.action, j.status, j.source_key AS sourceKey, j.target_key AS targetKey, j.semitones, j.preview_sha256 AS previewSha256, a.agent_asset_id AS agentAssetId, a.display_name AS assetName FROM music_jobs j JOIN music_assets a ON a.id = j.asset_id WHERE a.device_id = ? AND ((j.status = 'queued' AND j.action IN ('protect_master','transpose')) OR (j.status = 'approved' AND j.action = 'transpose') OR (j.claimed_by = ? AND j.claimed_at < ? AND j.status IN ('processing_master','processing_preview','processing_replace'))) ORDER BY j.created_at ASC LIMIT 1")
        .get(device.id, device.id, leaseCutoff) as { id: string; action: string; status: string; sourceKey: string | null; targetKey: string | null; semitones: number | null; previewSha256: string | null; agentAssetId: string; assetName: string } | undefined;
      if (!row) return null;
      const next = row.action === "protect_master" ? "processing_master" : (row.status === "approved" || row.status === "processing_replace") ? "processing_replace" : "processing_preview";
      if (db.prepare("UPDATE music_jobs SET status = ?, claimed_by = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND status = ?").run(next, device.id, now, now, row.id, row.status).changes !== 1) return null;
      return { ...row, status: next, phase: next === "processing_master" ? "protect_master" : next === "processing_replace" ? "replace" : "preview" };
    });
    const job = claim();
    db.prepare("UPDATE music_devices SET last_seen_at = ?, last_ip = ? WHERE id = ?").run(now, request.ip.slice(0, 80), device.id);
    return { job };
  });

  app.post<{ Params: { jobId: string } }>("/api/v1/music-agent/jobs/:jobId/preview", async (request, reply) => {
    const device = authenticate(request, reply); if (!device) return;
    if (!Buffer.isBuffer(request.body) || request.body.length < 1024 || request.body.length > MAX_PREVIEW_BYTES) return reply.code(400).send({ error: "Preview must be an MP3 payload between 1 KB and 20 MB." });
    const job = db.prepare("SELECT id FROM music_jobs WHERE id = ? AND claimed_by = ? AND status = 'processing_preview' AND action = 'transpose'").get(request.params.jobId, device.id);
    if (!job) return reply.code(409).send({ error: "This device does not own an active preview job." });
    const audio = request.body as Buffer;
    if (audio.subarray(0, 3).toString("ascii") !== "ID3" && !(audio[0] === 0xff && (((audio[1] ?? 0) & 0xe0) === 0xe0))) return reply.code(415).send({ error: "Uploaded preview does not have an MP3 signature." });
    const key = request.params.jobId + "-" + randomUUID() + ".mp3";
    const root = previewRoot(previewDirectory);
    writeFileSync(join(root, key), audio, { flag: "wx", mode: 0o600 });
    const digest = createHash("sha256").update(audio).digest("hex"), now = new Date().toISOString();
    const changed = db.prepare("UPDATE music_jobs SET status = 'preview_ready', preview_storage_key = ?, preview_sha256 = ?, preview_size_bytes = ?, updated_at = ? WHERE id = ? AND claimed_by = ? AND status = 'processing_preview'")
      .run(key, digest, audio.length, now, request.params.jobId, device.id);
    if (!changed.changes) return reply.code(409).send({ error: "Preview job state changed before upload completed." });
    db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'device', ?, 'preview_ready', 'Validated preview uploaded', ?)").run(randomUUID(), request.params.jobId, device.id, now);
    return { uploaded: true, sha256: digest, sizeBytes: audio.length, status: "preview_ready" };
  });

  app.post<{ Params: { jobId: string }; Body: Record<string, unknown> }>("/api/v1/music-agent/jobs/:jobId/complete", async (request, reply) => {
    const device = authenticate(request, reply); if (!device) return;
    const body = request.body ?? {};
    if (body.outputSha256 !== undefined && !isHash(body.outputSha256)) return reply.code(400).send({ error: "Invalid output hash." });
    const job = db.prepare("SELECT action, status, asset_id AS assetId, preview_sha256 AS previewSha256 FROM music_jobs WHERE id = ? AND claimed_by = ?").get(request.params.jobId, device.id) as { action: string; status: string; assetId: string; previewSha256: string | null } | undefined;
    if (!job) return reply.code(404).send({ error: "Claimed music job not found." });
    const now = new Date().toISOString();
    const finish = db.transaction(() => {
      if (job.status === "processing_master" && job.action === "protect_master") {
        db.prepare("UPDATE music_assets SET master_ready = 1, updated_at = ? WHERE id = ?").run(now, job.assetId);
      } else if (job.status === "processing_replace" && job.action === "transpose" && isHash(body.outputSha256) && job.previewSha256 === body.outputSha256) {
        db.prepare("UPDATE music_assets SET file_sha256 = ?, updated_at = ? WHERE id = ?").run(body.outputSha256, now, job.assetId);
      } else return false;
      db.prepare("UPDATE music_jobs SET status = 'completed', output_sha256 = ?, completed_at = ?, updated_at = ? WHERE id = ?").run(isHash(body.outputSha256) ? body.outputSha256 : null, now, now, request.params.jobId);
      db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'device', ?, 'completed', ?, ?)").run(randomUUID(), request.params.jobId, device.id, job.action === "protect_master" ? "Original master protected" : "ProPresenter MP3 replaced and verified", now);
      return true;
    });
    if (!finish()) return reply.code(409).send({ error: "Music job is not in a completable state." });
    return { completed: true, status: "completed" };
  });

  app.post<{ Params: { jobId: string }; Body: { error?: unknown } }>("/api/v1/music-agent/jobs/:jobId/fail", async (request, reply) => {
    const device = authenticate(request, reply); if (!device) return;
    const message = cleanText(request.body?.error, 1000) ?? "Music agent reported an unspecified failure.";
    const now = new Date().toISOString();
    const changed = db.prepare("UPDATE music_jobs SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND claimed_by = ? AND status IN ('processing_master','processing_preview','processing_replace')").run(message, now, request.params.jobId, device.id);
    if (!changed.changes) return reply.code(409).send({ error: "This device does not own an active job." });
    db.prepare("INSERT INTO music_job_events (id, job_id, actor_type, actor_id, event_type, message, created_at) VALUES (?, ?, 'device', ?, 'failed', ?, ?)").run(randomUUID(), request.params.jobId, device.id, message, now);
    return { failed: true };
  });

  app.post<{ Params: { deviceId: string } }>("/api/v1/music-prep/devices/:deviceId/revoke", async (request, reply) => {
    if (!options.requireAdmin(request, reply)) return;
    const now = new Date().toISOString();
    const changed = db.prepare("UPDATE music_devices SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").run(now, request.params.deviceId);
    if (!changed.changes) return reply.code(404).send({ error: "Music agent not found." });
    return { revoked: true };
  });
}
