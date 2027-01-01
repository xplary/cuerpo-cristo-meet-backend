const SFU_BASE = "https://rtc.live.cloudflare.com/v1";
const SESSION_ID_RE = /^[A-Za-z0-9_-]{6,180}$/;

export class SalaSignaling {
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
      signal: AbortSignal.timeout(15000)
    };

    if (body !== undefined) {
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
    // No reintentar automáticamente: si se pierde la respuesta, la sesión podría
    // haberse creado y repetir la petición generaría otra sesión distinta.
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
      const error = new Error("sessionId SFU inválido.");
      error.status = 400;
      error.code = "invalid_session_id";
      throw error;
    }
  }
}
