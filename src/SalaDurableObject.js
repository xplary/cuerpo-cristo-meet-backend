import { DurableObject } from "cloudflare:workers";
import { SalaSignaling } from "./SalaSignaling.js";
import { SalaPublisher } from "./SalaPublisher.js";
import { SalaSubscriber } from "./SalaSubscriber.js";
import { SalaRecovery } from "./SalaRecovery.js";

const MAX_BODY_BYTES = 1_000_000;
const PARTICIPANT_LEASE_MS = 90_000;
const ALARM_INTERVAL_MS = 30_000;
const ALLOWED_ROLES = new Set(["publisher", "subscriber"]);
const ALLOWED_TRACK_NAMES = new Set(["camera", "microphone", "screen", "screen-audio"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0"
    }
  });
}

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

async function readJson(request) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) throw httpError(413, "body_too_large", "La solicitud es demasiado grande.");
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) throw httpError(413, "body_too_large", "La solicitud es demasiado grande.");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, "invalid_json", "El cuerpo debe contener JSON válido.");
  }
}

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function validateGeneration(body) {
  if (!Number.isSafeInteger(Number(body?.generation)) || Number(body.generation) < 1) {
    throw httpError(400, "invalid_generation", "Falta una generación de conexión válida.");
  }
  return Number(body.generation);
}

function validateMids(body) {
  if (!Array.isArray(body?.tracks) || body.tracks.length < 1 || body.tracks.length > 64) {
    throw httpError(400, "invalid_tracks", "Se requiere una lista de 1 a 64 pistas.");
  }
  return body.tracks.map((track) => {
    if (!track || typeof track.mid !== "string" || !/^\d{1,4}$/.test(track.mid)) {
      throw httpError(400, "invalid_mid", "Cada pista requiere un MID válido.");
    }
    const item = { mid: track.mid };
    if (track.trackName && ALLOWED_TRACK_NAMES.has(track.trackName)) item.trackName = track.trackName;
    if (track.enabled !== undefined) item.enabled = Boolean(track.enabled);
    if (track.simulcast && typeof track.simulcast === "object") item.simulcast = track.simulcast;
    return item;
  });
}

export class SalaDurableObject extends DurableObject {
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
      throw httpError(401, "unauthorized", "Falta la identidad o el token de esta pestaña.");
    }

    const suppliedHash = await sha256(token);
    if (suppliedHash !== participant.token_hash) {
      throw httpError(401, "invalid_token", "El token de participante no es válido.");
    }

    this.ctx.storage.sql.exec(
      "UPDATE participants SET last_seen = ? WHERE participant_id = ?",
      Date.now(), participantId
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
      participantId, clientInstanceId, displayName, await sha256(token), now, now
    );
    await this.scheduleCleanup();

    return json({
      ok: true,
      participant: { participantId, clientInstanceId, displayName },
      token,
      heartbeatIntervalMs: 25_000,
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
          trackName: item.track_name,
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
      participantId, role
    );
    if (!session) throw httpError(409, "session_not_created", `Primero crea la sesión ${role}.`);
    return session;
  }

  async createRoleSession(participantId, role) {
    return this.recovery.run(`new:${participantId}:${role}`, async () => {
      const existing = this.first(
        "SELECT session_id, generation, role FROM sessions WHERE participant_id = ? AND role = ?",
        participantId, role
      );
      if (existing) {
        // Espera cualquier operación pendiente de la sesión anterior antes de
        // cerrarla y crear la nueva generación de este mismo PeerConnection.
        await this.recovery.run(existing.session_id, async () => {
          await this.closeAndForgetSession(existing.session_id, participantId, role);
        });
      }

      const generation = SalaRecovery.nextGeneration(existing?.generation || 0);
      const correlationId = `${participantId}-${role}-${generation}`.slice(0, 100);
      const result = await this.signaling.createSession(correlationId);
      const sessionId = result?.sessionId;
      if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{6,180}$/.test(sessionId)) {
        throw httpError(502, "invalid_sfu_session", "Cloudflare no devolvió un sessionId válido.");
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO sessions (participant_id, role, session_id, generation, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(participant_id, role) DO UPDATE SET
           session_id = excluded.session_id,
           generation = excluded.generation,
           created_at = excluded.created_at`,
        participantId, role, sessionId, generation, Date.now()
      );
      return json({ ok: true, role, sessionId, generation });
    });
  }

  async closeRemoteSubscriptions(publisherSessionId, trackName = null) {
    const rows = trackName
      ? this.rows(
          "SELECT subscriber_id, subscriber_session_id, mid FROM subscriptions WHERE publisher_session_id = ? AND track_name = ?",
          publisherSessionId, trackName
        )
      : this.rows(
          "SELECT subscriber_id, subscriber_session_id, mid FROM subscriptions WHERE publisher_session_id = ?",
          publisherSessionId
        );

    const bySubscriberSession = new Map();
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
          console.warn("No se pudo cerrar una suscripción SFU:", error.message);
          return false;
        }
      });

      // Conserva los registros que el SFU no confirmó; la próxima limpieza
      // puede volver a intentarlo en lugar de olvidar un MID que siga activo.
      if (closed) {
        for (const track of item.mids) {
          this.ctx.storage.sql.exec(
            "DELETE FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ? AND publisher_session_id = ? AND mid = ?",
            item.participantId, item.sessionId, publisherSessionId, track.mid
          );
        }
      }
    }
  }

  async closeAndForgetSession(sessionId, participantId, role) {
    if (role === "publisher") await this.closeRemoteSubscriptions(sessionId);

    let mids = [];
    if (role === "publisher") {
      mids = this.rows("SELECT mid FROM publications WHERE participant_id = ? AND publisher_session_id = ?", participantId, sessionId)
        .map((row) => ({ mid: row.mid }));
    } else {
      mids = this.rows("SELECT mid FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ?", participantId, sessionId)
        .map((row) => ({ mid: row.mid }));
    }
    if (mids.length) {
      try {
        await this.signaling.closeTracks(sessionId, { tracks: mids, force: true });
      } catch (error) {
        console.warn("No se pudieron cerrar todas las pistas de la sesión sustituida:", error.message);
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
    if (!ALLOWED_ROLES.has(role)) throw httpError(404, "unknown_role", "Sesión desconocida.");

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
          const result = await this.publisher.publish(session.session_id, body);
          const now = Date.now();
          for (const track of result.successful) {
            const previous = this.first(
              "SELECT publisher_session_id, mid FROM publications WHERE participant_id = ? AND track_name = ? AND active = 1",
              participantId, track.trackName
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
              participantId, session.session_id, track.trackName, track.mid, generation, now
            );
          }
          return json({ ...result.response, generation, published: result.successful.map((track) => track.trackName) });
        }

        const tracks = this.subscriber.validateRemoteTracks(body.tracks);
        for (const track of tracks) {
          const publication = this.first(
            "SELECT 1 AS found FROM publications WHERE publisher_session_id = ? AND track_name = ? AND active = 1",
            track.sessionId, track.trackName
          );
          if (!publication) {
            throw httpError(404, "publication_not_found", `No existe una publicación activa ${track.trackName} para esa sesión.`);
          }
        }
        const result = await this.subscriber.subscribe(session.session_id, tracks);
        const returned = Array.isArray(result?.tracks) ? result.tracks : [];
        for (let index = 0; index < returned.length; index += 1) {
          const item = returned[index];
          const requested = tracks.find((track) => track.sessionId === item?.sessionId && track.trackName === item?.trackName) || tracks[index];
          const publisherSessionId = item?.sessionId || requested?.sessionId;
          const trackName = item?.trackName || requested?.trackName;
          if (requested && publisherSessionId && trackName && item?.mid != null && !item.errorCode && !item.errorDescription) {
            this.ctx.storage.sql.exec(
              `INSERT INTO subscriptions (subscriber_id, subscriber_session_id, publisher_session_id, track_name, mid, generation, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(subscriber_id, publisher_session_id, track_name) DO UPDATE SET
                 subscriber_session_id = excluded.subscriber_session_id,
                 mid = excluded.mid,
                 generation = excluded.generation,
                 updated_at = excluded.updated_at`,
              participantId, session.session_id, publisherSessionId, trackName, String(item.mid), generation, Date.now()
            );
          }
        }
        return json({ ...result, generation });
      }

      if (operation === "renegotiate") {
        if (request.method !== "PUT") throw httpError(405, "method_not_allowed", "Usa PUT.");
        const description = body.sessionDescription;
        if (!description || description.type !== "answer" || typeof description.sdp !== "string" || description.sdp.length < 20 || description.sdp.length > 900000) {
          throw httpError(400, "invalid_sdp_answer", "Se requiere una respuesta SDP válida.");
        }
        const result = await this.signaling.renegotiate(session.session_id, { type: "answer", sdp: description.sdp });
        return json({ ...result, generation });
      }

      if (operation === "tracks/close") {
        if (request.method !== "PUT") throw httpError(405, "method_not_allowed", "Usa PUT.");
        const tracks = validateMids(body);
        const closeBody = { tracks };
        if (body.force !== undefined) {
          if (typeof body.force !== "boolean") throw httpError(400, "invalid_force", "force debe ser booleano.");
          closeBody.force = body.force;
        }
        if (body.sessionDescription !== undefined) {
          if (body.force === true || body.sessionDescription.type !== "offer" || typeof body.sessionDescription.sdp !== "string" || body.sessionDescription.sdp.length < 20 || body.sessionDescription.sdp.length > 900000) {
            throw httpError(400, "invalid_close_negotiation", "La negociación de cierre requiere una oferta SDP válida y no admite force:true.");
          }
          closeBody.sessionDescription = body.sessionDescription;
        } else if (body.force !== true) {
          throw httpError(400, "close_mode_required", "Usa force:true o envía la oferta SDP de cierre.");
        }
        const result = await this.signaling.closeTracks(session.session_id, closeBody);
        const mids = new Set(tracks.map((track) => track.mid));
        if (role === "publisher") {
          for (const mid of mids) {
            const publication = this.first(
              "SELECT track_name FROM publications WHERE participant_id = ? AND publisher_session_id = ? AND mid = ?",
              participantId, session.session_id, mid
            );
            if (publication) await this.closeRemoteSubscriptions(session.session_id, publication.track_name);
            this.ctx.storage.sql.exec(
              "UPDATE publications SET active = 0, updated_at = ? WHERE participant_id = ? AND publisher_session_id = ? AND mid = ?",
              Date.now(), participantId, session.session_id, mid
            );
          }
        } else {
          for (const mid of mids) {
            this.ctx.storage.sql.exec(
              "DELETE FROM subscriptions WHERE subscriber_id = ? AND subscriber_session_id = ? AND mid = ?",
              participantId, session.session_id, mid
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

      throw httpError(404, "unknown_session_operation", "Operación de sesión desconocida.");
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
      const bySubscriberSession = new Map();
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
            console.warn("No se pudo cerrar una suscripción al salir un participante:", error.message);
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
            console.warn("No se pudo cerrar una sesión SFU al salir un participante:", error.message);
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
}
