import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildApp } from "../src/app.js";
import { openDatabase } from "../src/database.js";

function createTestApp(databasePath = ":memory:") {
  return buildApp({
    databasePath,
    setupKey: "test-setup-key",
    pairingSecret: "test-pairing-secret-with-at-least-32-bytes",
    musicPairingSecret: "test-music-pairing-secret-with-at-least-32-bytes",
  });
}

test("health endpoint reports the local server status", async () => {
  const app = createTestApp();

  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/health",
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["x-frame-options"], "DENY");
    assert.match(response.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(response.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()");
    assert.deepEqual(response.json(), {
      status: "ok",
      service: "casa-painii-server",
      version: "0.1.0",
    });
  } finally {
    await app.close();
  }
});

test("service selector keeps upcoming plans ahead of old historical plans", async () => {
  const directory = mkdtempSync(join(tmpdir(), "casa-painii-service-order-"));
  const databasePath = join(directory, "church.sqlite");
  const database = openDatabase(databasePath);
  const now = new Date();
  const nowIso = now.toISOString();
  const insert = database.prepare(`
    INSERT INTO church_services (id, title, starts_at, status, source, external_id, created_at, updated_at)
    VALUES (?, ?, ?, 'planned', 'planning_center', ?, ?, ?)
  `);
  for (let index = 0; index < 110; index += 1) {
    const startsAt = new Date(now.getTime() - (index + 1) * 24 * 60 * 60 * 1000).toISOString();
    insert.run(`past-${index}`, `Past service ${index}`, startsAt, `pco-past-${index}`, nowIso, nowIso);
  }
  const futureId = "next-sunday";
  insert.run(futureId, "Next Sunday", new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(), "pco-next-sunday", nowIso, nowIso);

  const insertEvent = database.prepare(`
    INSERT INTO church_events (id, title, starts_at, status, source, external_id, created_at, updated_at)
    VALUES (?, ?, ?, 'planned', 'local', ?, ?, ?)
  `);
  for (let index = 0; index < 110; index += 1) {
    const startsAt = new Date(now.getTime() - (index + 1) * 24 * 60 * 60 * 1000).toISOString();
    insertEvent.run(`old-event-${index}`, `Old event ${index}`, startsAt, `local-old-event-${index}`, nowIso, nowIso);
  }
  const futureEventId = "upcoming-event";
  insertEvent.run(futureEventId, "Upcoming event", new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000).toISOString(), "local-upcoming-event", nowIso, nowIso);
  database.close();

  const app = createTestApp(databasePath);
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(setup.statusCode, 201);
    const headers = { cookie: String(setup.headers["set-cookie"]).split(";")[0] };
    const response = await app.inject({ method: "GET", url: "/api/v1/church/services", headers });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().services.length, 100);
    assert.equal(response.json().services[0].id, futureId);

    const events = await app.inject({ method: "GET", url: "/api/v1/church/events", headers });
    assert.equal(events.statusCode, 200);
    assert.equal(events.json().events.length, 100);
    assert.equal(events.json().events[0].id, futureEventId);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unknown API routes return 404", async () => {
  const app = createTestApp();

  try {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/not-a-route",
    });

    assert.equal(response.statusCode, 404);
  } finally {
    await app.close();
  }
});

test("first-run setup creates an operator and a session", async () => {
  const app = createTestApp();

  try {
    const before = await app.inject({ method: "GET", url: "/api/v1/setup/status" });
    assert.deepEqual(before.json(), { setupRequired: true });

    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "wrong", username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(invalid.statusCode, 403);

    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(setup.statusCode, 201);
    assert.equal(setup.json().authenticated, true);
    const cookie = setup.headers["set-cookie"];
    assert.ok(cookie);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);

    const after = await app.inject({ method: "GET", url: "/api/v1/setup/status" });
    assert.deepEqual(after.json(), { setupRequired: false });

    const session = await app.inject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: String(cookie).split(";")[0] },
    });
    assert.equal(session.json().authenticated, true);
    assert.equal(session.json().operator.username, "admin");
  } finally {
    await app.close();
  }
});

test("operator can log in and log out", async () => {
  const app = createTestApp();

  try {
    await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });

    const failedLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/session",
      payload: { username: "admin", password: "incorrect-password" },
    });
    assert.equal(failedLogin.statusCode, 401);

    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/session",
      payload: { username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().authenticated, true);

    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const logout = await app.inject({
      method: "DELETE",
      url: "/api/v1/auth/session",
      headers: { cookie },
    });
    assert.deepEqual(logout.json(), { authenticated: false });

    const session = await app.inject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie },
    });
    assert.equal(session.json().authenticated, false);
  } finally {
    await app.close();
  }
});

test("operator can pair a receiver and read its heartbeat state", async () => {
  const app = createTestApp();

  try {
    await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });

    const unauthenticatedList = await app.inject({ method: "GET", url: "/api/v1/devices" });
    assert.equal(unauthenticatedList.statusCode, 401);

    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/session",
      payload: { username: "admin", password: "a-very-long-test-password" },
    });
    const operatorCookie = String(login.headers["set-cookie"]).split(";")[0];

    const pairingCodeResponse = await app.inject({
      method: "POST",
      url: "/api/v1/devices/pairing-codes",
      headers: { cookie: operatorCookie },
    });
    assert.equal(pairingCodeResponse.statusCode, 201);
    const pairingCode = pairingCodeResponse.json().code as string;
    assert.match(pairingCode, /^\d{12}$/);

    const paired = await app.inject({
      method: "POST",
      url: "/api/v1/receiver/pair",
      payload: {
        code: pairingCode,
        deviceName: "Lobby Display",
        platform: "linux-x86_64",
        version: "0.1.0",
      },
    });
    assert.equal(paired.statusCode, 201);
    const credentials = paired.json() as { deviceId: string; deviceToken: string; heartbeatIntervalSeconds: number };
    assert.ok(credentials.deviceId);
    assert.ok(credentials.deviceToken);
    assert.equal(credentials.heartbeatIntervalSeconds, 15);

    const replay = await app.inject({
      method: "POST",
      url: "/api/v1/receiver/pair",
      payload: { code: pairingCode, deviceName: "Second Display" },
    });
    assert.equal(replay.statusCode, 403);

    const initialList = await app.inject({
      method: "GET",
      url: "/api/v1/devices",
      headers: { cookie: operatorCookie },
    });
    assert.equal(initialList.json().devices.length, 1);
    assert.equal(initialList.json().devices[0].status, "offline");

    const heartbeat = await app.inject({
      method: "POST",
      url: "/api/v1/receiver/heartbeat",
      headers: { authorization: `Bearer ${credentials.deviceToken}` },
      payload: {
        version: "0.1.1",
        platform: "linux-x86_64",
        uptimeSeconds: 120,
        playbackMode: "ndi",
        ndiSourceName: "Camera 1",
        ndiSources: [
          { name: "Camera 1", url: "ndi://camera-1.local" },
          { name: "Camera 2", url: "ndi://camera-2.local" },
        ],
      },
    });
    assert.equal(heartbeat.statusCode, 200);
    assert.equal(heartbeat.json().accepted, true);

    const updatedList = await app.inject({
      method: "GET",
      url: "/api/v1/devices",
      headers: { cookie: operatorCookie },
    });
    const device = updatedList.json().devices[0];
    assert.equal(device.status, "online");
    assert.equal(device.name, "Lobby Display");
    assert.equal(device.softwareVersion, "0.1.1");
    assert.equal(device.playbackMode, "ndi");
    assert.equal(device.ndiSourceName, "Camera 1");
    const unauthenticatedSources = await app.inject({ method: "GET", url: "/api/v1/sources" });
    assert.equal(unauthenticatedSources.statusCode, 401);

    const sourceInventory = await app.inject({
      method: "GET",
      url: "/api/v1/sources",
      headers: { cookie: operatorCookie },
    });
    assert.equal(sourceInventory.statusCode, 200);
    assert.equal(sourceInventory.json().sources.length, 2);
    assert.equal(sourceInventory.json().sources[0].name, "Camera 1");
    assert.equal(sourceInventory.json().sources[0].deviceCount, 1);
    assert.equal(sourceInventory.json().sources[0].devices[0].name, "Lobby Display");
    const unauthenticatedRevoke = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${credentials.deviceId}/revoke`,
    });
    assert.equal(unauthenticatedRevoke.statusCode, 401);

    const removeActive = await app.inject({
      method: "DELETE",
      url: `/api/v1/devices/${credentials.deviceId}`,
      headers: { cookie: operatorCookie },
    });
    assert.equal(removeActive.statusCode, 409);

    const revoke = await app.inject({
      method: "POST",
      url: `/api/v1/devices/${credentials.deviceId}/revoke`,
      headers: { cookie: operatorCookie },
    });
    assert.equal(revoke.statusCode, 200);
    assert.equal(revoke.json().revoked, true);

    const revokedHeartbeat = await app.inject({
      method: "POST",
      url: "/api/v1/receiver/heartbeat",
      headers: { authorization: `Bearer ${credentials.deviceToken}` },
      payload: { playbackMode: "ndi" },
    });
    assert.equal(revokedHeartbeat.statusCode, 401);

    const revokedList = await app.inject({
      method: "GET",
      url: "/api/v1/devices",
      headers: { cookie: operatorCookie },
    });
    assert.equal(revokedList.json().devices[0].credentialStatus, "revoked");

    const removeRevoked = await app.inject({
      method: "DELETE",
      url: `/api/v1/devices/${credentials.deviceId}`,
      headers: { cookie: operatorCookie },
    });
    assert.equal(removeRevoked.statusCode, 204);

    const afterRemoval = await app.inject({
      method: "GET",
      url: "/api/v1/devices",
      headers: { cookie: operatorCookie },
    });
    assert.equal(afterRemoval.json().devices.length, 0);
  } finally {
    await app.close();
  }
});






test("operator assigns a receiver source and fallback playlist; receiver sync is scoped to assigned media", async () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-assignment-test-"));
  const app = buildApp({
    databasePath: ":memory:",
    setupKey: "test-setup-key",
    pairingSecret: "test-pairing-secret-with-at-least-32-bytes",
    mediaDirectory: join(directory, "media"),
  });
  try {
    await app.inject({ method: "POST", url: "/api/v1/setup", payload: {
      setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password",
    }});
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: {
      username: "admin", password: "a-very-long-test-password",
    }});
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const codeResponse = await app.inject({ method: "POST", url: "/api/v1/devices/pairing-codes", headers: { cookie } });
    const paired = await app.inject({ method: "POST", url: "/api/v1/receiver/pair", payload: {
      code: codeResponse.json().code, deviceName: "Lobby", platform: "linux-x86_64", version: "0.1.0",
    }});
    const { deviceId, deviceToken } = paired.json() as { deviceId: string; deviceToken: string };
    const auth = { authorization: `Bearer ${deviceToken}` };

    const noAssignment = await app.inject({ method: "GET", url: "/api/v1/receiver/config", headers: auth });
    assert.equal(noAssignment.statusCode, 200);
    assert.equal(noAssignment.json().configVersion, 1);
    assert.equal(noAssignment.json().ndi.sourceName, null);
    assert.equal(noAssignment.json().fallbackPlaylistId, null);
    assert.equal((await app.inject({ method: "GET", url: "/api/v1/receiver/media-manifest", headers: auth })).json().items.length, 0);

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const upload = await app.inject({ method: "POST", url: "/api/v1/media", headers: {
      cookie, "content-type": "image/png", "x-veyra-filename": "Fallback.png",
    }, payload: png });
    const media = upload.json() as { id: string; sha256: string };
    const playlistResponse = await app.inject({ method: "POST", url: "/api/v1/playlists", headers: { cookie }, payload: { name: "Fallback" } });
    const playlistId = playlistResponse.json().id as string;
    const playlistUpdate = await app.inject({ method: "PUT", url: `/api/v1/playlists/${playlistId}`, headers: { cookie }, payload: {
      name: "Fallback", description: "", items: [{ mediaId: media.id, durationSeconds: 12 }],
    }});
    assert.equal(playlistUpdate.statusCode, 200);

    const invalidAssignment = await app.inject({ method: "PUT", url: `/api/v1/devices/${deviceId}/config`, headers: { cookie }, payload: {
      ndiSourceName: "Camera", ndiSourceAddress: null, fallbackPlaylistId: playlistId,
    }});
    assert.equal(invalidAssignment.statusCode, 400);
    const assigned = await app.inject({ method: "PUT", url: `/api/v1/devices/${deviceId}/config`, headers: { cookie }, payload: {
      ndiSourceName: "Camera 1", ndiSourceAddress: "ndi://camera-1.local", fallbackPlaylistId: playlistId,
    }});
    assert.equal(assigned.statusCode, 200);
    assert.equal(assigned.json().configVersion, 2);

    const receiverConfig = await app.inject({ method: "GET", url: "/api/v1/receiver/config", headers: auth });
    assert.deepEqual(receiverConfig.json(), {
      schemaVersion: 1, configVersion: 2,
      ndi: { sourceName: "Camera 1", sourceAddress: "ndi://camera-1.local" },
      fallbackPlaylistId: playlistId,
    });
    const manifest = await app.inject({ method: "GET", url: "/api/v1/receiver/media-manifest", headers: auth });
    assert.equal(manifest.statusCode, 200);
    assert.equal(manifest.json().items.length, 1);
    assert.equal(manifest.json().items[0].mediaId, media.id);
    assert.equal(manifest.json().items[0].sha256, media.sha256);
    assert.equal(manifest.json().items[0].durationSeconds, 12);
    assert.equal(manifest.json().playlistRevision, 2);

    const mediaDownload = await app.inject({ method: "GET", url: `/api/v1/receiver/media/${media.id}`, headers: auth });
    assert.equal(mediaDownload.statusCode, 200);
    assert.deepEqual(mediaDownload.rawPayload, png);
    const unauthenticatedDownload = await app.inject({ method: "GET", url: `/api/v1/receiver/media/${media.id}` });
    assert.equal(unauthenticatedDownload.statusCode, 401);

    const devices = await app.inject({ method: "GET", url: "/api/v1/devices", headers: { cookie } });
    assert.equal(devices.json().devices[0].assignedNdiSourceName, "Camera 1");
    assert.equal(devices.json().devices[0].fallbackPlaylistId, playlistId);

    const deletePlaylist = await app.inject({ method: "DELETE", url: `/api/v1/playlists/${playlistId}`, headers: { cookie } });
    assert.equal(deletePlaylist.statusCode, 204);
    const clearedConfig = await app.inject({ method: "GET", url: "/api/v1/receiver/config", headers: auth });
    assert.equal(clearedConfig.json().fallbackPlaylistId, null);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("media library validates image signatures and protects playlist references", async () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-media-test-"));
  const app = buildApp({
    databasePath: ":memory:",
    setupKey: "test-setup-key",
    pairingSecret: "test-pairing-secret-with-at-least-32-bytes",
    mediaDirectory: join(directory, "media"),
  });

  try {
    await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/session",
      payload: { username: "admin", password: "a-very-long-test-password" },
    });
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const invalidImage = await app.inject({
      method: "POST",
      url: "/api/v1/media",
      headers: { cookie, "content-type": "image/png" },
      payload: Buffer.from("not an image"),
    });
    assert.equal(invalidImage.statusCode, 415);

    const upload = await app.inject({
      method: "POST",
      url: "/api/v1/media",
      headers: {
        cookie,
        "content-type": "image/png",
        "x-veyra-filename": encodeURIComponent("../Lobby screen.png"),
      },
      payload: png,
    });
    assert.equal(upload.statusCode, 201);
    const media = upload.json() as { id: string; name: string; contentUrl: string; sizeBytes: number };
    assert.equal(media.name, ".._Lobby screen.png");
    assert.equal(media.sizeBytes, png.length);

    const content = await app.inject({
      method: "GET",
      url: media.contentUrl,
      headers: { cookie },
    });
    assert.equal(content.statusCode, 200);
    assert.equal(content.headers["content-type"], "image/png");
    assert.deepEqual(content.rawPayload, png);

    const createPlaylist = await app.inject({
      method: "POST",
      url: "/api/v1/playlists",
      headers: { cookie },
      payload: { name: "Lobby rotation", description: "Welcome screen sequence" },
    });
    assert.equal(createPlaylist.statusCode, 201);
    const playlistId = createPlaylist.json().id as string;

    const invalidPlaylist = await app.inject({
      method: "PUT",
      url: `/api/v1/playlists/${playlistId}`,
      headers: { cookie },
      payload: {
        name: "Lobby rotation",
        description: "",
        items: [{ mediaId: media.id, durationSeconds: 0 }],
      },
    });
    assert.equal(invalidPlaylist.statusCode, 400);

    const updatePlaylist = await app.inject({
      method: "PUT",
      url: `/api/v1/playlists/${playlistId}`,
      headers: { cookie },
      payload: {
        name: "Lobby rotation",
        description: "Welcome screen sequence",
        items: [{ mediaId: media.id, durationSeconds: 15 }],
      },
    });
    assert.equal(updatePlaylist.statusCode, 200);
    assert.equal(updatePlaylist.json().itemCount, 1);

    const playlist = await app.inject({
      method: "GET",
      url: `/api/v1/playlists/${playlistId}`,
      headers: { cookie },
    });
    assert.equal(playlist.json().items[0].durationSeconds, 15);
    assert.equal(playlist.json().items[0].mediaName, ".._Lobby screen.png");

    const blockedDelete = await app.inject({
      method: "DELETE",
      url: `/api/v1/media/${media.id}`,
      headers: { cookie },
    });
    assert.equal(blockedDelete.statusCode, 409);

    const deletePlaylist = await app.inject({
      method: "DELETE",
      url: `/api/v1/playlists/${playlistId}`,
      headers: { cookie },
    });
    assert.equal(deletePlaylist.statusCode, 204);

    const deleteMedia = await app.inject({
      method: "DELETE",
      url: `/api/v1/media/${media.id}`,
      headers: { cookie },
    });
    assert.equal(deleteMedia.statusCode, 204);

    const mediaList = await app.inject({
      method: "GET",
      url: "/api/v1/media",
      headers: { cookie },
    });
    assert.equal(mediaList.json().media.length, 0);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("backup command creates a consistent database and pairing-secret backup", () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-backup-test-"));
  const databasePath = join(directory, "source.sqlite");
  const pairingSecretPath = join(directory, "pairing-secret");
  const backupDirectory = join(directory, "backups");
  const mediaDirectory = join(directory, "media");

  try {
    const source = openDatabase(databasePath);
    source.close();
    writeFileSync(pairingSecretPath, "a".repeat(64) + "\n", { mode: 0o600 });
    mkdirSync(mediaDirectory, { mode: 0o700 });
    writeFileSync(join(mediaDirectory, "asset.bin"), Buffer.from([1, 2, 3, 4]), { mode: 0o600 });

    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/backup.ts", backupDirectory],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          VEYRA_DATABASE_PATH: databasePath,
          VEYRA_PAIRING_SECRET_PATH: pairingSecretPath,
          VEYRA_MEDIA_DIRECTORY: mediaDirectory,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);

    const files = readdirSync(backupDirectory);
    const manifestName = files.find((name) => name.endsWith(".json"));
    assert.ok(manifestName);
    const manifest = JSON.parse(readFileSync(join(backupDirectory, manifestName), "utf8")) as {
      databaseFile: string;
      pairingSecretFile: string;
      mediaDirectory: string;
      mediaFileCount: number;
      mediaBytes: number;
    };

    const backupDatabase = openDatabase(join(backupDirectory, manifest.databaseFile));
    try {
      assert.equal(backupDatabase.pragma("user_version", { simple: true }), 10);
    } finally {
      backupDatabase.close();
    }
    assert.equal(
      readFileSync(join(backupDirectory, manifest.pairingSecretFile), "utf8"),
      "a".repeat(64) + "\n",
    );
    assert.equal(statSync(join(backupDirectory, manifest.databaseFile)).mode & 0o777, 0o600);
    assert.equal(statSync(join(backupDirectory, manifest.pairingSecretFile)).mode & 0o777, 0o600);
    assert.equal(manifest.mediaFileCount, 1);
    assert.equal(manifest.mediaBytes, 4);
    assert.deepEqual(
      readFileSync(join(backupDirectory, manifest.mediaDirectory, "asset.bin")),
      Buffer.from([1, 2, 3, 4]),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("invalid pairing secret fails startup without leaking the database handle", () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-invalid-secret-"));
  const databasePath = join(directory, "veyra.sqlite");
  const pairingSecretPath = join(directory, "pairing-secret");

  try {
    writeFileSync(pairingSecretPath, "not-a-valid-secret", { mode: 0o600 });
    assert.throws(
      () => buildApp({ databasePath, setupKey: "test-setup-key", pairingSecretPath }),
      /pairing secret file is invalid/i,
    );

    const database = openDatabase(databasePath);
    database.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pairing secret is generated with restrictive permissions and remains stable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-pairing-secret-"));
  const databasePath = join(directory, "veyra.sqlite");
  const pairingSecretPath = join(directory, "pairing-secret");

  try {
    const firstApp = buildApp({
      databasePath,
      setupKey: "test-setup-key",
      pairingSecretPath,
    });
    await firstApp.close();

    const firstSecret = readFileSync(pairingSecretPath, "utf8");
    assert.match(firstSecret.trim(), /^[a-f0-9]{64}$/i);
    assert.equal(statSync(pairingSecretPath).mode & 0o777, 0o600);

    const secondApp = buildApp({
      databasePath,
      setupKey: "test-setup-key",
      pairingSecretPath,
    });
    await secondApp.close();
    assert.equal(readFileSync(pairingSecretPath, "utf8"), firstSecret);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("database files and containing directory are private", () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-private-db-"));
  const databaseDirectory = join(directory, "private-data");
  const databasePath = join(databaseDirectory, "veyra.sqlite");

  try {
    const database = openDatabase(databasePath);
    try {
      assert.equal(statSync(databaseDirectory).mode & 0o777, 0o700);
      assert.equal(statSync(databasePath).mode & 0o777, 0o600);
    } finally {
      database.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("database refuses shared system directories", () => {
  const temporaryDirectoryMode = statSync(tmpdir()).mode & 0o777;
  assert.throws(() => openDatabase(join(tmpdir(), "veyra-unsafe.sqlite")));
  assert.equal(statSync(tmpdir()).mode & 0o777, temporaryDirectoryMode);
});

test("database initializes a versioned schema", () => {
  const database = openDatabase(":memory:");

  try {
    assert.equal(database.pragma("user_version", { simple: true }), 10);
    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all() as Array<{ name: string }>;
    assert.deepEqual(
      tables.map((table) => table.name),
      ["church_events", "church_group_members", "church_groups", "church_service_items", "church_services", "devices", "media_assets", "operators", "pairing_codes", "playlist_items", "playlists", "propresenter_state", "service_assignment_times", "service_item_assignments", "service_live_state", "service_microphone_assignments", "service_people", "service_plan_assignments", "service_plan_teams", "service_plan_times", "service_positions", "service_team_leaders", "service_team_memberships", "service_teams", "sessions"],
    );
  } finally {
    database.close();
  }
});


test("schema 10 removes previously cached Planning Center profile fields", () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-people-privacy-"));
  const databasePath = join(directory, "veyra.sqlite");
  try {
    const legacy = openDatabase(databasePath);
    legacy.prepare("INSERT INTO service_people (id, external_id, display_name, first_name, last_name, photo_url, raw_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("person-local", "pco-123", "Anna Singer", "Anna", "Singer", "https://example.test/photo.jpg",
        JSON.stringify({ email: "private@example.com", phone_number: "123456789" }), "2026-11-21T00:00:00.000Z");
    legacy.pragma("user_version = 9");
    legacy.close();

    const migrated = openDatabase(databasePath, { allowEmptyDatabase: true });
    try {
      const person = migrated.prepare("SELECT display_name, photo_url, raw_json FROM service_people WHERE id = ?")
        .get("person-local") as { display_name: string; photo_url: string | null; raw_json: string };
      assert.deepEqual(person, { display_name: "Anna Singer", photo_url: null, raw_json: "{}" });
      assert.equal(migrated.pragma("user_version", { simple: true }), 10);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("database upgrades a populated version-one schema without losing devices", () => {
  const directory = mkdtempSync(join(tmpdir(), "veyra-migration-"));
  const databasePath = join(directory, "veyra.sqlite");

  try {
    const legacy = openDatabase(databasePath);
    legacy.prepare(
      "INSERT INTO operators (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
    ).run("operator-1", "admin", "test-hash", "2026-01-01T00:00:00.000Z");
    legacy.prepare(`
      INSERT INTO devices (
        id, name, device_token_hash, platform, software_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("device-1", "Lobby", "token-hash", "linux-x86_64", "0.1.0",
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    legacy.exec("DROP TRIGGER IF EXISTS devices_fallback_playlist_deleted");
    legacy.exec("DROP TABLE devices");
    legacy.exec(`
      CREATE TABLE devices (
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
      )
    `);
    legacy.prepare(`
      INSERT INTO devices (
        id, name, device_token_hash, platform, software_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("device-1", "Lobby", "token-hash", "linux-x86_64", "0.1.0",
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    legacy.exec("DROP TABLE playlist_items; DROP TABLE playlists; DROP TABLE media_assets;");
    legacy.pragma("user_version = 1");
    legacy.close();

    const migrated = openDatabase(databasePath);
    try {
      assert.equal(migrated.pragma("user_version", { simple: true }), 10);
      const device = migrated.prepare(
        "SELECT id, name, credential_revoked_at, discovered_sources_json FROM devices WHERE id = ?",
      ).get("device-1") as { id: string; name: string; credential_revoked_at: string | null; discovered_sources_json: string };
      assert.deepEqual(device, {
        id: "device-1",
        name: "Lobby",
        credential_revoked_at: null,
        discovered_sources_json: "[]",
      });
      const operatorCount = migrated.prepare("SELECT COUNT(*) AS count FROM operators").get() as { count: number };
      assert.equal(operatorCount.count, 1);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("secure cookie policy can be enforced by the HTTPS deployment", async () => {
  const app = buildApp({
    databasePath: ":memory:",
    setupKey: "test-setup-key",
    pairingSecret: "test-pairing-secret-with-at-least-32-bytes",
    secureCookies: true,
  });

  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: {
        setupKey: "test-setup-key",
        username: "admin",
        password: "a-very-long-test-password",
      },
    });

    assert.equal(response.statusCode, 201);
    assert.match(String(response.headers["set-cookie"]), /; Secure/i);

    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/session",
      payload: { username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers["set-cookie"]), /; Secure/i);
  } finally {
    await app.close();
  }
});


test("church staff, services, events and groups stay behind staff authentication", async () => {
  const app = createTestApp();

  try {
    const unauthorized = await app.inject({ method: "GET", url: "/api/v1/church/staff" });
    assert.equal(unauthorized.statusCode, 401);

    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(setup.statusCode, 201);
    const adminId = setup.json().operator.id as string;
    const cookie = String(setup.headers["set-cookie"]).split(";")[0];
    const headers = { cookie };

    const staff = await app.inject({
      method: "POST",
      url: "/api/v1/church/staff",
      headers,
      payload: {
        username: "media-team",
        displayName: "Media Team",
        password: "another-very-long-password",
        role: "production",
        department: "Media",
      },
    });
    assert.equal(staff.statusCode, 201);
    assert.equal(staff.json().role, "production");

    const staffList = await app.inject({ method: "GET", url: "/api/v1/church/staff", headers });
    assert.equal(staffList.statusCode, 200);
    assert.equal(staffList.json().staff.length, 2);

    const invalidStaffRole = await app.inject({
      method: "PATCH",
      url: `/api/v1/church/staff/${adminId}`,
      headers,
      payload: { role: "" },
    });
    assert.equal(invalidStaffRole.statusCode, 400);

    const selfRoleChange = await app.inject({
      method: "PATCH",
      url: `/api/v1/church/staff/${adminId}`,
      headers,
      payload: { role: "staff" },
    });
    assert.equal(selfRoleChange.statusCode, 400);

    const secondAdmin = await app.inject({
      method: "POST",
      url: "/api/v1/church/staff",
      headers,
      payload: { username: "admin-two", displayName: "Second Admin", password: "another-long-test-password", role: "admin" },
    });
    assert.equal(secondAdmin.statusCode, 201);

    const selfDeactivate = await app.inject({
      method: "PATCH",
      url: `/api/v1/church/staff/${adminId}`,
      headers,
      payload: { active: false },
    });
    assert.equal(selfDeactivate.statusCode, 400);

    const disableSecondAdmin = await app.inject({
      method: "PATCH",
      url: `/api/v1/church/staff/${secondAdmin.json().id}`,
      headers,
      payload: { active: false },
    });
    assert.equal(disableSecondAdmin.statusCode, 200);

    const disableLastAdmin = await app.inject({
      method: "PATCH",
      url: `/api/v1/church/staff/${adminId}`,
      headers,
      payload: { active: false },
    });
    assert.equal(disableLastAdmin.statusCode, 409);

    const localServiceCreation = await app.inject({
      method: "POST",
      url: "/api/v1/church/services",
      headers,
      payload: { title: "Sunday morning service", startsAt: "2026-12-01T10:00:00.000Z" },
    });
    assert.equal(localServiceCreation.statusCode, 404);
    const serviceList = await app.inject({ method: "GET", url: "/api/v1/church/services", headers });
    assert.deepEqual(serviceList.json().services, []);

    const event = await app.inject({
      method: "POST",
      url: "/api/v1/church/events",
      headers,
      payload: { title: "Christmas gathering", location: "Main hall" },
    });
    assert.equal(event.statusCode, 201);

    const invalidEventRange = await app.inject({
      method: "POST",
      url: "/api/v1/church/events",
      headers,
      payload: { title: "Invalid range", startsAt: "2026-12-02T12:00:00.000Z", endsAt: "2026-12-02T11:00:00.000Z" },
    });
    assert.equal(invalidEventRange.statusCode, 400);

    const invalidEventCapacity = await app.inject({
      method: "POST",
      url: "/api/v1/church/events",
      headers,
      payload: { title: "Invalid capacity", capacity: -1 },
    });
    assert.equal(invalidEventCapacity.statusCode, 400);

    const group = await app.inject({
      method: "POST",
      url: "/api/v1/church/groups",
      headers,
      payload: { name: "Youth study group", meetingDay: "Wednesday" },
    });
    assert.equal(group.statusCode, 201);

    const invalidGroupTime = await app.inject({
      method: "POST",
      url: "/api/v1/church/groups",
      headers,
      payload: { name: "Invalid time group", meetingTime: "25:61" },
    });
    assert.equal(invalidGroupTime.statusCode, 400);

    const overview = await app.inject({ method: "GET", url: "/api/v1/church/overview", headers });
    assert.equal(overview.statusCode, 200);
    assert.equal(overview.json().staffCount, 2);
    assert.equal(overview.json().upcomingServices, 0);
    assert.equal(overview.json().activeEvents, 1);
    assert.equal(overview.json().activeGroups, 1);
  } finally {
    await app.close();
  }
});

test("production operators can send only allowlisted ProPresenter commands", async () => {
  const app = createTestApp();
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.PROPRESENTER_URL;
  const requestedUrls: string[] = [];
  process.env.PROPRESENTER_URL = "http://127.0.0.1:1025";
  globalThis.fetch = async (input) => {
    requestedUrls.push(String(input));
    return new Response(null, { status: 200 });
  };

  try {
    await app.inject({ method: "POST", url: "/api/v1/setup", payload: {
      setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password",
    }});
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: {
      username: "admin", password: "a-very-long-test-password",
    }});
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const unauthenticated = await app.inject({
      method: "POST", url: "/api/v1/integrations/propresenter/command",
      payload: { action: "next" },
    });
    assert.equal(unauthenticated.statusCode, 401);

    const invalid = await app.inject({
      method: "POST", url: "/api/v1/integrations/propresenter/command",
      headers: { cookie }, payload: { action: "run_shell" },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(requestedUrls.length, 0);

    const next = await app.inject({
      method: "POST", url: "/api/v1/integrations/propresenter/command",
      headers: { cookie }, payload: { action: "next" },
    });
    assert.equal(next.statusCode, 200);
    assert.equal(next.json().success, true);
    assert.equal(requestedUrls[0], "http://127.0.0.1:1025/v1/presentation/active/next/trigger");

    const clear = await app.inject({
      method: "POST", url: "/api/v1/integrations/propresenter/command",
      headers: { cookie }, payload: { action: "clear_slide" },
    });
    assert.equal(clear.statusCode, 200);
    assert.equal(requestedUrls[1], "http://127.0.0.1:1025/v1/clear/layer/slide");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.PROPRESENTER_URL;
    else process.env.PROPRESENTER_URL = originalUrl;
    await app.close();
  }
});

test("Planning Center sync imports service plans and replaces changed service orders", async () => {
  const app = createTestApp();
  const originalFetch = globalThis.fetch;
  const originalAppId = process.env.PLANNING_CENTER_APP_ID;
  const originalSecret = process.env.PLANNING_CENTER_SECRET;
  let currentItems: Array<{ id: string; attributes: Record<string, unknown> }> = [
    { id: "item-1", attributes: { title: "Welcome", sequence: 1, item_type: "other" } },
    { id: "item-2", attributes: { title: "Worship", sequence: 2, item_type: "song" } },
  ];
  process.env.PLANNING_CENTER_APP_ID = "test-client";
  process.env.PLANNING_CENTER_SECRET = "test-secret";
  globalThis.fetch = async (input) => {
    const url = String(input);
    let data: unknown[] = [];
    let links: { next?: string | null } | undefined;
    if (url.includes("/people/v2/people") && !url.includes("offset=100")) {
      data = [{ id: "person-a", type: "Person", attributes: { first_name: "Anna", last_name: "Singer", email: "private@example.com", phone_number: "123456789" } }];
      links = { next: "/people/v2/people?per_page=100&offset=100" };
    } else if (url.includes("/people/v2/people?per_page=100&offset=100")) {
      data = [{ id: "person-b", type: "Person", attributes: { first_name: "Mihai", last_name: "Vocal", email: "private2@example.com" } }];
    } else if (url.endsWith("/service_types?per_page=100")) {
      data = [{ id: "type-1", attributes: { name: "Sunday Service" } }];
    } else if (url.includes("/service_types/type-1/plans?filter=future")) {
      data = [{ id: "plan-1", attributes: { title: "Sunday Worship", sort_date: "2026-11-22T10:00:00Z" } }];
    } else if (url.includes("/service_types/type-1/plans/plan-1/items")) {
      data = currentItems;
    }
    return new Response(JSON.stringify({ data, links }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    await app.inject({ method: "POST", url: "/api/v1/setup", payload: {
      setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password",
    }});
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: {
      username: "admin", password: "a-very-long-test-password",
    }});
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const firstSync = await app.inject({
      method: "POST", url: "/api/v1/integrations/planning-center/sync",
      headers: { cookie },
    });
    assert.equal(firstSync.statusCode, 200);
    assert.equal(firstSync.json().imported, 1);
    assert.equal(firstSync.json().itemsImported, 2);
    assert.equal(firstSync.json().peopleImported, 2);

    const directory = await app.inject({ method: "GET", url: "/api/v1/church/people", headers: { cookie } });
    assert.equal(directory.statusCode, 200);
    assert.equal(directory.json().total, 2);
    assert.deepEqual(directory.json().people.map((person: { displayName: string }) => person.displayName), ["Anna Singer", "Mihai Vocal"]);
    assert.equal(JSON.stringify(directory.json()).includes("private@example.com"), false);
    assert.equal(JSON.stringify(directory.json()).includes("123456789"), false);

    const services = await app.inject({
      method: "GET", url: "/api/v1/church/services", headers: { cookie },
    });
    assert.equal(services.json().services.length, 1);
    const serviceId = services.json().services[0].id as string;
    assert.equal(services.json().services[0].itemCount, 2);

    currentItems = [
      { id: "item-2", attributes: { title: "Worship updated", sequence: 1, item_type: "song" } },
    ];
    const secondSync = await app.inject({
      method: "POST", url: "/api/v1/integrations/planning-center/sync",
      headers: { cookie },
    });
    assert.equal(secondSync.statusCode, 200);
    assert.equal(secondSync.json().itemsImported, 1);

    const order = await app.inject({
      method: "GET", url: `/api/v1/church/services/${serviceId}/items`, headers: { cookie },
    });
    assert.equal(order.json().items.length, 1);
    assert.equal(order.json().items[0].title, "Worship updated");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalAppId === undefined) delete process.env.PLANNING_CENTER_APP_ID;
    else process.env.PLANNING_CENTER_APP_ID = originalAppId;
    if (originalSecret === undefined) delete process.env.PLANNING_CENTER_SECRET;
    else process.env.PLANNING_CENTER_SECRET = originalSecret;
    await app.close();
  }
});

test("ProPresenter live status reads the documented nested slide index and slide text", async () => {
  const app = createTestApp();
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.PROPRESENTER_URL;
  const originalAppId = process.env.PLANNING_CENTER_APP_ID;
  const originalSecret = process.env.PLANNING_CENTER_SECRET;
  process.env.PROPRESENTER_URL = "http://127.0.0.1:1025";
  globalThis.fetch = async (input) => {
    const url = String(input);
    const payload = url.endsWith("/version")
      ? { version: "17.0.0" }
      : url.endsWith("/v1/presentation/active")
        ? { presentation: { name: "Sunday Worship" } }
        : url.endsWith("/v1/status/slide")
          ? { current: { text: "Amazing Grace", notes: "Start quietly", uuid: "current-id" }, next: { text: "Build My Life", notes: "", uuid: "next-id" } }
          : { presentation: { index: 3, presentation_id: { uuid: "presentation-id" } } };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    await app.inject({ method: "POST", url: "/api/v1/setup", payload: {
      setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password",
    }});
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: {
      username: "admin", password: "a-very-long-test-password",
    }});
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const live = await app.inject({
      method: "GET", url: "/api/v1/integrations/propresenter/live", headers: { cookie },
    });
    assert.equal(live.statusCode, 200);
    assert.equal(live.json().connected, true);
    assert.equal(live.json().slideIndex, 3);
    assert.equal(live.json().slide.current.text, "Amazing Grace");
    assert.equal(live.json().slide.next.text, "Build My Life");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.PROPRESENTER_URL;
    else process.env.PROPRESENTER_URL = originalUrl;
    await app.close();
  }
});


test("Planning Center sync imports teams, positions, people, scheduled roles, service times and item assignments", async () => {
  const app = createTestApp();
  const originalFetch = globalThis.fetch;
  const originalAppId = process.env.PLANNING_CENTER_APP_ID;
  const originalSecret = process.env.PLANNING_CENTER_SECRET;
  const originalProPresenterUrl = process.env.PROPRESENTER_URL;
  process.env.PLANNING_CENTER_APP_ID = "test-client";
  process.env.PLANNING_CENTER_SECRET = "test-secret";
  process.env.PROPRESENTER_URL = "http://127.0.0.1:1025";

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "http://127.0.0.1:1025/version") return new Response(JSON.stringify({ version: "17.0.0" }), { headers: { "content-type": "application/json" } });
    if (url === "http://127.0.0.1:1025/v1/presentation/active") return new Response(JSON.stringify({ presentation: { name: "Amazing Grace" } }), { headers: { "content-type": "application/json" } });
    if (url === "http://127.0.0.1:1025/v1/status/slide") return new Response(JSON.stringify({ current: { text: "Amazing grace, how sweet the sound", uuid: "slide-uuid" } }), { headers: { "content-type": "application/json" } });
    if (url === "http://127.0.0.1:1025/v1/presentation/slide_index") return new Response(JSON.stringify({ presentation: { index: 2 } }), { headers: { "content-type": "application/json" } });
    let document: { data?: unknown; included?: unknown[]; links?: { next?: string | null } } = { data: [] };
    if (url === "https://api.planningcenteronline.com/people/v2/people?per_page=100") {
      document.data = [{ id: "person-1", type: "Person", attributes: { first_name: "Alice", last_name: "Singer", email: "alice@example.test", phone_number: "555-0100" } },
        { id: "person-directory-only", type: "Person", attributes: { first_name: "Directory", last_name: "Only", email: "private@example.test", phone_number: "555-0101" } }];
      document.links = { next: "/people/v2/people?per_page=100&offset=100" };
    } else if (url.endsWith("/people/v2/people?per_page=100&offset=100")) {
      document.data = [{ id: "person-directory-page-2", type: "Person", attributes: { first_name: "Second", last_name: "Page", email: "second@example.test", phone_number: "555-0102" } }];
    } else if (url.endsWith("/service_types?per_page=100")) {
      document.data = [{ id: "type-1", type: "ServiceType", attributes: { name: "Sunday Service" } }];
      document.links = { next: "/services/v2/service_types?per_page=100&offset=100" };
    } else if (url.endsWith("/service_types?per_page=100&offset=100")) {
      document.data = [{ id: "type-2", type: "ServiceType", attributes: { name: "Midweek" } }];
    } else if (url.endsWith("/service_types/type-1/teams?per_page=100")) {
      document.data = [{ id: "team-1", type: "Team", attributes: { name: "Voci", sequence: 1 } }];
    } else if (url.endsWith("/teams/team-1/team_leaders?include=people&per_page=100")) {
      document.data = [{ id: "leader-1", type: "TeamLeader", relationships: { person: { data: { type: "Person", id: "person-2" } }, team: { data: { type: "Team", id: "team-1" } } } }];
      document.included = [{ id: "person-2", type: "Person", attributes: { first_name: "Bob", last_name: "Teamlead" } }];
    } else if (url.endsWith("/teams/team-1/team_positions?per_page=100")) {
      document.data = [{ id: "position-1", type: "TeamPosition", attributes: { name: "Vocals", sequence: 1 }, relationships: { team: { data: { type: "Team", id: "team-1" } } } }];
    } else if (url.endsWith("/person_team_position_assignments?include=person&per_page=100")) {
      document.data = [{ id: "membership-1", type: "PersonTeamPositionAssignment", attributes: { schedule_preference: "Every week" }, relationships: { person: { data: { type: "Person", id: "person-1" } } } }];
      document.included = [{ id: "person-1", type: "Person", attributes: { first_name: "Alice", last_name: "Singer" } }];
    } else if (url.endsWith("/service_types/type-1/plans?filter=future&per_page=100")) {
      document.data = [{ id: "plan-1", type: "Plan", attributes: { title: "Sunday Worship", sort_date: "2026-11-22T10:00:00Z" } }];
    } else if (url.endsWith("/items?include=song,arrangement&per_page=100")) {
      document.data = [{ id: "item-1", type: "Item", attributes: { title: "Amazing Grace", sequence: 1, item_type: "song", length: 240, description: "Start softly" }, relationships: { song: { data: { type: "Song", id: "song-1" } } } }];
      document.included = [{ id: "song-1", type: "Song", attributes: { title: "Amazing Grace" } }];
    } else if (url.endsWith("/team_members?include=person,team&per_page=100")) {
      document.data = [
        { id: "plan-person-1", type: "PlanPerson", attributes: { name: "Alice Singer", team_position_name: "Vocals", status: "confirmed", notes: "Arrive early" }, relationships: { person: { data: { type: "Person", id: "person-1" } }, team: { data: { type: "Team", id: "team-1" } }, times: { data: [{ type: "PlanTime", id: "time-1" }] } } },
        { id: "plan-person-pastor", type: "PlanPerson", attributes: { name: "Pastor Sam", team_position_name: "Pastor", status: "confirmed" }, relationships: { person: { data: { type: "Person", id: "person-3" } }, team: { data: { type: "Team", id: "team-2" } } } },
      ];
      document.included = [
        { id: "person-1", type: "Person", attributes: { first_name: "Alice", last_name: "Singer" } },
        { id: "person-3", type: "Person", attributes: { first_name: "Pastor", last_name: "Sam" } },
        { id: "team-1", type: "Team", attributes: { name: "Voci", sequence: 1 } },
        { id: "team-2", type: "Team", attributes: { name: "Pastoral", sequence: 2 } },
      ];
    } else if (url.endsWith("/plan_times?per_page=100")) {
      document.data = [{ id: "time-1", type: "PlanTime", attributes: { name: "Sunday 10:00", starts_at: "2026-11-22T10:00:00Z", ends_at: "2026-11-22T11:30:00Z", time_type: "service" } }];
    } else if (url.endsWith("/signup_teams?per_page=100")) {
      document.data = [{ id: "team-1", type: "Team", attributes: { name: "Voci", sequence: 1 } }];
    } else if (url.includes("/item_assignments?per_page=100")) {
      document.data = [
        { id: "item-assignment-person", type: "ItemAssignment", attributes: { assignable_type: "Person" }, relationships: { assignable: { data: { type: "Person", id: "person-1" } } } },
        { id: "item-assignment-position", type: "ItemAssignment", attributes: { assignable_type: "TeamPosition" }, relationships: { assignable: { data: { type: "TeamPosition", id: "position-1" } } } },
      ];
    }
    return new Response(JSON.stringify(document), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    await app.inject({ method: "POST", url: "/api/v1/setup", payload: {
      setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password",
    }});
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: {
      username: "admin", password: "a-very-long-test-password",
    }});
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const headers = { cookie };

    const sync = await app.inject({ method: "POST", url: "/api/v1/integrations/planning-center/sync", headers });
    assert.equal(sync.statusCode, 200, sync.body);
    assert.equal(sync.json().imported, 1);
    assert.equal(sync.json().serviceTypes, 2);
    assert.equal(sync.json().scheduledAssignmentsImported, 2);
    assert.equal(sync.json().itemAssignmentsImported, 2);
    assert.equal(sync.json().peopleImported, 3);

    const peopleDirectory = await app.inject({ method: "GET", url: "/api/v1/church/people", headers });
    assert.equal(peopleDirectory.statusCode, 200, peopleDirectory.body);
    assert.equal(peopleDirectory.json().total, 5); // Three directory records, one team leader and one plan-scheduled pastor.
    const directoryOnly = peopleDirectory.json().people.find((person: { externalId: string }) => person.externalId === "person-directory-only");
    assert.equal(directoryOnly.displayName, "Directory Only");
    assert.deepEqual(directoryOnly.teams, []);
    assert.deepEqual(Object.keys(directoryOnly).sort(), ["displayName", "externalId", "id", "teams"]);
    assert.equal(peopleDirectory.json().people.some((person: { displayName: string }) => person.displayName === "Second Page"), true);

    const services = await app.inject({ method: "GET", url: "/api/v1/church/services", headers });
    const serviceId = services.json().services[0].id as string;
    const workspace = await app.inject({ method: "GET", url: `/api/v1/church/services/${serviceId}/workspace`, headers });
    assert.equal(workspace.statusCode, 200, workspace.body);
    assert.equal(workspace.json().teams[0].name, "Voci");
    assert.equal(workspace.json().teams[0].leaders[0], "Bob Teamlead");
    assert.equal(workspace.json().assignments.some((person: { personName: string }) => person.personName === "Alice Singer"), true);
    assert.equal(workspace.json().assignments.find((person: { personName: string }) => person.personName === "Alice Singer").positionName, "Vocals");
    assert.equal(workspace.json().assignments.find((person: { personName: string }) => person.personName === "Alice Singer").status, "Confirmed");
    assert.equal(workspace.json().times[0].name, "Sunday 10:00");
    assert.equal(workspace.json().items[0].songExternalId, "song-1");
    assert.equal(workspace.json().items[0].assignments.length, 2);

    const emptyMicAssignments = await app.inject({
      method: "GET", url: `/api/v1/church/services/${serviceId}/microphones`, headers,
    });
    assert.equal(emptyMicAssignments.statusCode, 200);
    assert.deepEqual(emptyMicAssignments.json().assignments, []);

    const singer = workspace.json().assignments.find((person: { personName: string }) => person.personName === "Alice Singer");
    const pastor = workspace.json().assignments.find((person: { personName: string }) => person.personName === "Pastor Sam");
    assert.ok(singer);
    assert.ok(pastor);

    const saveMicAssignments = await app.inject({
      method: "PUT",
      url: `/api/v1/church/services/${serviceId}/microphones`,
      headers,
      payload: { assignments: [
        { slotKey: "mic-1", personId: singer.personId },
        { slotKey: "headset", personId: pastor.personId },
      ] },
    });
    assert.equal(saveMicAssignments.statusCode, 200, saveMicAssignments.body);
    assert.deepEqual(saveMicAssignments.json().assignments.map((item: { personName: string }) => item.personName).sort(), ["Alice Singer", "Pastor Sam"]);

    const pastorOnSingerMic = await app.inject({
      method: "PUT",
      url: `/api/v1/church/services/${serviceId}/microphones`,
      headers,
      payload: { assignments: [{ slotKey: "mic-1", personId: pastor.personId }] },
    });
    assert.equal(pastorOnSingerMic.statusCode, 400);

    const duplicateMicPerson = await app.inject({
      method: "PUT",
      url: `/api/v1/church/services/${serviceId}/microphones`,
      headers,
      payload: { assignments: [
        { slotKey: "mic-1", personId: singer.personId },
        { slotKey: "headset", personId: singer.personId },
      ] },
    });
    assert.equal(duplicateMicPerson.statusCode, 409);

    const unscheduledMicPerson = await app.inject({
      method: "PUT",
      url: `/api/v1/church/services/${serviceId}/microphones`,
      headers,
      payload: { assignments: [{ slotKey: "mic-1", personId: "not-scheduled" }] },
    });
    assert.equal(unscheduledMicPerson.statusCode, 400);

    const directory = await app.inject({ method: "GET", url: "/api/v1/church/teams", headers });
    assert.equal(directory.statusCode, 200);
    assert.equal(directory.json().teams[0].name, "Voci");
    assert.equal(directory.json().teams[0].leaders[0], "Bob Teamlead");
    assert.equal(directory.json().teams[0].positions[0].name, "Vocals");
    assert.equal(directory.json().teams[0].positions[0].members[0].personName, "Alice Singer");

    const live = await app.inject({ method: "GET", url: `/api/v1/integrations/propresenter/live?serviceId=${serviceId}`, headers });
    assert.equal(live.statusCode, 200);
    assert.equal(live.json().connected, true);
    assert.equal(live.json().rundownMatch.status, "matched");
    assert.equal(live.json().rundownMatch.itemId, workspace.json().items[0].id);
    assert.equal(live.json().rundownMatch.matchMethod, "exact_presentation_title");

    globalThis.fetch = async (input) => {
      const url = String(input);
      const payload = url.endsWith("/version") ? { version: "17.0.0" }
        : url.endsWith("/v1/presentation/active") ? { presentation: { name: "Sunday Service" } }
        : url.endsWith("/v1/status/slide") ? { current: { text: "Amazing Grace, how sweet the sound" } }
        : { presentation: { index: 3 } };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    };
    const lyricOnly = await app.inject({ method: "GET", url: `/api/v1/integrations/propresenter/live?serviceId=${serviceId}`, headers });
    assert.equal(lyricOnly.json().rundownMatch.status, "unmatched");
    assert.equal(lyricOnly.json().rundownMatch.itemId, null);

    const updatedWorkspace = await app.inject({ method: "GET", url: `/api/v1/church/services/${serviceId}/workspace`, headers });
    assert.equal(updatedWorkspace.json().live.matchedItemId, null);
    assert.equal(updatedWorkspace.json().live.message.includes("does not exactly match"), true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalAppId === undefined) delete process.env.PLANNING_CENTER_APP_ID;
    else process.env.PLANNING_CENTER_APP_ID = originalAppId;
    if (originalSecret === undefined) delete process.env.PLANNING_CENTER_SECRET;
    else process.env.PLANNING_CENTER_SECRET = originalSecret;
    if (originalProPresenterUrl === undefined) delete process.env.PROPRESENTER_URL;
    else process.env.PROPRESENTER_URL = originalProPresenterUrl;
    await app.close();
  }
});

test("ProPresenter does not guess when a song title is duplicated in the rundown", async () => {
  const app = createTestApp();
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.PROPRESENTER_URL;
  const originalAppId = process.env.PLANNING_CENTER_APP_ID;
  const originalSecret = process.env.PLANNING_CENTER_SECRET;
  process.env.PROPRESENTER_URL = "http://127.0.0.1:1025";
  globalThis.fetch = async (input) => {
    const url = String(input);
    const payload = url.endsWith("/version") ? { version: "17.0.0" }
      : url.endsWith("/v1/presentation/active") ? { name: "Amazing Grace" }
      : url.endsWith("/v1/status/slide") ? { current: { text: "Amazing Grace" } }
      : { presentation: { index: 1 } };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await app.inject({ method: "POST", url: "/api/v1/setup", payload: {
      setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password",
    }});
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/session", payload: {
      username: "admin", password: "a-very-long-test-password",
    }});
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    process.env.PLANNING_CENTER_APP_ID = "test-client";
    process.env.PLANNING_CENTER_SECRET = "test-secret";
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/service_types?per_page=100")) return new Response(JSON.stringify({ data: [{ id: "type-1", attributes: { name: "Sunday" } }] }));
      if (url.endsWith("/service_types/type-1/teams?per_page=100")) return new Response(JSON.stringify({ data: [] }));
      if (url.endsWith("/service_types/type-1/plans?filter=future&per_page=100")) return new Response(JSON.stringify({ data: [{ id: "plan-1", attributes: { title: "Sunday", sort_date: "2026-11-22T10:00:00Z" } }] }));
      if (url.endsWith("/items?include=song,arrangement&per_page=100")) return new Response(JSON.stringify({ data: [
        { id: "song-a", attributes: { title: "Amazing Grace", item_type: "song", sequence: 1 } },
        { id: "song-b", attributes: { title: "Amazing Grace", item_type: "song", sequence: 2 } },
      ] }));
      return new Response(JSON.stringify({ data: [] }));
    };
    const sync = await app.inject({ method: "POST", url: "/api/v1/integrations/planning-center/sync", headers: { cookie } });
    assert.equal(sync.statusCode, 200, sync.body);
    const importedServices = await app.inject({ method: "GET", url: "/api/v1/church/services", headers: { cookie } });
    const importedServiceId = importedServices.json().services[0].id as string;
    globalThis.fetch = async (input) => {
      const url = String(input);
      const payload = url.endsWith("/version") ? { version: "17.0.0" }
        : url.endsWith("/v1/presentation/active") ? { name: "Amazing Grace" }
        : url.endsWith("/v1/status/slide") ? { current: { text: "Amazing Grace" } }
        : { presentation: { index: 1 } };
      return new Response(JSON.stringify(payload));
    };
    const live = await app.inject({ method: "GET", url: `/api/v1/integrations/propresenter/live?serviceId=${importedServiceId}`, headers: { cookie } });
    assert.equal(live.json().rundownMatch.status, "ambiguous");
    assert.equal(live.json().rundownMatch.itemId, null);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.PROPRESENTER_URL;
    else process.env.PROPRESENTER_URL = originalUrl;
    if (originalAppId === undefined) delete process.env.PLANNING_CENTER_APP_ID;
    else process.env.PLANNING_CENTER_APP_ID = originalAppId;
    if (originalSecret === undefined) delete process.env.PLANNING_CENTER_SECRET;
    else process.env.PLANNING_CENTER_SECRET = originalSecret;
    await app.close();
  }
});


test("Music Prep pairing issues a one-time credential and authenticates the local agent", async () => {
  const app = createTestApp();
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    assert.equal(setup.statusCode, 201);
    const cookie = String(setup.headers["set-cookie"]).split(";")[0];
    const headers = { cookie };

    const pairing = await app.inject({ method: "POST", url: "/api/v1/music-prep/pairing-codes", headers });
    assert.equal(pairing.statusCode, 201);
    const code = pairing.json().code as string;
    assert.match(code, /^\d{12}$/);

    const paired = await app.inject({
      method: "POST",
      url: "/api/v1/music-agent/pair",
      payload: { code, deviceName: "ProPresenter Mac mini", platform: "macOS", version: "test" },
    });
    assert.equal(paired.statusCode, 201);
    const credential = paired.json();
    assert.equal(typeof credential.deviceToken, "string");

    const reused = await app.inject({
      method: "POST",
      url: "/api/v1/music-agent/pair",
      payload: { code, deviceName: "Second attempt" },
    });
    assert.equal(reused.statusCode, 403);

    const heartbeat = await app.inject({
      method: "POST",
      url: "/api/v1/music-agent/heartbeat",
      headers: { authorization: "Bearer " + credential.deviceToken },
      payload: { version: "test" },
    });
    assert.equal(heartbeat.statusCode, 200);

    const synced = await app.inject({
      method: "POST",
      url: "/api/v1/music-agent/assets/sync",
      headers: { authorization: "Bearer " + credential.deviceToken },
      payload: { assets: [{
        agentAssetId: "a".repeat(20),
        displayName: "intro sound.mp3",
        fileSha256: "b".repeat(64),
        sizeBytes: 12000,
        durationSeconds: 30,
        sampleRate: 44100,
        channels: 2,
        masterReady: false,
      }] },
    });
    assert.equal(synced.statusCode, 200);

    const listed = await app.inject({ method: "GET", url: "/api/v1/music-prep/assets", headers });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().assets.length, 1);
    assert.equal(listed.json().assets[0].displayName, "intro sound.mp3");
    assert.equal(listed.json().assets[0].registered, false);

    const registered = await app.inject({
      method: "POST",
      url: "/api/v1/music-prep/assets/" + listed.json().assets[0].id + "/register",
      headers,
    });
    assert.equal(registered.statusCode, 200);
    const protectedMaster = await app.inject({
      method: "POST",
      url: "/api/v1/music-prep/assets/" + listed.json().assets[0].id + "/protect-master",
      headers,
    });
    assert.equal(protectedMaster.statusCode, 201);

    const claimed = await app.inject({
      method: "POST",
      url: "/api/v1/music-agent/jobs/claim",
      headers: { authorization: "Bearer " + credential.deviceToken },
      payload: {},
    });
    assert.equal(claimed.statusCode, 200);
    assert.equal(claimed.json().job.phase, "protect_master");

    const completed = await app.inject({
      method: "POST",
      url: "/api/v1/music-agent/jobs/" + protectedMaster.json().jobId + "/complete",
      headers: { authorization: "Bearer " + credential.deviceToken },
      payload: {},
    });
    assert.equal(completed.statusCode, 200);
  } finally {
    await app.close();
  }
});


test("Planning Center sync rejects a concurrent second sync request", async () => {
  const previousAppId = process.env.PLANNING_CENTER_APP_ID;
  const previousSecret = process.env.PLANNING_CENTER_SECRET;
  const originalFetch = globalThis.fetch;
  process.env.PLANNING_CENTER_APP_ID = "test-app-id";
  process.env.PLANNING_CENTER_SECRET = "test-app-secret";
  let releaseFetch!: () => void;
  let markStarted!: () => void;
  const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
  const firstFetchStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/people/v2/people?")) {
      markStarted();
      await fetchGate;
      return new Response(JSON.stringify({ data: [], links: {} }), { status: 200 });
    }
    if (url.includes("/services/v2/service_types?")) {
      return new Response(JSON.stringify({ data: [], links: {} }), { status: 200 });
    }
    throw new Error("Unexpected mocked Planning Center request: " + url);
  }) as typeof fetch;

  const app = createTestApp();
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    const headers = { cookie: String(setup.headers["set-cookie"]).split(";")[0] };
    const firstRequest = app.inject({ method: "POST", url: "/api/v1/integrations/planning-center/sync", headers });
    await firstFetchStarted;
    const secondResponse = await app.inject({ method: "POST", url: "/api/v1/integrations/planning-center/sync", headers });
    assert.equal(secondResponse.statusCode, 409);
    releaseFetch();
    const firstResponse = await firstRequest;
    assert.equal(firstResponse.statusCode, 200);
  } finally {
    releaseFetch();
    await app.close();
    globalThis.fetch = originalFetch;
    if (previousAppId === undefined) delete process.env.PLANNING_CENTER_APP_ID;
    else process.env.PLANNING_CENTER_APP_ID = previousAppId;
    if (previousSecret === undefined) delete process.env.PLANNING_CENTER_SECRET;
    else process.env.PLANNING_CENTER_SECRET = previousSecret;
  }
});


test("Planning Center service sync imports the selected arrangement key for Music Prep", async () => {
  const previousAppId = process.env.PLANNING_CENTER_APP_ID;
  const previousSecret = process.env.PLANNING_CENTER_SECRET;
  const originalFetch = globalThis.fetch;
  process.env.PLANNING_CENTER_APP_ID = "test-app-id";
  process.env.PLANNING_CENTER_SECRET = "test-app-secret";
  const empty = { data: [], included: [], links: {} };
  const responses: Array<[string, unknown]> = [
    ["/people/v2/people?", empty],
    ["/services/v2/service_types?per_page=100", { data: [{ type: "ServiceType", id: "type-1", attributes: { name: "Sunday Service" } }], links: {} }],
    ["/service_types/type-1/teams?", empty],
    ["/service_types/type-1/plans?", { data: [{ type: "Plan", id: "plan-1", attributes: { series_title: "Sunday Gathering", sort_date: "2026-12-06T09:00:00+02:00" } }], links: {} }],
    ["/plans/plan-1/items?", {
      data: [{
        type: "Item", id: "item-1",
        attributes: { title: "First Song", item_type: "song", sequence: 1, length: 300 },
        relationships: {
          song: { data: { type: "Song", id: "song-1" } },
          arrangement: { data: { type: "Arrangement", id: "arrangement-1" } },
          key: { data: { type: "Key", id: "key-1" } },
        },
      }, {
        type: "Item", id: "item-2",
        attributes: { title: "Second Song", item_type: "song", sequence: 2, length: 240 },
        relationships: {
          song: { data: { type: "Song", id: "song-2" } },
          arrangement: { data: { type: "Arrangement", id: "arrangement-2" } },
          key: { data: { type: "Key", id: "key-2" } },
        },
      }],
      included: [
        { type: "Key", id: "key-1", attributes: { starting_key: "D", starting_minor: false, ending_key: "D", ending_minor: false } },
        { type: "Key", id: "key-2", attributes: { starting_key: "Bbm", starting_minor: true, ending_key: "C", ending_minor: false } },
      ],
      links: {},
    }],
    ["/plans/plan-1/team_members?", empty],
    ["/plans/plan-1/plan_times?", empty],
    ["/plans/plan-1/signup_teams?", empty],
    ["/items/item-1/item_assignments?", empty],
    ["/items/item-2/item_assignments?", empty],
  ];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const match = responses.find(([suffix]) => url.includes(suffix));
    if (!match) throw new Error("Unexpected mocked Planning Center request: " + url);
    return new Response(JSON.stringify(match[1]), { status: 200 });
  }) as typeof fetch;

  const app = createTestApp();
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/setup",
      payload: { setupKey: "test-setup-key", username: "admin", password: "a-very-long-test-password" },
    });
    const headers = { cookie: String(setup.headers["set-cookie"]).split(";")[0] };
    const sync = await app.inject({ method: "POST", url: "/api/v1/integrations/planning-center/sync", headers });
    assert.equal(sync.statusCode, 200);
    const services = await app.inject({ method: "GET", url: "/api/v1/church/services", headers });
    const serviceId = services.json().services[0].id as string;
    const workspace = await app.inject({ method: "GET", url: "/api/v1/church/services/" + serviceId + "/workspace", headers });
    assert.equal(workspace.statusCode, 200);
    assert.equal(workspace.json().items[0].title, "First Song");
    assert.equal(workspace.json().items[0].songKey, "D");
    assert.equal(workspace.json().items[0].songKeyMinor, 0);
    assert.equal(workspace.json().items[1].songKey, "Bbm");
    assert.equal(workspace.json().items[1].songKeyMinor, 1);
  } finally {
    await app.close();
    globalThis.fetch = originalFetch;
    if (previousAppId === undefined) delete process.env.PLANNING_CENTER_APP_ID;
    else process.env.PLANNING_CENTER_APP_ID = previousAppId;
    if (previousSecret === undefined) delete process.env.PLANNING_CENTER_SECRET;
    else process.env.PLANNING_CENTER_SECRET = previousSecret;
  }
});


test("schema 10 production data migrates in place to schema 14 without losing existing records", () => {
  const directory = mkdtempSync(join(tmpdir(), "casa-painii-schema10-"));
  const databasePath = join(directory, "church-operations.sqlite");
  const fixture = new Database(databasePath);
  try {
    fixture.pragma("foreign_keys = ON");
    fixture.exec(`
      CREATE TABLE operators (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, operator_id TEXT NOT NULL REFERENCES operators(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE pairing_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL REFERENCES operators(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE church_services (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE church_service_items (id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES church_services(id) ON DELETE CASCADE, title TEXT NOT NULL, item_type TEXT NOT NULL, external_id TEXT UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, device_token_hash TEXT NOT NULL UNIQUE, platform TEXT NOT NULL, software_version TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE media_assets (id TEXT PRIMARY KEY, display_name TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE playlist_items (id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL REFERENCES playlists(id), media_id TEXT NOT NULL REFERENCES media_assets(id), position INTEGER NOT NULL, duration_seconds INTEGER NOT NULL, UNIQUE(playlist_id, position));
      INSERT INTO operators VALUES ('operator-1', 'admin', 'existing-password-hash', '2026-01-01T00:00:00Z');
      INSERT INTO sessions VALUES ('session-1', 'operator-1', 'existing-session-hash', '2099-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO pairing_codes VALUES ('pair-1', 'existing-pairing-hash', 'operator-1', '2099-01-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z');
      INSERT INTO church_services VALUES ('service-1', 'Existing Sunday Service', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO church_service_items VALUES ('item-1', 'service-1', 'Existing Song', 'song', 'plan-1:item-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO devices VALUES ('receiver-1', 'Main Display', 'existing-device-token-hash', 'linux', '1.0', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO media_assets VALUES ('media-1', 'Welcome Loop', 'welcome.mp4', 'video/mp4', 100, 'existing-media-hash', '2026-01-01T00:00:00Z');
      INSERT INTO playlists VALUES ('playlist-1', 'Welcome Playlist', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO playlist_items VALUES ('playlist-item-1', 'playlist-1', 'media-1', 0, 30);
    `);
    fixture.pragma("user_version = 10");
  } finally {
    fixture.close();
  }

  const migrated = openDatabase(databasePath);
  try {
    assert.equal(migrated.pragma("user_version", { simple: true }), 14);
    assert.equal((migrated.prepare("SELECT password_hash FROM operators WHERE id = 'operator-1'").get() as { password_hash: string }).password_hash, "existing-password-hash");
    assert.equal((migrated.prepare("SELECT token_hash FROM sessions WHERE id = 'session-1'").get() as { token_hash: string }).token_hash, "existing-session-hash");
    assert.equal((migrated.prepare("SELECT code_hash FROM pairing_codes WHERE id = 'pair-1'").get() as { code_hash: string }).code_hash, "existing-pairing-hash");
    assert.equal((migrated.prepare("SELECT title FROM church_services WHERE id = 'service-1'").get() as { title: string }).title, "Existing Sunday Service");
    assert.equal((migrated.prepare("SELECT external_id FROM church_service_items WHERE id = 'item-1'").get() as { external_id: string }).external_id, "plan-1:item-1");
    assert.equal((migrated.prepare("SELECT name FROM devices WHERE id = 'receiver-1'").get() as { name: string }).name, "Main Display");
    assert.equal((migrated.prepare("SELECT display_name FROM media_assets WHERE id = 'media-1'").get() as { display_name: string }).display_name, "Welcome Loop");
    assert.equal((migrated.prepare("SELECT name FROM playlists WHERE id = 'playlist-1'").get() as { name: string }).name, "Welcome Playlist");
    assert.equal((migrated.prepare("SELECT COUNT(*) AS count FROM playlist_items").get() as { count: number }).count, 1);
    const itemColumns = new Set((migrated.pragma("table_info(church_service_items)") as Array<{ name: string }>).map((column) => column.name));
    assert.ok(itemColumns.has("song_key"));
    assert.ok(itemColumns.has("song_ending_minor"));
    const jobColumns = new Set((migrated.pragma("table_info(music_jobs)") as Array<{ name: string }>).map((column) => column.name));
    assert.ok(jobColumns.has("service_item_external_id"));
    assert.ok(jobColumns.has("song_title"));
    assert.equal((migrated.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  } finally {
    migrated.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("production refuses to create a missing or empty database unless first-install mode is explicit", () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousDatabasePath = process.env.VEYRA_DATABASE_PATH;
  const previousAllowEmpty = process.env.VEYRA_ALLOW_EMPTY_DATABASE;
  const directory = mkdtempSync(join(tmpdir(), "casa-painii-prod-db-"));
  const missingPath = join(directory, "missing.sqlite");
  const emptyPath = join(directory, "empty.sqlite");
  try {
    process.env.NODE_ENV = "production";
    process.env.VEYRA_ALLOW_EMPTY_DATABASE = "false";
    process.env.VEYRA_DATABASE_PATH = missingPath;
    assert.throws(() => openDatabase(missingPath), /refusing to create an empty database/);
    assert.equal(existsSync(missingPath), false);
    writeFileSync(emptyPath, "");
    process.env.VEYRA_DATABASE_PATH = emptyPath;
    assert.throws(() => openDatabase(emptyPath), /empty or is not a regular file/);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    if (previousDatabasePath === undefined) delete process.env.VEYRA_DATABASE_PATH; else process.env.VEYRA_DATABASE_PATH = previousDatabasePath;
    if (previousAllowEmpty === undefined) delete process.env.VEYRA_ALLOW_EMPTY_DATABASE; else process.env.VEYRA_ALLOW_EMPTY_DATABASE = previousAllowEmpty;
    rmSync(directory, { recursive: true, force: true });
  }
});
