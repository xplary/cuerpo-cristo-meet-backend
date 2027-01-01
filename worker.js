var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/SalaDurableObject.js
import { DurableObject } from "cloudflare:workers";

// src/SalaSignaling.js
var SFU_BASE = "https://rtc.live.cloudflare.com/v1";
var SESSION_ID_RE = /^[A-Za-z0-9_-]{6,180}$/;
var SalaSignaling = class {
  static {
    __name(this, "SalaSignaling");
  }
  constructor(env) {
    this.env = env;
  }
  requireConfig() {
    if (!this.env.REALTIME_SFU_APP_ID || !this.env.REALTIME_SFU_APP_SECRET) {
      const error = new Error("Configura REALTIME_SFU_APP_ID y REALTIME_SFU_APP_SECRET en Cloudflare.");
      error.status = 503;
      error.code = "sfu_not_configured";
      throw error;
    }
  }
  async request(path, method, body) {
    this.requireConfig();
    const url = `${SFU_BASE}/apps/${encodeURIComponent(this.env.REALTIME_SFU_APP_ID)}${path}`;
    const headers = new Headers({
      Authorization: `Bearer ${this.env.REALTIME_SFU_APP_SECRET}`,
      Accept: "application/json"
    });
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(15e3)
    };
    if (body !== void 0) {
      headers.set("Content-Type", "application/json");
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(url, init);
    } catch (cause) {
      const error = new Error("No se pudo contactar con Cloudflare Realtime SFU.");
      error.status = cause?.name === "TimeoutError" ? 504 : 502;
      error.code = cause?.name === "TimeoutError" ? "sfu_timeout" : "sfu_network_error";
      throw error;
    }
    const raw = await response.text();
    let data = {};
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      data = { message: raw.slice(0, 500) };
    }
    if (!response.ok) {
      const error = new Error(String(data.errorDescription || data.message || data.error || `SFU HTTP ${response.status}`).slice(0, 400));
      error.status = response.status >= 500 ? 502 : response.status;
      error.code = "sfu_api_error";
      error.upstreamStatus = response.status;
      throw error;
    }
    return data;
  }
  createSession(correlationId) {
    const suffix = correlationId ? `?correlationId=${encodeURIComponent(correlationId)}` : "";
    return this.request(`/sessions/new${suffix}`, "POST");
  }
  tracksNew(sessionId, body) {
    this.assertSessionId(sessionId);
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/tracks/new`, "POST", body);
  }
  renegotiate(sessionId, sessionDescription) {
    this.assertSessionId(sessionId);
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/renegotiate`, "PUT", { sessionDescription });
  }
  closeTracks(sessionId, body) {
    this.assertSessionId(sessionId);
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/tracks/close`, "PUT", body);
  }
  updateTracks(sessionId, body) {
    this.assertSessionId(sessionId);
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/tracks/update`, "PUT", body);
  }
  inspectSession(sessionId) {
    this.assertSessionId(sessionId);
    return this.request(`/sessions/${encodeURIComponent(sessionId)}`, "GET");
  }
  assertSessionId(sessionId) {
    if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
      const error = new Error("sessionId SFU inv\xE1lido.");
      error.status = 400;
      error.code = "invalid_session_id";
      throw error;
    }
  }
};

// src/SalaPublisher.js
var ALLOWED_TRACKS = /* @__PURE__ */ new Set(["camera", "microphone", "screen", "screen-audio"]);
// La interfaz sala.html usa camelCase internamente (screenAudio), mientras que
// el Worker/SFU mantiene el nombre canónico screen-audio. Normalizamos aquí
// para que el audio de pantalla sea una publicación independiente y compatible
// sin cambiar la API interna de la sala.
function normalizeTrackName(trackName) {
  return trackName === "screenAudio" ? "screen-audio" : trackName;
}
__name(normalizeTrackName, "normalizeTrackName");
function clientTrackName(trackName) {
  return trackName === "screen-audio" ? "screenAudio" : trackName;
}
__name(clientTrackName, "clientTrackName");
function clientTrackResponse(response) {
  if (!response || typeof response !== "object" || !Array.isArray(response.tracks)) return response;
  return {
    ...response,
    tracks: response.tracks.map((track) => track && typeof track === "object" && typeof track.trackName === "string"
      ? { ...track, trackName: clientTrackName(track.trackName) }
      : track)
  };
}
__name(clientTrackResponse, "clientTrackResponse");
function validateOffer(value) {
  if (!value || value.type !== "offer" || typeof value.sdp !== "string" || value.sdp.length < 20 || value.sdp.length > 9e5) {
    const error = new Error("Se requiere una oferta SDP v\xE1lida.");
    error.status = 400;
    error.code = "invalid_sdp_offer";
    throw error;
  }
  return { type: "offer", sdp: value.sdp };
}
__name(validateOffer, "validateOffer");
function successfulTracks(requested, response) {
  const returned = Array.isArray(response?.tracks) ? response.tracks : null;
  if (!returned) return requested;
  const byMid = new Map(returned.filter((item) => item?.mid != null).map((item) => [String(item.mid), item]));
  return requested.filter((track, index) => {
    const result = byMid.get(String(track.mid)) || returned[index];
    return !result || !result.errorCode && !result.errorDescription;
  });
}
__name(successfulTracks, "successfulTracks");
var SalaPublisher = class {
  static {
    __name(this, "SalaPublisher");
  }
  constructor(signaling) {
    this.signaling = signaling;
  }
  validateTracks(tracks) {
    if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 8) {
      const error = new Error("Env\xEDa entre 1 y 8 pistas locales por operaci\xF3n.");
      error.status = 400;
      error.code = "invalid_tracks";
      throw error;
    }
    return tracks.map((track) => {
      const trackName = normalizeTrackName(track?.trackName);
      if (track?.location !== "local" || !ALLOWED_TRACKS.has(trackName) || typeof track.mid !== "string" || !/^\d{1,4}$/.test(track.mid)) {
        const error = new Error("Cada pista local requiere location=local, mid v\xE1lido y trackName permitido.");
        error.status = 400;
        error.code = "invalid_local_track";
        throw error;
      }
      return { location: "local", mid: track.mid, trackName };
    });
  }
  async publish(sessionId, body) {
    const tracks = this.validateTracks(body?.tracks);
    const sessionDescription = validateOffer(body?.sessionDescription);
    const response = await this.signaling.tracksNew(sessionId, { sessionDescription, tracks });
    return {
      response,
      successful: successfulTracks(tracks, response)
    };
  }
};

// src/SalaSubscriber.js
var ALLOWED_TRACKS2 = /* @__PURE__ */ new Set(["camera", "microphone", "screen", "screen-audio"]);
var SalaSubscriber = class {
  static {
    __name(this, "SalaSubscriber");
  }
  constructor(signaling) {
    this.signaling = signaling;
  }
  validateRemoteTracks(tracks) {
    if (!Array.isArray(tracks) || tracks.length < 1 || tracks.length > 64) {
      const error = new Error("Env\xEDa entre 1 y 64 publicaciones remotas por operaci\xF3n.");
      error.status = 400;
      error.code = "invalid_remote_tracks";
      throw error;
    }
    return tracks.map((track) => {
      const trackName = normalizeTrackName(track?.trackName);
      if (track?.location !== "remote" || !ALLOWED_TRACKS2.has(trackName) || typeof track.sessionId !== "string" || !/^[A-Za-z0-9_-]{6,180}$/.test(track.sessionId)) {
        const error = new Error("La suscripci\xF3n remota contiene una sesi\xF3n o trackName inv\xE1lidos.");
        error.status = 400;
        error.code = "invalid_remote_track";
        throw error;
      }
      return {
        location: "remote",
        sessionId: track.sessionId,
        trackName,
        ...track.simulcast && typeof track.simulcast === "object" ? { simulcast: track.simulcast } : {}
      };
    });
  }
  async subscribe(sessionId, tracks) {
    const validated = this.validateRemoteTracks(tracks);
    return this.signaling.tracksNew(sessionId, { tracks: validated });
  }
};

// src/SalaRecovery.js
var SalaRecovery = class {
  static {
    __name(this, "SalaRecovery");
  }
  constructor() {
    this.queues = /* @__PURE__ */ new Map();
  }
  run(sessionKey, operation) {
    const previous = this.queues.get(sessionKey) || Promise.resolve();
    const current = previous.catch(() => void 0).then(operation);
    this.queues.set(sessionKey, current);
    return current.finally(() => {
      if (this.queues.get(sessionKey) === current) {
        this.queues.delete(sessionKey);
      }
    });
  }
  static nextGeneration(current = 0) {
    return Math.max(0, Number(current) || 0) + 1;
  }
  static assertGeneration(expected, received) {
    const wanted = Number(expected);
    const supplied = Number(received);
    if (!Number.isSafeInteger(supplied) || supplied !== wanted) {
      const error = new Error("La operaci\xF3n pertenece a una generaci\xF3n de conexi\xF3n antigua.");
      error.status = 409;
      error.code = "stale_generation";
      throw error;
    }
  }
  static isExpired(lastSeen, now, leaseMs) {
    return !Number.isFinite(Number(lastSeen)) || now - Number(lastSeen) > leaseMs;
  }
};

// src/SalaDurableObject.js
var MAX_BODY_BYTES = 1e6;
var PARTICIPANT_LEASE_MS = 9e4;
var ALARM_INTERVAL_MS = 3e4;
var ALLOWED_ROLES = /* @__PURE__ */ new Set(["publisher", "subscriber"]);
var ALLOWED_TRACK_NAMES = /* @__PURE__ */ new Set(["camera", "microphone", "screen", "screen-audio"]);
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0"
    }
  });
}
__name(json, "json");
function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}
__name(httpError, "httpError");
async function readJson(request) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) throw httpError(413, "body_too_large", "La solicitud es demasiado grande.");
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) throw httpError(413, "body_too_large", "La solicitud es demasiado grande.");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, "invalid_json", "El cuerpo debe contener JSON v\xE1lido.");
  }
}
__name(readJson, "readJson");
function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(randomToken, "randomToken");
async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(sha256, "sha256");
function validateGeneration(body) {
  if (!Number.isSafeInteger(Number(body?.generation)) || Number(body.generation) < 1) {
    throw httpError(400, "invalid_generation", "Falta una generaci\xF3n de conexi\xF3n v\xE1lida.");
  }
  return Number(body.generation);
}
__name(validateGeneration, "validateGeneration");
function validateMids(body) {
  if (!Array.isArray(body?.tracks) || body.tracks.length < 1 || body.tracks.length > 64) {
    throw httpError(400, "invalid_tracks", "Se requiere una lista de 1 a 64 pistas.");
  }
  return body.tracks.map((track) => {
    if (!track || typeof track.mid !== "string" || !/^\d{1,4}$/.test(track.mid)) {
      throw httpError(400, "invalid_mid", "Cada pista requiere un MID v\xE1lido.");
    }
    const item = { mid: track.mid };
    const trackName = normalizeTrackName(track.trackName);
    if (track.trackName && ALLOWED_TRACK_NAMES.has(trackName)) item.trackName = trackName;
    if (track.enabled !== void 0) item.enabled = Boolean(track.enabled);
    if (track.simulcast && typeof track.simulcast === "object") item.simulcast = track.simulcast;
    return item;
  });
}
__name(validateMids, "validateMids");
var SalaDurableObject = class extends DurableObject {
  static {
    __name(this, "SalaDurableObject");
  }
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.recovery = new SalaRecovery();
    this.signaling = new SalaSignaling(env);
    this.publisher = new SalaPublisher(this.signaling);
    this.subscriber = new SalaSubscriber(this.signaling);
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      const sql = this.ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS participants (
        participant_id TEXT PRIMARY KEY,
        client_instance_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
        participant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        generation INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (participant_id, role)
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS publications (
        participant_id TEXT NOT NULL,
        publisher_session_id TEXT NOT NULL,
        track_name TEXT NOT NULL,
        mid TEXT NOT NULL,
        generation INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (participant_id, track_name)
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS subscriptions (
        subscriber_id TEXT NOT NULL,
        subscriber_session_id TEXT NOT NULL,
        publisher_session_id TEXT NOT NULL,
        track_name TEXT NOT NULL,
        mid TEXT NOT NULL,
        generation INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (subscriber_id, publisher_session_id, track_name)
      )`);
      sql.exec("CREATE INDEX IF NOT EXISTS idx_participants_last_seen ON participants(last_seen)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_publications_session ON publications(publisher_session_id, active)");
      sql.exec("CREATE INDEX IF NOT EXISTS idx_subscriptions_publisher ON subscriptions(publisher_session_id)");
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    });
  }
  rows(query, ...params) {
    return Array.from(this.ctx.storage.sql.exec(query, ...params));
  }
  first(query, ...params) {
    return this.rows(query, ...params)[0] || null;
  }
  async authorize(request, participantId) {
    const participant = this.first(
      "SELECT participant_id, token_hash FROM participants WHERE participant_id = ?",
      participantId
    );
    if (!participant) throw httpError(401, "participant_not_found", "El participante ya no pertenece a esta sala.");
    const authorization = request.headers.get("Authorization") || "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    const headerParticipantId = request.headers.get("X-Participant-ID");
    if (!token || headerParticipantId !== participantId) {
      throw httpError(401, "unauthorized", "Falta la identidad o el token de esta pesta\xF1a.");
    }
    const suppliedHash = await sha256(token);
    if (suppliedHash !== participant.token_hash) {
      throw httpError(401, "invalid_token", "El token de participante no es v\xE1lido.");
    }
    this.ctx.storage.sql.exec(
      "UPDATE participants SET last_seen = ? WHERE participant_id = ?",
      Date.now(),
      participantId
    );
    return participant;
  }
  async scheduleCleanup() {
    await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
  }
  async handleJoin(request) {
    const body = await readJson(request);
    const displayName = String(body.displayName || "Hermano").trim().slice(0, 60) || "Hermano";
    const participantId = crypto.randomUUID();
    const clientInstanceId = crypto.randomUUID();
    const token = randomToken();
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO participants (participant_id, client_instance_id, display_name, token_hash, joined_at, last_seen)
       VALUES (?, ?, ?, ?, ?, ?)`,
      participantId,
      clientInstanceId,
      displayName,
      await sha256(token),
      now,
      now
    );
    await this.scheduleCleanup();
    return json({
      ok: true,
      participant: { participantId, clientInstanceId, displayName },
      token,
      heartbeatIntervalMs: 25e3,
      leaseMs: PARTICIPANT_LEASE_MS
    }, 201);
  }
  async handleState(request) {
    const participantId = request.headers.get("X-Participant-ID") || "";
    await this.authorize(request, participantId);
    const participants = this.rows(
      "SELECT participant_id, client_instance_id, display_name, joined_at, last_seen FROM participants ORDER BY joined_at ASC"
    );
    const publications = this.rows(
      `SELECT p.participant_id, p.publisher_session_id, p.track_name, p.mid, p.generation,
              m.display_name
       FROM publications p
       JOIN participants m ON m.participant_id = p.participant_id
       WHERE p.active = 1
       ORDER BY p.updated_at ASC`
    );
    return json({
      ok: true,
      room: {
        participants,
        publications: publications.map((item) => ({
          participantId: item.participant_id,
          displayName: item.display_name,
          publisherSessionId: item.publisher_session_id,
          // Mantener el formato camelCase que espera sala.html; la base de datos
          // conserva screen-audio como nombre canónico e independiente.
          trackName: clientTrackName(item.track_name),
          generation: item.generation
        }))
      },
      serverTime: Date.now()
    });
  }
  async handleHeartbeat(request, participantId) {
    await this.authorize(request, participantId);
    const now = Date.now();
    this.ctx.storage.sql.exec("UPDATE participants SET last_seen = ? WHERE participant_id = ?", now, participantId);
    await this.scheduleCleanup();
    return json({ ok: true, serverTime: now });
  }
  getSession(participantId, role) {
    if (!ALLOWED_ROLES.has(role)) throw httpError(400, "invalid_role", "El rol debe ser publisher o subscriber.");
    const session = this.first(
      "SELECT participant_id, role, session_id, generation, created_at FROM sessions WHERE participant_id = ? AND role = ?",
      participantId,
      role
    );
    if (!session) throw httpError(409, "session_not_created", `Primero crea la sesi\xF3n ${role}.`);
    return session;
  }
  async createRoleSession(participantId, role) {
    return this.recovery.run(`new:${participantId}:${role}`, async () => {
      const existing = this.first(
        "SELECT session_id, generation, role FROM sessions WHERE participant_id = ? AND role = ?",
        participantId,
        role
      );
      if (existing) {
        await this.recovery.run(existing.session_id, async () => {
          await this.closeAndForgetSession(existing.session_id, participantId, role);
        });
      }
      const generation = SalaRecovery.nextGeneration(existing?.generation || 0);
      const correlationId = `${participantId}-${role}-${generation}`.slice(0, 100);
      const result = await this.signaling.createSession(correlationId);
      const sessionId = result?.sessionId;
      if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{6,180}$/.test(sessionId)) {
        throw httpError(502, "invalid_sfu_session", "Cloudflare no devolvi\xF3 un sessionId v\xE1lido.");
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO sessions (participant_id, role, session_id, generation, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(participant_id, role) DO UPDATE SET
           session_id = excluded.session_id,
           generation = excluded.generation,
           created_at = excluded.created_at`,
        participantId,
        role,
        sessionId,
        generation,
        Date.now()
      );
      return json({ ok: true, role, sessionId, generation });
    });
  }
  async closeRemoteSubscriptions(publisherSessionId, trackName = null) {
    const rows = trackName ? this.rows(
      "SELECT subscriber_id, subscriber_session_id, mid FROM subscriptions WHERE publisher_session_id = ? AND track_name = ?",
      publisherSessionId,
      trackName
    ) : this.rows(
      "SELECT subscriber_id, subscriber_session_id, mid FROM subscriptions WHERE publisher_session_id = ?",
      publisherSessionId
    );
    const bySubscriberSession = /* @__PURE__ */ new Map();
    for (const row of rows) {
      const key = `${row.subscriber_id}:${row.subscriber_session_id}`;
      if (!bySubscriberSession.has(key)) {
        bySubscriberSession.set(key, {
          participantId: row.subscriber_id,
          sessionId: row.subscriber_session_id,
          mids: []
        });
      }
      bySubscriberSession.get(key).mids.push({ mid: row.mid });
    }
    for (const item of bySubscriberSession.values()) {
      const closed = await this.recovery.run(item.sessionId, async () => {
        try {
          const result = await this.signaling.closeTracks(item.sessionId, { tracks: item.mids, force: true });
          const perTrack = Array.isArray(result?.tracks) ? result.tracks : [];
          return perTrack.every((track) => !track.errorCode && !track.errorDescription);
        } catch (error) {
          console.warn("No se pudo cerrar una suscripci\xF3n SFU:", error.message);
          return false;
        }
      });
      if (closed) {
        for (const track of item.mids) {
          this.ctx.storage.sql.exec(
            "DELETE FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ? AND publisher_session_id = ? AND mid = ?",
            item.participantId,
            item.sessionId,
            publisherSessionId,
            track.mid
          );
        }
      }
    }
  }
  async closeAndForgetSession(sessionId, participantId, role) {
    if (role === "publisher") await this.closeRemoteSubscriptions(sessionId);
    let mids = [];
    if (role === "publisher") {
      mids = this.rows("SELECT mid FROM publications WHERE participant_id = ? AND publisher_session_id = ?", participantId, sessionId).map((row) => ({ mid: row.mid }));
    } else {
      mids = this.rows("SELECT mid FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ?", participantId, sessionId).map((row) => ({ mid: row.mid }));
    }
    if (mids.length) {
      try {
        await this.signaling.closeTracks(sessionId, { tracks: mids, force: true });
      } catch (error) {
        console.warn("No se pudieron cerrar todas las pistas de la sesi\xF3n sustituida:", error.message);
      }
    }
    if (role === "publisher") {
      this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE publisher_session_id = ?", sessionId);
      this.ctx.storage.sql.exec("DELETE FROM publications WHERE participant_id = ? AND publisher_session_id = ?", participantId, sessionId);
    } else {
      this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ?", participantId, sessionId);
    }
  }
  async handleSessionOperation(request, participantId, role, operation) {
    await this.authorize(request, participantId);
    if (!ALLOWED_ROLES.has(role)) throw httpError(404, "unknown_role", "Sesi\xF3n desconocida.");
    if (operation === "new") {
      if (request.method !== "POST") throw httpError(405, "method_not_allowed", "Usa POST.");
      return this.createRoleSession(participantId, role);
    }
    const body = await readJson(request);
    const session = this.getSession(participantId, role);
    const generation = validateGeneration(body);
    SalaRecovery.assertGeneration(session.generation, generation);
    return this.recovery.run(session.session_id, async () => {
      const current = this.getSession(participantId, role);
      SalaRecovery.assertGeneration(current.generation, generation);
      if (operation === "tracks/new") {
        if (request.method !== "POST") throw httpError(405, "method_not_allowed", "Usa POST.");
        if (role === "publisher") {
          const result2 = await this.publisher.publish(session.session_id, body);
          const now = Date.now();
          for (const track of result2.successful) {
            const previous = this.first(
              "SELECT publisher_session_id, mid FROM publications WHERE participant_id = ? AND track_name = ? AND active = 1",
              participantId,
              track.trackName
            );
            if (previous && (previous.publisher_session_id !== session.session_id || previous.mid !== track.mid)) {
              await this.closeRemoteSubscriptions(previous.publisher_session_id, track.trackName);
            }
            this.ctx.storage.sql.exec(
              `INSERT INTO publications (participant_id, publisher_session_id, track_name, mid, generation, active, updated_at)
               VALUES (?, ?, ?, ?, ?, 1, ?)
               ON CONFLICT(participant_id, track_name) DO UPDATE SET
                 publisher_session_id = excluded.publisher_session_id,
                 mid = excluded.mid,
                 generation = excluded.generation,
                 active = 1,
                 updated_at = excluded.updated_at`,
              participantId,
              session.session_id,
              track.trackName,
              track.mid,
              generation,
              now
            );
          }
          return json({
            ...clientTrackResponse(result2.response),
            generation,
            published: result2.successful.map((track) => clientTrackName(track.trackName))
          });
        }
        const tracks = this.subscriber.validateRemoteTracks(body.tracks);
        for (const track of tracks) {
          const publication = this.first(
            "SELECT 1 AS found FROM publications WHERE publisher_session_id = ? AND track_name = ? AND active = 1",
            track.sessionId,
            track.trackName
          );
          if (!publication) {
            throw httpError(404, "publication_not_found", `No existe una publicaci\xF3n activa ${track.trackName} para esa sesi\xF3n.`);
          }
        }
        const result = await this.subscriber.subscribe(session.session_id, tracks);
        const returned = Array.isArray(result?.tracks) ? result.tracks : [];
        for (let index = 0; index < returned.length; index += 1) {
          const item = returned[index];
          const requested = tracks.find((track) => track.sessionId === item?.sessionId && track.trackName === item?.trackName) || tracks[index];
          const publisherSessionId = item?.sessionId || requested?.sessionId;
          const trackName = normalizeTrackName(item?.trackName || requested?.trackName);
          if (requested && publisherSessionId && trackName && item?.mid != null && !item.errorCode && !item.errorDescription) {
            this.ctx.storage.sql.exec(
              `INSERT INTO subscriptions (subscriber_id, subscriber_session_id, publisher_session_id, track_name, mid, generation, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(subscriber_id, publisher_session_id, track_name) DO UPDATE SET
                 subscriber_session_id = excluded.subscriber_session_id,
                 mid = excluded.mid,
                 generation = excluded.generation,
                 updated_at = excluded.updated_at`,
              participantId,
              session.session_id,
              publisherSessionId,
              trackName,
              String(item.mid),
              generation,
              Date.now()
            );
          }
        }
        return json({ ...clientTrackResponse(result), generation });
      }
      if (operation === "renegotiate") {
        if (request.method !== "PUT") throw httpError(405, "method_not_allowed", "Usa PUT.");
        const description = body.sessionDescription;
        if (!description || description.type !== "answer" || typeof description.sdp !== "string" || description.sdp.length < 20 || description.sdp.length > 9e5) {
          throw httpError(400, "invalid_sdp_answer", "Se requiere una respuesta SDP v\xE1lida.");
        }
        const result = await this.signaling.renegotiate(session.session_id, { type: "answer", sdp: description.sdp });
        return json({ ...result, generation });
      }
      if (operation === "tracks/close") {
        if (request.method !== "PUT") throw httpError(405, "method_not_allowed", "Usa PUT.");
        const tracks = validateMids(body);
        const closeBody = { tracks };
        if (body.force !== void 0) {
          if (typeof body.force !== "boolean") throw httpError(400, "invalid_force", "force debe ser booleano.");
          closeBody.force = body.force;
        }
        if (body.sessionDescription !== void 0) {
          if (body.force === true || body.sessionDescription.type !== "offer" || typeof body.sessionDescription.sdp !== "string" || body.sessionDescription.sdp.length < 20 || body.sessionDescription.sdp.length > 9e5) {
            throw httpError(400, "invalid_close_negotiation", "La negociaci\xF3n de cierre requiere una oferta SDP v\xE1lida y no admite force:true.");
          }
          closeBody.sessionDescription = body.sessionDescription;
        } else if (body.force !== true) {
          throw httpError(400, "close_mode_required", "Usa force:true o env\xEDa la oferta SDP de cierre.");
        }
        const result = await this.signaling.closeTracks(session.session_id, closeBody);
        const mids = new Set(tracks.map((track) => track.mid));
        if (role === "publisher") {
          for (const mid of mids) {
            const publication = this.first(
              "SELECT track_name FROM publications WHERE participant_id = ? AND publisher_session_id = ? AND mid = ?",
              participantId,
              session.session_id,
              mid
            );
            if (publication) await this.closeRemoteSubscriptions(session.session_id, publication.track_name);
            this.ctx.storage.sql.exec(
              "UPDATE publications SET active = 0, updated_at = ? WHERE participant_id = ? AND publisher_session_id = ? AND mid = ?",
              Date.now(),
              participantId,
              session.session_id,
              mid
            );
          }
        } else {
          for (const mid of mids) {
            this.ctx.storage.sql.exec(
              "DELETE FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ? AND mid = ?",
              participantId,
              session.session_id,
              mid
            );
          }
        }
        return json({ ...result, generation });
      }
      if (operation === "tracks/update") {
        if (request.method !== "PUT") throw httpError(405, "method_not_allowed", "Usa PUT.");
        const tracks = validateMids(body);
        const result = await this.signaling.updateTracks(session.session_id, { tracks });
        return json({ ...result, generation });
      }
      throw httpError(404, "unknown_session_operation", "Operaci\xF3n de sesi\xF3n desconocida.");
    });
  }
  async cleanupParticipant(participantId) {
    const participant = this.first("SELECT participant_id FROM participants WHERE participant_id = ?", participantId);
    if (!participant) return;
    const publisherSessions = this.rows("SELECT session_id FROM sessions WHERE participant_id = ? AND role = 'publisher'", participantId);
    for (const publisher of publisherSessions) {
      const remoteSubscriptions = this.rows(
        "SELECT subscriber_id, subscriber_session_id, mid FROM subscriptions WHERE publisher_session_id = ?",
        publisher.session_id
      );
      const bySubscriberSession = /* @__PURE__ */ new Map();
      for (const row of remoteSubscriptions) {
        const key = `${row.subscriber_id}:${row.subscriber_session_id}`;
        if (!bySubscriberSession.has(key)) bySubscriberSession.set(key, { sessionId: row.subscriber_session_id, mids: [] });
        bySubscriberSession.get(key).mids.push({ mid: row.mid });
      }
      for (const item of bySubscriberSession.values()) {
        await this.recovery.run(item.sessionId, async () => {
          try {
            await this.signaling.closeTracks(item.sessionId, { tracks: item.mids, force: true });
          } catch (error) {
            console.warn("No se pudo cerrar una suscripci\xF3n al salir un participante:", error.message);
          }
        });
      }
    }
    const sessions = this.rows("SELECT session_id, role FROM sessions WHERE participant_id = ?", participantId);
    for (const session of sessions) {
      await this.recovery.run(session.session_id, async () => {
        let tracks = [];
        if (session.role === "publisher") {
          tracks = this.rows("SELECT mid FROM publications WHERE publisher_session_id = ?", session.session_id).map((row) => ({ mid: row.mid }));
        } else {
          tracks = this.rows("SELECT mid FROM subscriptions WHERE subscriber_session_id = ?", session.session_id).map((row) => ({ mid: row.mid }));
        }
        if (tracks.length) {
          try {
            await this.signaling.closeTracks(session.session_id, { tracks, force: true });
          } catch (error) {
            console.warn("No se pudo cerrar una sesi\xF3n SFU al salir un participante:", error.message);
          }
        }
      });
    }
    this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE subscriber_id = ?", participantId);
    for (const publisher of publisherSessions) {
      this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE publisher_session_id = ?", publisher.session_id);
    }
    this.ctx.storage.sql.exec("DELETE FROM publications WHERE participant_id = ?", participantId);
    this.ctx.storage.sql.exec("DELETE FROM sessions WHERE participant_id = ?", participantId);
    this.ctx.storage.sql.exec("DELETE FROM participants WHERE participant_id = ?", participantId);
  }
  async alarm() {
    await this.ready;
    const cutoff = Date.now() - PARTICIPANT_LEASE_MS;
    const expired = this.rows("SELECT participant_id FROM participants WHERE last_seen < ?", cutoff);
    for (const participant of expired) {
      await this.cleanupParticipant(participant.participant_id);
    }
    const remaining = this.first("SELECT participant_id FROM participants LIMIT 1");
    if (remaining) await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    else await this.ctx.storage.deleteAlarm();
  }
  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/join" && request.method === "POST") return await this.handleJoin(request);
      if (path === "/state" && request.method === "GET") return await this.handleState(request);
      const heartbeat = path.match(/^\/participants\/([A-Za-z0-9_-]{6,180})\/heartbeat$/);
      if (heartbeat && request.method === "POST") return await this.handleHeartbeat(request, heartbeat[1]);
      const participantDelete = path.match(/^\/participants\/([A-Za-z0-9_-]{6,180})$/);
      if (participantDelete && request.method === "DELETE") {
        await this.authorize(request, participantDelete[1]);
        await this.cleanupParticipant(participantDelete[1]);
        return json({ ok: true, removed: true });
      }
      const sessionRoute = path.match(/^\/participants\/([A-Za-z0-9_-]{6,180})\/sessions\/(publisher|subscriber)\/(new|tracks\/new|renegotiate|tracks\/close|tracks\/update)$/);
      if (sessionRoute) {
        return await this.handleSessionOperation(request, sessionRoute[1], sessionRoute[2], sessionRoute[3]);
      }
      return json({ ok: false, error: "not_found", message: "Ruta de sala no encontrada." }, 404);
    } catch (error) {
      console.error("SalaDurableObject:", error);
      const status = Number.isInteger(error.status) ? error.status : 500;
      const code = error.code || "internal_error";
      const message = status === 500 ? "Error interno del coordinador de sala." : error.message;
      return json({ ok: false, error: code, message }, status);
    }
  }
};

// worker.js
var TURN_BASE = "https://rtc.live.cloudflare.com/v1";
var turnLookupCookie = "";
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "").split(",").map((item) => item.trim()).filter(Boolean);
}
__name(allowedOrigins, "allowedOrigins");
function originIsAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return allowedOrigins(env).includes(origin);
}
__name(originIsAllowed, "originIsAllowed");
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = allowedOrigins(env);
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type,X-Participant-ID",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
  if (origin && allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}
__name(corsHeaders, "corsHeaders");
function json2(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      ...headers
    }
  });
}
__name(json2, "json");
function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
__name(withCors, "withCors");
async function generateTurnCredentials(env) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
    const error = new Error("Configura TURN_KEY_ID y TURN_KEY_API_TOKEN en Cloudflare.");
    error.status = 503;
    error.code = "turn_not_configured";
    throw error;
  }
  const headers = new Headers({
    Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
    Accept: "application/json",
    "Content-Type": "application/json"
  });
  if (turnLookupCookie) headers.set("Cookie", turnLookupCookie);
  let response;
  try {
    response = await fetch(
      `${TURN_BASE}/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(12e3)
      }
    );
  } catch {
    const error = new Error("No se pudo contactar con Cloudflare TURN.");
    error.status = 502;
    error.code = "turn_network_error";
    throw error;
  }
  const raw = await response.text();
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { message: raw.slice(0, 300) };
  }
  if (!response.ok) {
    const error = new Error(String(data.errorDescription || data.message || data.error || `HTTP ${response.status}`).slice(0, 300));
    error.status = 502;
    error.code = "turn_credentials_error";
    throw error;
  }
  if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
    const error = new Error("Cloudflare TURN no devolvi\xF3 iceServers v\xE1lidos.");
    error.status = 502;
    error.code = "turn_invalid_response";
    throw error;
  }
  const setCookie = response.headers.get("Set-Cookie");
  if (setCookie) turnLookupCookie = setCookie.split(";")[0];
  return { iceServers: data.iceServers, ttl: 86400, provider: "cloudflare-realtime-turn" };
}
__name(generateTurnCredentials, "generateTurnCredentials");
function routeRoom(url) {
  const match = url.pathname.match(/^\/v1\/rooms\/([A-Za-z0-9_-]{1,100})(\/.*|$)$/);
  if (!match) return null;
  return { roomId: match[1], roomPath: match[2] || "/" };
}
__name(routeRoom, "routeRoom");
var worker_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!originIsAllowed(request, env)) {
      return withCors(json2({ ok: false, error: "origin_not_allowed", message: "El origen no est\xE1 incluido en ALLOWED_ORIGINS." }, 403), request, env);
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }
    try {
      if (url.pathname === "/health" && request.method === "GET") {
        return withCors(json2({
          ok: true,
          service: "cuerpo-cristo-meet-backend",
          architecture: "worker-durable-object-sqlite-cloudflare-realtime-sfu",
          durableObjectConfigured: Boolean(env.ROOMS),
          sfuConfigured: Boolean(env.REALTIME_SFU_APP_ID && env.REALTIME_SFU_APP_SECRET),
          turnConfigured: Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN)
        }), request, env);
      }
      if (url.pathname === "/v1/turn/credentials" && request.method === "POST") {
        const origin = request.headers.get("Origin");
        if (!origin || !allowedOrigins(env).includes(origin)) {
          return withCors(json2({ ok: false, error: "turn_origin_not_allowed", message: "El origen no est\xE1 autorizado para solicitar credenciales TURN." }, 403), request, env);
        }
        return withCors(json2(await generateTurnCredentials(env)), request, env);
      }
      const route = routeRoom(url);
      if (!route) {
        return withCors(json2({ ok: false, error: "not_found", message: "Ruta no encontrada." }, 404), request, env);
      }
      if (!env.ROOMS) {
        return withCors(json2({ ok: false, error: "durable_object_not_configured", message: "Falta el binding ROOMS." }, 503), request, env);
      }
      const id = env.ROOMS.idFromName(route.roomId);
      const stub = env.ROOMS.get(id);
      const internalUrl = new URL(`https://room.internal${route.roomPath}`);
      internalUrl.search = url.search;
      const forwarded = new Request(internalUrl.toString(), request);
      const response = await stub.fetch(forwarded);
      return withCors(response, request, env);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      const code = error.code || "internal_error";
      const message = status === 500 ? "Error interno del Worker." : error.message;
      return withCors(json2({ ok: false, error: code, message }, status), request, env);
    }
  }
};
// Mantener esta exportación con el mismo nombre que class_name en wrangler.jsonc.
export { SalaDurableObject };
export default worker_default;
//# sourceMappingURL=worker.js.map
