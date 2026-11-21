import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { commonSingleArtist, sanitizeConfig, type ClientMessage, type ServerMessage } from "@tuneguesser/shared";
import type { MusicProvider } from "./music";
import { Room } from "./room";
import { TriviaCache } from "./trivia";
import { VoteStore } from "./votes";
import { HighScoreStore, categoryKey } from "./highscores";
import { cleanFeat } from "./feat";
import { SeedStore } from "./seeds";
import { EditStore, effectiveArtist, forceArtist, sanitizeLocal } from "./edits";
import { CODE_CHARS, makeRoomCode } from "./code";
import { YouTubeApi, YouTubeProvider, dropDoubtful, fixLoose, parsePlaylistId } from "./youtube";
import { SpotifyClient, SpotifyProvider, authorizeUrl, exchangeCode, newPkce, type Tokens } from "./spotify";

const PORT = Number(process.env.PORT ?? 3000);
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID ?? "";
const REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI ?? `http://127.0.0.1:5173/callback`;
/** Where the browser lands after Spotify login */
const APP_URL = new URL(REDIRECT_URI).origin;
/** YouTube mode: music plays in an embedded player on the host screen; needs a YouTube Data API key (public/unlisted playlists, no login). */
const YT_KEY = process.env.YOUTUBE_API_KEY ?? "";
const youtube = YT_KEY ? new YouTubeApi(YT_KEY) : undefined;

interface Session { client?: SpotifyClient; pkce?: ReturnType<typeof newPkce>; appNonce?: string }
/** Android app login: the login runs in the system browser, the app then claims the result with its secret nonce (2 min). */
/** Short codes for logging in from another device (TV without a browser): code -> nonce, 10 min. */
const pairs = new Map<string, { nonce: string; expires: number }>();
const handoffs = new Map<string, { client: SpotifyClient; expires: number }>();
const sessions = new Map<string, Session>();

/**
 * Spotify logins survive restarts: the refresh tokens are kept in DATA_DIR/sessions.json (mode 600), keyed by the session cookie.
 * Without this every deploy or restart logged everybody out.
 */
const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const votes = new VoteStore(path.join(DATA_DIR, "votes.json"));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";
/** Only with the admin password (set in the container's environment) may corrections and bans be made the default for everyone. */
async function isAdmin(pw: unknown): Promise<boolean> {
  if (!ADMIN_PASSWORD || typeof pw !== "string") return false;
  const h = (x: string) => createHash("sha256").update(x).digest();
  const ok = timingSafeEqual(h(pw), h(ADMIN_PASSWORD));
  if (!ok) await new Promise((r) => setTimeout(r, 800)); // slows down guessing
  return ok;
}
const seeds = new SeedStore(path.join(DATA_DIR, "seeds.json"));
const edits = new EditStore(path.join(DATA_DIR, "edits.json"));
const highScores = new HighScoreStore(path.join(DATA_DIR, "highscores.json"));
const makeClient = (t: Tokens) => new SpotifyClient(CLIENT_ID, t, saveSessions);
function readSavedSessions(): Record<string, Tokens> {
  try { return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf-8")) as Record<string, Tokens>; } catch { return {}; }
}
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function saveSessions() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const out: Record<string, Tokens> = readSavedSessions(); // keep logins made on the other slot
      for (const [sid, s] of sessions) if (s.client) out[sid] = s.client.current;
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SESSIONS_FILE, JSON.stringify(out), { mode: 0o600 });
    } catch (e) { console.warn("could not save sessions:", (e as Error).message); }
  }, 200);
}
for (const [sid, t] of Object.entries(readSavedSessions())) sessions.set(sid, { client: makeClient(t) });

interface RoomEntry { room: Room; hostToken: string; sockets: Map<WebSocket, string | undefined>; createdAt: number; yt?: YouTubeProvider; abandonTimer?: ReturnType<typeof setTimeout> }
const rooms = new Map<string, RoomEntry>();
/** A room whose host screen is gone for this long is ended (otherwise it keeps playing songs on the host's Spotify). */
const HOST_GONE_MS = 60_000;
const hostSockets = new WeakSet<WebSocket>();
/** YouTube mode: players who also play the music on their own device */
const listeners = new WeakSet<WebSocket>();
const trivia = new TriviaCache();

/** Blue/green deploys: which of the two server containers this is ("a" or "b"); it decides the first letter of new room codes. */
const SLOT = process.env.SLOT === "a" || process.env.SLOT === "b" ? process.env.SLOT : undefined;
function newCode(): string {
  for (;;) {
    const c = makeRoomCode(SLOT);
    if (!rooms.has(c)) return c;
  }
}

function getSession(req: IncomingMessage, res: ServerResponse): Session {
  const m = /(?:^|;\s*)tg_sid=([\w-]+)/.exec(req.headers.cookie ?? "");
  let sid = m?.[1];
  if (sid && !sessions.has(sid)) { // a login made on the other slot (blue/green) is in the shared file
    const t = readSavedSessions()[sid];
    if (t) sessions.set(sid, { client: makeClient(t) });
  }
  if (!sid || !sessions.has(sid)) {
    sid = randomBytes(24).toString("base64url");
    sessions.set(sid, {});
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `tg_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`);
  }
  return sessions.get(sid)!;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 10_000) throw new Error("body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

const send = (ws: WebSocket, m: ServerMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));

function broadcast(entry: RoomEntry) {
  for (const [ws, pid] of entry.sockets) send(ws, { t: "state", state: entry.room.state(pid) });
}

const http = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/api/health") return json(res, 200, { ok: true, slot: SLOT ?? null, rooms: rooms.size }); // used by the deploy script
    const s = getSession(req, res);

    if (url.pathname === "/healthz") { res.end("ok\n"); return; }

    if (url.pathname === "/api/auth/login") {
      if (!CLIENT_ID) return json(res, 500, { error: "SPOTIFY_CLIENT_ID is not configured" });
      s.pkce = newPkce();
      const app = url.searchParams.get("app");
      s.appNonce = app && /^[\w-]{16,64}$/.test(app) ? app : undefined;
      res.writeHead(302, { Location: authorizeUrl(CLIENT_ID, REDIRECT_URI, s.pkce.challenge, s.pkce.state) });
      res.end();
      return;
    }

    // another device (phone) opens this short link, logs in, and the TV app claims the result with its nonce
    if (url.pathname === "/api/auth/pair") {
      const nonce = url.searchParams.get("nonce") ?? "";
      if (!/^[\w-]{16,64}$/.test(nonce)) return json(res, 400, { error: "bad nonce" });
      let code = "";
      do { code = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(""); } while (pairs.has(code));
      pairs.set(code, { nonce, expires: Date.now() + 600_000 });
      return json(res, 200, { code });
    }
    const link = /^\/api\/l\/([A-Za-z]{5})$/.exec(url.pathname);
    if (link) {
      const p = pairs.get(link[1]!.toUpperCase());
      if (!p || p.expires < Date.now()) { res.writeHead(404, { "Content-Type": "text/plain" }); return void res.end("This login code has expired. Start again on the TV.\n"); }
      res.writeHead(302, { Location: `/api/auth/login?app=${p.nonce}` });
      return void res.end();
    }

    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      if (!s.pkce || url.searchParams.get("state") !== s.pkce.state || !code) {
        res.writeHead(302, { Location: `${APP_URL}/host?error=auth` });
        return void res.end();
      }
      const tokens: Tokens = await exchangeCode(CLIENT_ID, REDIRECT_URI, code, s.pkce.verifier);
      s.client = makeClient(tokens);
      saveSessions();
      s.pkce = undefined;
      if (s.appNonce) {
        // the Android app started this login: park the result for the app and send the browser back to it
        handoffs.set(s.appNonce, { client: s.client, expires: Date.now() + 120_000 });
        s.appNonce = undefined;
        s.client = undefined; // the browser itself stays logged out
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return void res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>TuneGuesser</title><body style="font-family:sans-serif;background:#0b0b1a;color:#f4f4ff;text-align:center;padding:48px 20px"><h1>Logged in to Spotify ✅</h1><p>Return to the TuneGuesser app, or look at the TV: it continues by itself.</p><p><a style="color:#fff;background:#ff3d9a;padding:14px 28px;border-radius:14px;text-decoration:none;font-weight:700" href="net.phoenixfox.tuneguesser://auth">Open the app</a></p><script>location.href="net.phoenixfox.tuneguesser://auth"</script></body>`);
      }
      res.writeHead(302, { Location: `${APP_URL}/host` });
      return void res.end();
    }

    if (url.pathname === "/api/auth/claim") {
      const nonce = url.searchParams.get("nonce") ?? "";
      const h = handoffs.get(nonce);
      if (!h || h.expires < Date.now()) { handoffs.delete(nonce); return json(res, 200, { ok: false }); }
      handoffs.delete(nonce);
      s.client = h.client;
      saveSessions();
      return json(res, 200, { ok: true });
    }

    if (url.pathname === "/api/me") return json(res, 200, { spotify: !!s.client, spotifyConfigured: !!CLIENT_ID, youtube: !!youtube, admin: !!ADMIN_PASSWORD });

    if (url.pathname === "/api/youtube/playlist") {
      if (!youtube) return json(res, 400, { error: "YouTube is not set up on this server" });
      const id = parsePlaylistId(url.searchParams.get("url") ?? "");
      if (!id) return json(res, 400, { error: "That is not a YouTube playlist link" });
      const p = await youtube.playlist(id).catch(() => null);
      return p ? json(res, 200, p) : json(res, 404, { error: "Playlist not found (it must be public or unlisted)" });
    }

    // playlist pages: check the songs, fix titles/artists, bring back or ban songs, "one artist only"
    if (url.pathname === "/api/youtube/playlist/tracks" && req.method === "POST") {
      if (!youtube) return json(res, 400, { error: "YouTube is not set up on this server" });
      const b = await readJson(req);
      const id = parsePlaylistId(String(b.id ?? ""));
      if (!id) return json(res, 400, { error: "That is not a YouTube playlist" });
      const local = sanitizeLocal(b.local);
      const [info, raw] = await Promise.all([youtube.playlist(id).catch(() => null), youtube.tracks(id)]);
      const parsed = dropDoubtful(fixLoose(raw));
      const only = effectiveArtist(local, id, edits.playlist(id).artist);
      const gEdits = edits.edits();
      const gBad = votes.blacklisted();
      const tracks = parsed.map((p) => {
        const t = only ? forceArtist(p, only) : p;
        const e = local.tracks[t.id] ?? gEdits[t.id];
        const c = cleanFeat({ ...t, title: e?.title ?? t.title, artists: e?.artists ?? t.artists }); // as the game will show it
        return { id: t.id, title: c.title, artists: c.artists, original: e ? { title: t.title, artists: t.artists } : undefined, edited: local.tracks[t.id] ? "local" : gEdits[t.id] ? "default" : undefined, banned: gBad.has(t.id) || local.banned.has(t.id), defaultBanned: gBad.has(t.id) };
      });
      const count = new Map<string, number>();
      for (const t of parsed) for (const a of t.artists.slice(0, 1)) count.set(a, (count.get(a) ?? 0) + 1);
      const artists = [...count].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([name, n]) => ({ name, n }));
      return json(res, 200, { id, name: info?.name ?? id, defaultName: edits.names()[id] ?? null, removedForAll: edits.removed().includes(id), artist: only ?? null, artists, tracks });
    }
    if (url.pathname === "/api/admin/check" && req.method === "POST") {
      return json(res, 200, { ok: await isAdmin((await readJson(req)).password) });
    }
    // everything below changes the defaults for everyone: admin password required
    if (url.pathname === "/api/admin/publish" && req.method === "POST") {
      const b = await readJson(req);
      if (!(await isAdmin(b.password))) return json(res, 403, { error: "wrong password" });
      const l = sanitizeLocal(b.local);
      for (const [id, e] of Object.entries(l.tracks)) edits.editTrack(id, e);
      for (const id of l.banned) votes.vote(id, "playlist-page", -1);
      for (const [pid, a] of Object.entries(l.artists)) edits.setArtist(pid, a || null);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/seed" && req.method === "POST") {
      const code = seeds.shorten(String((await readJson(req)).seed ?? ""));
      return code ? json(res, 200, { code }) : json(res, 400, { error: "bad seed" });
    }
    if (url.pathname === "/api/seed" && req.method === "GET") {
      const full = seeds.full(url.searchParams.get("code") ?? "");
      return full ? json(res, 200, { seed: full }) : json(res, 404, { error: "unknown seed" });
    }
    if (url.pathname === "/api/playlist/names" && req.method === "GET") return json(res, 200, edits.names());
    if (url.pathname === "/api/playlist/name" && req.method === "POST") {
      const b = await readJson(req);
      if (!(await isAdmin(b.password))) return json(res, 403, { error: "wrong password" });
      const id = typeof b.id === "string" ? parsePlaylistId(b.id) : null;
      if (!id) return json(res, 400, { error: "bad playlist" });
      edits.setName(id, typeof b.name === "string" ? b.name : null);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/playlist/removed" && req.method === "GET") return json(res, 200, edits.removed());
    if (url.pathname === "/api/playlist/remove" && req.method === "POST") {
      const b = await readJson(req);
      if (!(await isAdmin(b.password))) return json(res, 403, { error: "wrong password" });
      const id = typeof b.id === "string" ? parsePlaylistId(b.id) : null;
      if (!id) return json(res, 400, { error: "bad playlist" });
      edits.setRemoved(id, b.removed !== false);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/playlist/settings" && req.method === "GET") {
      const out: Record<string, string | null> = {};
      for (const id of (url.searchParams.get("ids") ?? "").split(",").slice(0, 40)) if (id) out[id] = edits.playlist(id).artist ?? null;
      return json(res, 200, out);
    }
    if (url.pathname === "/api/playlist/settings" && req.method === "POST") {
      const b = await readJson(req);
      if (!(await isAdmin(b.password))) return json(res, 403, { error: "wrong password" });
      const id = typeof b.id === "string" ? parsePlaylistId(b.id) : null;
      if (!id) return json(res, 400, { error: "bad playlist" });
      edits.setArtist(id, typeof b.artist === "string" ? b.artist : null);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/track/edit" && req.method === "POST") {
      const b = await readJson(req);
      if (!(await isAdmin(b.password))) return json(res, 403, { error: "wrong password" });
      if (typeof b.id !== "string") return json(res, 400, { error: "bad song" });
      edits.editTrack(b.id, b.reset ? null : { title: b.title, artists: Array.isArray(b.artists) ? b.artists : [] });
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/track/ban" && req.method === "POST") {
      const b = await readJson(req);
      if (!(await isAdmin(b.password))) return json(res, 403, { error: "wrong password" });
      if (typeof b.id !== "string" || !b.id) return json(res, 400, { error: "bad song" });
      if (b.banned) votes.vote(b.id, "playlist-page", -1, typeof b.name === "string" ? b.name : undefined); else votes.clear(b.id);
      return json(res, 200, { ok: true });
    }

    if (url.pathname === "/api/playlists") {
      if (!s.client) return json(res, 401, { error: "not logged in" });
      return json(res, 200, await s.client.playlists());
    }

    if (url.pathname === "/api/devices") {
      if (!s.client) return json(res, 401, { error: "not logged in" });
      return json(res, 200, await s.client.devices());
    }

    if (url.pathname === "/api/rooms" && req.method === "POST") {
      const body = await readJson(req);
      let music: MusicProvider;
      let plIds: string[] = [];
      if (body.source === "youtube") {
        if (!youtube) return json(res, 400, { error: "YouTube is not set up on this server" });
        const ids = (Array.isArray(body.playlistIds) ? body.playlistIds : []).map((x: unknown) => parsePlaylistId(String(x))).filter((x: string | null): x is string => !!x).slice(0, 10);
        if (!ids.length) return json(res, 400, { error: "add at least one playlist" });
        plIds = ids;
        const yt = new YouTubeProvider(youtube, ids);
        // corrections from the playlist pages: fixed titles/artists, and playlists limited to one artist
        yt.adjust = (pid, list) => {
          const only = effectiveArtist(local, pid, edits.playlist(pid).artist);
          return edits.apply(only ? list.map((t) => forceArtist(t, only)) : list, { ...edits.edits(), ...local.tracks });
        };
        music = yt;
      } else {
        if (!s.client) return json(res, 401, { error: "not logged in" });
        const ids = (Array.isArray(body.playlistIds) ? body.playlistIds : [body.playlistId]).filter((x: unknown): x is string => typeof x === "string" && /^[\w]+$/.test(x)).slice(0, 10);
        if (!ids.length) return json(res, 400, { error: "pick at least one playlist" });
        plIds = ids;
        music = new SpotifyProvider(s.client, ids, typeof body.deviceId === "string" ? body.deviceId : undefined);
      }
      // songs the players voted down (more than 3 thumbs down) are never loaded
      const local = sanitizeLocal(body.local); // this browser's own corrections and bans
      const loadAll = music.loadTracks.bind(music);
      music.loadTracks = async () => { const bad = votes.blacklisted(); return (await loadAll()).filter((t) => !bad.has(t.id) && !local.banned.has(t.id)).map(cleanFeat); };
      const code = newCode();
      const config = sanitizeConfig(body.config);
      if (body.source === "youtube" && commonSingleArtist(plIds.map((id) => effectiveArtist(local, id, edits.playlist(id).artist))) ) config.guess = "title"; // one artist only: guessing the artist would be pointless
      const room = new Room(code, music, config, { guessMs: 25_000, slowGuessMs: 60_000, revealMs: 5000 }, trivia);
      const tableKey = categoryKey(body.source === "youtube" ? "youtube" : "spotify", plIds, config);
      room.onFinish = (r) => highScores.add(tableKey, config.playTo.kind, r.players.map((p) => ({ ...p, timeMs: r.timeMs })));
      const entry: RoomEntry = { room, hostToken: randomBytes(16).toString("base64url"), sockets: new Map(), createdAt: Date.now() };
      if (music instanceof YouTubeProvider) {
        room.youtube = true;
        music.emit = (cmd) => { for (const ws of entry.sockets.keys()) if (hostSockets.has(ws) || listeners.has(ws)) send(ws, { t: "player", cmd }); };
        entry.yt = music;
      }
      room.onChange = () => broadcast(entry);
      room.onError = (message) => { for (const ws of entry.sockets.keys()) if (hostSockets.has(ws)) send(ws, { t: "error", message }); };
      rooms.set(code, entry);
      return json(res, 200, { code, hostToken: entry.hostToken });
    }

    json(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    json(res, 500, { error: e instanceof Error ? e.message : "server error" });
  }
});

const wss = new WebSocketServer({ server: http, path: "/ws", maxPayload: 2000 });

wss.on("connection", (ws) => {
  let entry: RoomEntry | undefined;
  let role: "host" | "player" | undefined;
  let playerId: string | undefined;
  let wordsSent = false;

  ws.on("message", async (raw) => {
    let m: ClientMessage;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    try {
      if (!entry) {
        const e = rooms.get(String((m as any).code ?? "").toUpperCase());
        if (!e) return send(ws, { t: "error", message: "Room not found" });
        if (m.t === "host") {
          if (m.token !== e.hostToken) return send(ws, { t: "error", message: "Bad host token" });
          entry = e; role = "host"; hostSockets.add(ws); clearTimeout(e.abandonTimer); e.room.setHostConnected(true);
        } else if (m.t === "join") {
          const local = !!m.hostToken && m.hostToken === e.hostToken; // a player on the host's own screen
          const id = e.room.addPlayer(String(m.name ?? ""), m.playerId, local);
          if (!id) return send(ws, { t: "error", message: "Room is full or already started" });
          entry = e; role = "player"; playerId = id;
          send(ws, { t: "joined", playerId: id });
        } else return;
        entry.sockets.set(ws, playerId);
        send(ws, { t: "state", state: entry.room.state(playerId) });
        broadcast(entry);
        return;
      }
      const room = entry.room;
      if (m.t === "vote") {
        // only the host (and a solo player, whose screen is the host) rates songs
        const cur = role === "host" ? room.votableTrack() : undefined;
        if (cur) {
          const v = m.v === 1 ? 1 : m.v === -1 ? -1 : 0;
          // the ban itself is kept on the host's device (and sent with its next rooms); the server only skips the song now
          if (v === -1) { send(ws, { t: "banned", id: cur.id, name: cur.name }); await room.discardCurrent(); } // not counted as a round
        }
        return;
      }
      if (m.t === "unplayable") {
        // the host's embedded player cannot play the current video: ban it (it can never work) and move on without using a round
        const cur = role === "host" ? room.votableTrack() : undefined;
        if (cur && cur.id === m.id) {
          votes.vote(cur.id, "embed-error", -1, cur.name);
          for (const e of rooms.values()) e.room.dropTrack(cur.id);
          if (room.state().phase === "playing") await room.discardCurrent();
        }
        return;
      }
      if (role === "player" && playerId && m.t === "buzz") {
        if (room.buzz(playerId) && !wordsSent && room.state().config.answers === "type") { wordsSent = true; send(ws, { t: "words", list: room.suggestions() }); }
      } else if (role === "player" && m.t === "listen") {
        if (!entry.yt) return;
        if (m.on === true) { listeners.add(ws); const cmd = entry.yt.snapshot(); if (cmd) send(ws, { t: "player", cmd }); }
        else { listeners.delete(ws); send(ws, { t: "player", cmd: { op: "stop" } }); }
      } else if (role === "player" && playerId && m.t === "skip") {
        room.voteSkip(playerId);
      } else if (role === "player" && playerId && m.t === "padkb") {
        room.setSlowInput(playerId, m.on === true);
      } else if (role === "player" && playerId && m.t === "cancel") {
        await room.cancelGuess(playerId);
      } else if (role === "player" && m.t === "next") {
        if (room.state().phase === "reveal") await room.nextRound(); // the accept key/button moves on after a round
      } else if (role === "player" && m.t === "pause") {
        room.togglePause();
      } else if (role === "player" && playerId && m.t === "leave") {
        room.leave(playerId);
        playerId = undefined;
        entry.sockets.set(ws, undefined);
      } else if (role === "player" && playerId && m.t === "answer") {
        const r = await room.answer(playerId, String(m.text ?? "").slice(0, 160));
        if (r) send(ws, { t: "result", ...r });
      } else if (role === "player" && playerId && m.t === "choose") {
        const r = await room.choose(playerId, String(m.optionId ?? ""));
        if (r) send(ws, { t: "result", ...r });
      } else if (role === "host") {
        if (m.t === "start") await room.start();
        else if (m.t === "settings") room.setSettings({ autoAdvance: typeof m.autoAdvance === "boolean" ? m.autoAdvance : undefined });
        else if (m.t === "skip") room.voteSkipHost();
        else if (m.t === "leaveLocal" && typeof m.playerId === "string") room.leaveHostPlayer(m.playerId);
        else if (m.t === "pause") room.togglePause();
        else if (m.t === "device" && typeof m.deviceId === "string") await room.setDevice(m.deviceId.slice(0, 80));
        else if (m.t === "restart") await room.restart();
        else if (m.t === "quit") { await room.stop(); rooms.delete(room.code); }
        else if (m.t === "next" && room.state().phase === "reveal") await room.nextRound();
      }
    } catch (e) {
      send(ws, { t: "error", message: e instanceof Error ? e.message : "error" });
    }
  });

  ws.on("close", () => {
    if (!entry) return;
    entry.sockets.delete(ws);
    if (role === "player" && playerId) entry.room.setConnected(playerId, false);
    if (role === "host" && ![...entry.sockets.keys()].some((s) => hostSockets.has(s))) {
      entry.room.setHostConnected(false);
      const e = entry;
      clearTimeout(e.abandonTimer);
      e.abandonTimer = setTimeout(() => {
        console.log(`room ${e.room.code}: host gone, ending the game`);
        void (e.room.state().phase === "lobby" ? Promise.resolve(e.room.dispose()) : e.room.stop()).finally(() => { if (rooms.get(e.room.code) === e) rooms.delete(e.room.code); });
      }, HOST_GONE_MS);
    }
  });
});

setInterval(() => { for (const [k, p] of pairs) if (p.expires < Date.now()) pairs.delete(k); for (const [k, h] of handoffs) if (h.expires < Date.now()) handoffs.delete(k); }, 60_000).unref();

// Drop rooms older than 4 hours (and stop their music)
setInterval(() => {
  for (const [code, e] of rooms) if (Date.now() - e.createdAt > 4 * 3600_000) { void e.room.stop(); rooms.delete(code); }
}, 600_000).unref();

// never let a stray failed promise (e.g. a Spotify call) take the whole server down: Spotify logins live in memory
process.on("unhandledRejection", (e) => console.error("unhandled rejection:", e));

http.listen(PORT, () => console.log(`TuneGuesser server on :${PORT} (redirect ${REDIRECT_URI})`));
