# API del coordinador de sala

Base URL: `https://TU-WORKER.workers.dev`

Todas las operaciones de sala se enrutan a un Durable Object estable por `roomId`. Usa un identificador de sala estable, por ejemplo `culto-principal`; no uses el nombre visible de una persona como identificador de sala.

## 1. Unirse

`POST /v1/rooms/{roomId}/join`

```json
{ "displayName": "Hermano" }
```

Respuesta `201`:

```json
{
  "ok": true,
  "participant": {
    "participantId": "ID-GENERADO-POR-SERVIDOR",
    "clientInstanceId": "ID-UNICO-DE-PESTAÑA",
    "displayName": "Hermano"
  },
  "token": "TOKEN-EFIMERO",
  "heartbeatIntervalMs": 25000,
  "leaseMs": 90000
}
```

Cada llamada a `join` genera una identidad diferente, aunque el nombre visible se repita.

## 2. Encabezados de operaciones autenticadas

```http
Authorization: Bearer TOKEN-EFIMERO
X-Participant-ID: ID-GENERADO-POR-SERVIDOR
Content-Type: application/json
```

El frontend deberá guardar el identificador y token de cada pestaña en `sessionStorage`, no en `localStorage` compartido entre pestañas.

## 3. Estado de sala

`GET /v1/rooms/{roomId}/state`

Devuelve participantes activos y publicaciones activas (`camera`, `microphone`, `screen`, `screen-audio`). La interfaz decidirá cuáles mostrar y cuáles suscribir. El servidor verifica que una petición de suscripción apunte a una publicación activa de esa misma sala.

## 4. Heartbeat y salida

`POST /v1/rooms/{roomId}/participants/{participantId}/heartbeat`

Sin cuerpo. El cliente debe enviarlo aproximadamente cada 25 segundos mientras esté dentro de la sala.

`DELETE /v1/rooms/{roomId}/participants/{participantId}`

Cierra las pistas registradas para ese participante, retira sus publicaciones y suscripciones y elimina su presencia. El Durable Object también limpia participantes cuyo heartbeat caduque.

## 5. Crear sesiones independientes

Crear publicador:

`POST /v1/rooms/{roomId}/participants/{participantId}/sessions/publisher/new`

Crear receptor:

`POST /v1/rooms/{roomId}/participants/{participantId}/sessions/subscriber/new`

Respuesta:

```json
{
  "ok": true,
  "role": "publisher",
  "sessionId": "SESSION-SFU",
  "generation": 1
}
```

Conserva el `sessionId` y `generation` devueltos para esa pestaña y ese rol. Cada sustitución de sesión aumenta la generación. No reutilices la generación de la sesión anterior.

## 6. Publicar pistas

`POST /v1/rooms/{roomId}/participants/{participantId}/sessions/publisher/tracks/new`

```json
{
  "generation": 1,
  "sessionDescription": { "type": "offer", "sdp": "..." },
  "tracks": [
    { "location": "local", "mid": "0", "trackName": "camera" },
    { "location": "local", "mid": "1", "trackName": "microphone" }
  ]
}
```

La respuesta de Cloudflare contiene el `sessionDescription` de tipo `answer`; el navegador debe aplicarlo con `setRemoteDescription`. El backend registra únicamente las publicaciones que el SFU devuelve como exitosas.

## 7. Suscribirse selectivamente

`POST /v1/rooms/{roomId}/participants/{participantId}/sessions/subscriber/tracks/new`

```json
{
  "generation": 1,
  "tracks": [
    {
      "location": "remote",
      "sessionId": "SESSION-PUBLICADOR",
      "trackName": "camera"
    }
  ]
}
```

El backend valida que `SESSION-PUBLICADOR` y `camera` correspondan a una publicación activa de la misma sala. La respuesta normalmente contiene una oferta SDP del SFU. El navegador deberá crear/aplicar su respuesta y enviarla al endpoint `renegotiate`.

## 8. Completar renegociación

`PUT /v1/rooms/{roomId}/participants/{participantId}/sessions/{role}/renegotiate`

```json
{
  "generation": 1,
  "sessionDescription": { "type": "answer", "sdp": "..." }
}
```

Todas las modificaciones de una misma sesión se serializan en una cola. Las sesiones `publisher` y `subscriber` tienen colas independientes.

## 9. Cerrar pistas

Cierre forzado de un MID específico:

`PUT /v1/rooms/{roomId}/participants/{participantId}/sessions/{role}/tracks/close`

```json
{
  "generation": 1,
  "tracks": [{ "mid": "0" }],
  "force": true
}
```

Para un cierre negociado, envía una oferta SDP en `sessionDescription` y omite `force:true`. El backend rechaza las peticiones ambiguas que no indiquen uno de esos dos modos.

El backend actualiza su registro local después de la respuesta del SFU. La operación usa la forma documentada por Cloudflare para dejar de reenviar pistas sin intercambiar SDP.

## 10. Errores relevantes

- `401 unauthorized` / `invalid_token`: identidad o token incorrectos.
- `404 publication_not_found`: se intenta suscribir una publicación que no está activa en esa sala.
- `409 stale_generation`: la petición pertenece a una generación antigua; no se debe reintentar con la misma sesión.
- `409 session_not_created`: hay que crear la sesión del rol antes de mutarla.
- `502` / `504`: error o timeout de SFU. No repitas automáticamente `sessions/new` si no sabes si el primer intento llegó: Cloudflare advierte que podría crear otra sesión.
