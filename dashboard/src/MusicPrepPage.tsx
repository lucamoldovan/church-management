import { useEffect, useMemo, useState } from "react";
import { AlertCircle, AudioLines, Check, Copy, Music2, Radio, RefreshCw, ShieldCheck } from "lucide-react";
import {
  approveMusicTransposeJob,
  cancelMusicJob,
  createMusicAgentPairingCode,
  createMusicTransposeJob,
  getChurchServiceWorkspace,
  getChurchServices,
  getMusicPrepAssets,
  getMusicPrepJobs,
  getMusicPrepStatus,
  protectMusicAssetMaster,
  registerMusicAsset,
  revokeMusicAgent,
  setMusicAssetKey,
  type ChurchService,
  type ChurchServiceItem,
  type ChurchServiceWorkspace,
  type MusicPrepAsset,
  type MusicPrepJob,
  type MusicPrepStatus,
} from "./api";

const KEYS = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
const MUSIC_KEYS = [...KEYS.map((note) => note + " Major"), ...KEYS.map((note) => note + " Minor")];

function sundayService(services: ChurchService[]): string {
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ((7 - now.getDay()) % 7));
  const dateKey = (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
  const sundays = services.filter((service) => service.startsAt && new Date(service.startsAt).getDay() === 0);
  const same = sundays.find((service) => dateKey(new Date(service.startsAt!)) === dateKey(target));
  if (same) return same.id;
  const upcoming = sundays.filter((service) => new Date(service.startsAt!) >= target)
    .sort((a, b) => new Date(a.startsAt!).getTime() - new Date(b.startsAt!).getTime());
  return upcoming[0]?.id ?? sundays.sort((a, b) => new Date(b.startsAt!).getTime() - new Date(a.startsAt!).getTime())[0]?.id ?? "";
}

const dateLabel = (value: string | null) => value
  ? new Date(value).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
  : "Date not set";

function pcoTargetKey(song: ChurchServiceItem | null): string | null {
  if (!song?.songKey) return null;
  const rawKey = song.songKey.trim().replace(/\s+/g, "");
  const minorSuffix = /m$/i.test(rawKey);
  const note = minorSuffix ? rawKey.slice(0, -1) : rawKey;
  if (!minorSuffix && (song.songKeyMinor === null || song.songKeyMinor === undefined)) return null;
  const enharmonic: Record<string, string> = {
    "C#": "C♯", "Db": "C♯", "D♭": "C♯",
    "D#": "D♯", "Eb": "D♯", "E♭": "D♯",
    "F#": "F♯", "Gb": "F♯", "G♭": "F♯",
    "G#": "G♯", "Ab": "G♯", "A♭": "G♯",
    "A#": "A♯", "Bb": "A♯", "B♭": "A♯",
    "Cb": "B", "C♭": "B", "E#": "F", "B#": "C",
  };
  const normalized = enharmonic[note] ?? note.replace("#", "♯");
  const key = normalized + (song.songKeyMinor || minorSuffix ? " Minor" : " Major");
  return MUSIC_KEYS.includes(key) ? key : null;
}

export function MusicPrepPage({ role }: { role: string }) {
  const canProduce = role === "admin" || role === "production";
  const [status, setStatus] = useState<MusicPrepStatus | null>(null);
  const [assets, setAssets] = useState<MusicPrepAsset[]>([]);
  const [jobs, setJobs] = useState<MusicPrepJob[]>([]);
  const [services, setServices] = useState<ChurchService[]>([]);
  const [serviceId, setServiceId] = useState("");
  const [workspace, setWorkspace] = useState<ChurchServiceWorkspace | null>(null);
  const [songId, setSongId] = useState("");
  const [assetId, setAssetId] = useState("");
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [targetKey, setTargetKey] = useState("C Major");
  const [pairing, setPairing] = useState<{ code: string; expiresAt: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = async () => {
    try {
      const [nextStatus, nextAssets, nextJobs, nextServices] = await Promise.all([
        getMusicPrepStatus(), getMusicPrepAssets(), getMusicPrepJobs(), getChurchServices(),
      ]);
      setStatus(nextStatus);
      setAssets(nextAssets.assets);
      setJobs(nextJobs.jobs);
      setServices(nextServices.services.filter((service) => service.source === "planning_center"));
      setServiceId((current) => current && nextServices.services.some((service) => service.id === current)
        ? current : sundayService(nextServices.services.filter((service) => service.source === "planning_center")));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load Music Prep.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    const run = async () => {
      if (!active) return;
      await refresh();
    };
    void run();
    const timer = window.setInterval(() => { if (active) void refresh(); }, 10000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (!serviceId) { setWorkspace(null); setSongId(""); return; }
    let active = true;
    getChurchServiceWorkspace(serviceId).then((result) => {
      if (!active) return;
      setWorkspace(result);
      const songs = result.items.filter((item) => item.itemType.toLowerCase() === "song");
      setSongId((current) => current && songs.some((song) => song.id === current) ? current : songs[0]?.id ?? "");
    }).catch((loadError) => {
      if (active) setError(loadError instanceof Error ? loadError.message : "Could not load the selected service rundown.");
    });
    return () => { active = false; };
  }, [serviceId]);

  const selectedAsset = assets.find((asset) => asset.id === assetId) ?? null;
  const songs = useMemo(() => workspace?.items.filter((item) => item.itemType.toLowerCase() === "song") ?? [], [workspace]);
  const selectedSong = songs.find((song) => song.id === songId) ?? null;

  useEffect(() => {
    const planKey = pcoTargetKey(selectedSong);
    if (planKey) setTargetKey(planKey);
    else if (selectedAsset?.originalKey) setTargetKey(selectedAsset.originalKey);
  }, [songId, assetId, workspace, selectedAsset?.originalKey, selectedSong?.songKey, selectedSong?.songKeyMinor]);

  const runAction = async (label: string, action: () => Promise<unknown>, success: string) => {
    setBusy(label); setError(""); setNotice("");
    try {
      await action();
      setNotice(success);
      await refresh();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : "Music Prep action failed.");
    } finally {
      setBusy("");
    }
  };

  const createPairing = async () => {
    setBusy("pair"); setError(""); setNotice("");
    try {
      setPairing(await createMusicAgentPairingCode());
    } catch (pairError) {
      setError(pairError instanceof Error ? pairError.message : "Could not create a pairing code.");
    } finally { setBusy(""); }
  };

  const createPreview = async () => {
    if (!selectedAsset || !selectedSong || !serviceId) return;
    if (selectedAsset.originalKey?.split(" ").at(-1) !== targetKey.split(" ").at(-1) &&
        !window.confirm("The target mode differs from the original. Pitch shifting changes the tonic but preserves the original harmony/mode. Continue?")) return;
    await runAction("create-job", () => createMusicTransposeJob({
      serviceId, serviceItemId: selectedSong.id, assetId: selectedAsset.id, targetKey,
    }), "Preview job queued. The Mac mini will render it locally.");
  };

  const prettyStatus = (value: string) => value.replaceAll("_", " ");
  const deviceStatus = (value: string) => value === "online" ? "Online" : value === "stale" ? "Reconnecting" : value === "revoked" ? "Revoked" : "Offline";

  return <div className="music-prep-page">
    <section className="page-heading">
      <div>
        <div className="eyebrow">AUDIO WORKFLOW</div>
        <h1>Music Prep</h1>
        <p>Prepare Sunday intro audio safely, with the ProPresenter Mac mini doing all local file operations.</p>
      </div>
      <button className="button button-secondary" onClick={() => void refresh()} disabled={loading || !!busy}><RefreshCw size={14}/> Refresh</button>
    </section>

    {error && <div className="inline-error" role="alert"><AlertCircle size={15}/>{error}</div>}
    {notice && <div className="music-notice" role="status"><Check size={15}/>{notice}</div>}

    <section className="music-prep-summary">
      <article className="panel"><span>MAC MINI AGENTS</span><strong>{status?.devices.length ?? "—"}</strong><small>{status?.devices.filter((device) => device.status === "online").length ?? 0} online</small></article>
      <article className="panel"><span>REGISTERED MP3 ASSETS</span><strong>{status?.assetCount ?? "—"}</strong><small>Local ProPresenter files</small></article>
      <article className="panel"><span>ACTIVE JOBS</span><strong>{status?.pendingJobs ?? "—"}</strong><small>Preview, approval or processing</small></article>
    </section>

    <section className="panel music-connect-panel">
      <div className="panel-heading">
        <div><h2>ProPresenter Mac mini</h2><p>Pair the local agent. It connects outward to this server; no inbound Mac mini ports are needed.</p></div>
        <Radio size={19}/>
      </div>
      {status?.devices.map((device) => <div className="music-device-row" key={device.id}>
        <div><strong>{device.name}</strong><small>{device.platform} · Agent {device.agentVersion} · {device.lastSeenAt ? "Last seen " + new Date(device.lastSeenAt).toLocaleString() : "Never connected"}</small></div>
        <span className={"device-status " + (device.status === "online" ? "device-status-online" : device.status === "revoked" ? "device-status-offline" : "device-status-stale")}>{deviceStatus(device.status)}</span>
        {role === "admin" && !device.revokedAt && <button className="button button-secondary" disabled={!!busy} onClick={() => {
          if (window.confirm("Revoke this Mac mini agent? It will no longer be able to receive jobs.")) {
            void runAction("revoke", () => revokeMusicAgent(device.id), "Mac mini credential revoked.");
          }
        }}>Revoke</button>}
      </div>)}
      {!status?.devices.length && <p className="music-muted">No Mac mini has been paired yet.</p>}
      {role === "admin" && <div className="music-pairing-actions">
        <button className="button button-dark" onClick={() => void createPairing()} disabled={!!busy}><Radio size={14}/>{busy === "pair" ? "Creating…" : "Generate pairing code"}</button>
        {pairing && <div className="music-pairing-code"><code>{pairing.code}</code><button className="button button-secondary" onClick={() => navigator.clipboard.writeText(pairing.code)}><Copy size={14}/> Copy</button><small>Expires {new Date(pairing.expiresAt).toLocaleTimeString()}</small></div>}
      </div>}
      <p className="music-muted">On the Mac mini, install <code>music-agent/</code>, pair it with the displayed code, then install its LaunchAgent for automatic startup.</p>
    </section>

    <section className="panel music-assets-panel">
      <div className="panel-heading"><div><h2>ProPresenter MP3 assets</h2><p>Discovered from the Mac mini's configured Media/Assets folder.</p></div><Music2 size={19}/></div>
      {assets.map((asset) => <article className="music-asset-row" key={asset.id}>
        <div className="music-asset-main">
          <strong>{asset.displayName}</strong>
          <small>{asset.deviceName} · {(asset.sizeBytes / 1024 / 1024).toFixed(1)} MB · {Math.round(asset.durationSeconds)} sec · {asset.channels} channel(s)</small>
          <small>SHA-256 {asset.fileSha256.slice(0, 16)}… · {asset.deviceOnline ? (asset.assetPresent ? "File present · Mac online" : "File not recently scanned") : "Mac offline"}</small>
        </div>
        <div className="music-asset-state">
          {asset.registered ? <span className="source-pill source-active">Registered</span> : <span className="source-pill">Discovered</span>}
          {asset.masterReady && asset.assetIntegrityOk ? <span className="source-pill source-active">Master protected</span> : asset.masterReady || !asset.assetIntegrityOk ? <span className="source-pill source-inactive">Integrity check failed</span> : <span className="source-pill source-inactive">Master missing</span>}
          {asset.keyConfirmed && <span className="source-pill source-active">{asset.originalKey}</span>}
        </div>
        <div className="music-asset-actions">
          {!asset.registered && canProduce && <button className="button button-secondary" disabled={!!busy || !asset.deviceOnline || !asset.assetPresent || !asset.assetIntegrityOk} onClick={() => void runAction("register", () => registerMusicAsset(asset.id), "MP3 asset registered.")}>Register</button>}
          {asset.registered && !asset.masterReady && canProduce && <button className="button button-secondary" disabled={!!busy || !asset.deviceOnline || !asset.assetPresent || !asset.assetIntegrityOk} onClick={() => {
            if (window.confirm("Protect the current MP3 as the permanent original master? Only do this if it is the untouched original intro.")) {
              void runAction("protect", () => protectMusicAssetMaster(asset.id), "Original master protection job queued.");
            }
          }}>Protect original</button>}
          {asset.registered && asset.masterReady && !asset.keyConfirmed && canProduce && <div className="music-key-control">
            <select value={keyDrafts[asset.id] ?? asset.originalKey ?? ""} onChange={(event) => setKeyDrafts((current) => ({ ...current, [asset.id]: event.target.value }))}>
              <option value="">Select original key</option>
              {MUSIC_KEYS.map((key) => <option key={key}>{key}</option>)}
            </select>
            <button className="button button-secondary" disabled={!!busy || !asset.deviceOnline || !asset.assetPresent || !asset.assetIntegrityOk || !(keyDrafts[asset.id] ?? asset.originalKey)} onClick={() => void runAction("save-key", () => setMusicAssetKey(asset.id, keyDrafts[asset.id] ?? asset.originalKey ?? ""), "Original key confirmed.")}>Confirm key</button>
          </div>}
        </div>
      </article>)}
      {!assets.length && <div className="music-empty"><AudioLines size={22}/><strong>No MP3 assets discovered</strong><span>Check the Mac mini agent's configured ProPresenter Media/Assets folder and connection.</span></div>}
    </section>

    <section className="panel music-job-create">
      <div className="panel-heading"><div><h2>Prepare a Sunday intro</h2><p>Choose the service song, the registered intro asset and its target key.</p></div><ShieldCheck size={19}/></div>
      <div className="music-job-form">
        <label>Sunday service
          <select value={serviceId} onChange={(event) => setServiceId(event.target.value)} disabled={loading || !services.length}>
            {services.map((service) => <option key={service.id} value={service.id}>{dateLabel(service.startsAt)} · {service.title}</option>)}
            {!services.length && <option value="">No Planning Center services found</option>}
          </select>
        </label>
        <label>Song in rundown
          <select value={songId} onChange={(event) => setSongId(event.target.value)} disabled={!songs.length}>
            {songs.map((song) => <option key={song.id} value={song.id}>{song.title}</option>)}
            {!songs.length && <option value="">No song items in this service</option>}
          </select>
        </label>
        <label>ProPresenter intro asset
          <select value={assetId} onChange={(event) => setAssetId(event.target.value)}>
            <option value="">Choose a registered asset</option>
            {assets.filter((asset) => asset.registered && asset.masterReady && asset.keyConfirmed && asset.deviceOnline && asset.assetPresent && asset.assetIntegrityOk).map((asset) => <option key={asset.id} value={asset.id}>{asset.displayName} · {asset.originalKey}</option>)}
          </select>
        </label>
        <label>Target key
          <select value={targetKey} onChange={(event) => setTargetKey(event.target.value)}>
            {MUSIC_KEYS.map((key) => <option key={key}>{key}</option>)}
          </select>
        </label>
      </div>
      <p className="music-muted">The target key defaults to the selected song’s Planning Center arrangement key when available. Confirm the original intro key separately for each MP3; pitch shifting preserves the original mode.</p>
      <button className="button button-dark" disabled={!canProduce || !!busy || !selectedSong || !selectedAsset || !selectedAsset.deviceOnline} onClick={() => void createPreview()}>
        <AudioLines size={15}/>{busy === "create-job" ? "Queueing…" : "Generate preview"}
      </button>
    </section>

    <section className="panel music-jobs-panel">
      <div className="panel-heading"><div><h2>Recent Music Prep jobs</h2><p>Every preview and replacement is recorded here.</p></div><RefreshCw size={18}/></div>
      {jobs.map((job: MusicPrepJob) => <article className="music-job-row" key={job.id}>
        <div className="music-job-copy">
          <strong>{job.action === "protect_master" ? "Protect original master" : job.songTitle || "Intro transpose"}</strong>
          <small>{job.assetName}{job.serviceTitle ? " · " + job.serviceTitle : ""}</small>
          {job.sourceKey && job.targetKey && <small>{job.sourceKey} → {job.targetKey} · {job.semitones !== null && job.semitones >= 0 ? "+" : ""}{job.semitones} semitones</small>}
          {job.error && <small className="music-job-error">{job.error}</small>}
          <small>{new Date(job.createdAt).toLocaleString()}</small>
        </div>
        <span className={"source-pill " + (job.status === "completed" ? "source-active" : job.status === "failed" ? "source-inactive" : "")}>{prettyStatus(job.status)}</span>
        {job.hasPreview && <audio className="music-preview-player" controls preload="none" src={"/api/v1/music-prep/jobs/" + encodeURIComponent(job.id) + "/preview"} />}
        {job.status === "preview_ready" && canProduce && <button className="button button-dark" disabled={!!busy} onClick={() => {
          if (window.confirm("Approve this preview? The Mac mini will replace the ProPresenter MP3 after rechecking its current hash and saving a recovery copy.")) {
            void runAction("approve", () => approveMusicTransposeJob(job.id), "Preview approved. The Mac mini will perform the local replacement.");
          }
        }}>Approve & replace</button>}
        {["queued", "preview_ready", "approved"].includes(job.status) && canProduce && <button className="button button-secondary" disabled={!!busy} onClick={() => {
          if (window.confirm("Cancel this Music Prep job? No ProPresenter file will be replaced.")) {
            void runAction("cancel", () => cancelMusicJob(job.id), "Music Prep job cancelled.");
          }
        }}>Cancel</button>}
      </article>)}
      {!jobs.length && <div className="music-empty"><AudioLines size={22}/><strong>No Music Prep jobs yet</strong><span>Protect an original master, confirm its key and create the first preview.</span></div>}
    </section>
  </div>;
}
