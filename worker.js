import { SalaDurableObject } from "./src/SalaDurableObject.js";

export { SalaDurableObject };

const TURN_BASE = "https://rtc.live.cloudflare.com/v1";
let turnLookupCookie = "";

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function originIsAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return allowedOrigins(env).includes(origin);
}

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

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      ...headers
    }
  });
}

function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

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
        signal: AbortSignal.timeout(12000)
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
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { data = { message: raw.slice(0, 300) }; }

  if (!response.ok) {
    const error = new Error(String(data.errorDescription || data.message || data.error || `HTTP ${response.status}`).slice(0, 300));
    error.status = 502;
    error.code = "turn_credentials_error";
    throw error;
  }
  if (!Array.isArray(data.iceServers) || data.iceServers.length === 0) {
    const error = new Error("Cloudflare TURN no devolvió iceServers válidos.");
    error.status = 502;
    error.code = "turn_invalid_response";
    throw error;
  }

  const setCookie = response.headers.get("Set-Cookie");
  if (setCookie) turnLookupCookie = setCookie.split(";")[0];
  return { iceServers: data.iceServers, ttl: 86400, provider: "cloudflare-realtime-turn" };
}

function routeRoom(url) {
  const match = url.pathname.match(/^\/v1\/rooms\/([A-Za-z0-9_-]{1,100})(\/.*|$)$/);
  if (!match) return null;
  return { roomId: match[1], roomPath: match[2] || "/" };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!originIsAllowed(request, env)) {
      return withCors(json({ ok: false, error: "origin_not_allowed", message: "El origen no está incluido en ALLOWED_ORIGINS." }, 403), request, env);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    try {
      if (url.pathname === "/health" && request.method === "GET") {
        return withCors(json({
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
          return withCors(json({ ok: false, error: "turn_origin_not_allowed", message: "El origen no está autorizado para solicitar credenciales TURN." }, 403), request, env);
        }
        return withCors(json(await generateTurnCredentials(env)), request, env);
      }

      const route = routeRoom(url);
      if (!route) {
        return withCors(json({ ok: false, error: "not_found", message: "Ruta no encontrada." }, 404), request, env);
      }
      if (!env.ROOMS) {
        return withCors(json({ ok: false, error: "durable_object_not_configured", message: "Falta el binding ROOMS." }, 503), request, env);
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
      return withCors(json({ ok: false, error: code, message }, status), request, env);
    }
  }
};
