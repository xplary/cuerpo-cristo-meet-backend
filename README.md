# Cuerpo de Cristo Meet — Backend SFU

Backend independiente para iniciar la migración técnica de Cuerpo de Cristo Meet hacia **Cloudflare Worker + Durable Objects SQLite + Cloudflare Realtime SFU**.

> **Importante:** este ZIP prepara la primera etapa del backend y la coordinación por sala. No sustituye todavía el `worker.js` que tienes publicado ni modifica tu `sala.html`. Incluye una copia de `sala.html` únicamente como referencia para la siguiente etapa; no la sirve ni la despliega este Worker. La integración del navegador (RTCPeerConnection, captura de cámara, micrófono, pantalla y renderizado de tarjetas) se hará en una etapa posterior, probando cada cambio por separado.

## Qué incluye esta primera etapa

- Un Durable Object SQLite por identificador de sala.
- Identidad de participante creada por el servidor en cada ingreso. Dos pestañas reciben identificadores distintos aunque escriban el mismo nombre.
- Token efímero por participante/pestaña para autenticar las operaciones de esa identidad.
- Sesiones SFU separadas por participante: `publisher` y `subscriber`.
- Generación monotónica por sesión para rechazar operaciones antiguas (`409 stale_generation`).
- Cola serial por `sessionId` para ordenar `tracks/new`, `renegotiate`, `tracks/close` y `tracks/update`.
- Registro central de publicaciones y validación de que una suscripción solo solicite publicaciones activas de la misma sala.
- Heartbeat y limpieza programada de participantes caducados mediante Durable Object Alarms.
- Proxy de credenciales TURN compatible con la ruta `/v1/turn/credentials`.
- App Secret SFU y token TURN leídos desde variables/secretos del Worker, nunca desde el navegador.

## Estructura

```text
cuerpo-cristo-meet-backend/
├── worker.js
├── wrangler.jsonc
├── package.json
├── .gitignore
├── .dev.vars.example
├── README.md
├── docs/
│   └── API.md
├── referencia/
│   └── sala.html        # copia de referencia; no se despliega con el Worker
├── tests/
│   └── SalaRecovery.test.js
└── src/
    ├── SalaDurableObject.js
    ├── SalaPublisher.js
    ├── SalaSubscriber.js
    ├── SalaSignaling.js
    └── SalaRecovery.js
```

## Antes de subirlo a GitHub

1. **No lo mezcles todavía con el repositorio de GitHub Pages.** Crea un repositorio privado independiente, por ejemplo `cuerpo-cristo-meet-backend`, para no activar un despliegue del Worker desde el repositorio del frontend.
2. Descomprime el ZIP y sube el contenido de esta carpeta a la raíz del repositorio privado.
3. Abre `wrangler.jsonc` y cambia:
   - `name`: debe coincidir exactamente con el nombre del nuevo Worker que crearás en Cloudflare. El valor inicial es `cuerpo-cristo-meet-backend`.
   - `ALLOWED_ORIGINS`: sustituye los dos ejemplos por el origen exacto de GitHub Pages y, si corresponde, el dominio propio de tu sala. No incluyas rutas como `/sala.html`; solo protocolo, host y puerto si existe.
4. No añadas App Secrets, tokens TURN ni contraseñas a GitHub.

## Conectar el repositorio a Cloudflare sin Node.js local

Puedes usar **Workers Builds** para que Cloudflare instale Wrangler y despliegue al recibir cambios en GitHub. No necesitas ejecutar Node.js en tu computadora para ese flujo.

1. En Cloudflare abre **Workers & Pages** y elige **Create application**.
2. Selecciona **Workers**, luego la opción para conectar GitHub.
3. Autoriza GitHub y elige el repositorio privado `cuerpo-cristo-meet-backend`.
4. Configura la raíz del proyecto como `/`.
5. Deja el comando de compilación vacío (este proyecto no requiere bundler). Usa como comando de despliegue `npx wrangler deploy`.
6. Asegúrate de que el nombre del Worker en Cloudflare coincida con `name` dentro de `wrangler.jsonc`.
7. Guarda y despliega.

## Variables y secretos de Cloudflare

En el Worker, abre **Settings → Variables and Secrets** y configura:

| Variable | Tipo | Valor |
|---|---|---|
| `REALTIME_SFU_APP_ID` | Variable de texto | App ID de Realtime SFU |
| `REALTIME_SFU_APP_SECRET` | Secret | App Secret de Realtime SFU |
| `TURN_KEY_ID` | Variable de texto | ID de la llave TURN |
| `TURN_KEY_API_TOKEN` | Secret | Token de la llave TURN |

`ALLOWED_ORIGINS` está en `wrangler.jsonc`. Si luego necesitas cambiarlo, modifica el archivo en GitHub y deja que Workers Builds despliegue el cambio.

## Comprobación inicial

Después de publicar, abre:

```text
https://NOMBRE-DEL-WORKER.SUBDOMINIO.workers.dev/health
```

Debe devolver `ok: true`, `durableObjectConfigured: true`, `sfuConfigured: true` y `turnConfigured: true` cuando las variables estén configuradas.

El `GET /health` solo revisa configuración. No demuestra todavía que las cámaras estén funcionando. Los archivos pasan comprobaciones de sintaxis y pruebas unitarias del módulo de recuperación, pero todavía falta una prueba de integración en el entorno real de Cloudflare SFU.

## Rutas iniciales

Todas las rutas de sala llevan el prefijo `/v1/rooms/{roomId}`. Consulta [`docs/API.md`](docs/API.md) para el contrato y ejemplos.

- `POST /v1/rooms/{roomId}/join`
- `GET /v1/rooms/{roomId}/state`
- `POST /v1/rooms/{roomId}/participants/{participantId}/heartbeat`
- `DELETE /v1/rooms/{roomId}/participants/{participantId}`
- `POST /v1/rooms/{roomId}/participants/{participantId}/sessions/publisher/new`
- `POST /v1/rooms/{roomId}/participants/{participantId}/sessions/subscriber/new`
- `POST /v1/rooms/{roomId}/participants/{participantId}/sessions/{role}/tracks/new`
- `PUT /v1/rooms/{roomId}/participants/{participantId}/sessions/{role}/renegotiate`
- `PUT /v1/rooms/{roomId}/participants/{participantId}/sessions/{role}/tracks/close`
- `PUT /v1/rooms/{roomId}/participants/{participantId}/sessions/{role}/tracks/update`
- `POST /v1/turn/credentials`

En todas las operaciones protegidas, el cliente debe enviar `Authorization: Bearer <token>` y `X-Participant-ID: <participantId>`. `join` es el único endpoint que crea y devuelve esas credenciales.

## Qué NO hacer todavía

- No reemplaces el Worker de producción que utiliza hoy `sala.html`.
- No cambies la URL SFU configurada en el HTML.
- No conectes todavía el frontend a estas rutas nuevas: el adaptador de navegador aún no está integrado.
- No pruebes este backend con la sala real hasta completar la siguiente etapa de integración y las pruebas de cámara, micrófono, pantalla y salida de participantes.

## Siguiente etapa

Crear el adaptador de navegador que usará estas rutas, sin rediseñar tarjetas ni CSS. Primero se probará una sola pestaña publicando cámara y otra recibiéndola; después se añadirá micrófono, pantalla, varios participantes, recuperación y selección de suscripciones.
