# CONVIVO BFF

Backend for Frontend de CONVIVO. Punto central entre AWS API Gateway y los
microservicios. Node.js + NestJS + TypeScript.

## Arquitectura

```
Administrador
    ↓
Microsoft Entra ID
    ↓
Angular Admin
    ↓
AWS API Gateway (HTTP API)
    ↓
Lambda Authorizer "jwt-basico"
    ↓
BFF NestJS  ← este repo
    ↓
Microservicio Gastos Comunes
```

El BFF valida de forma **completa e independiente** el Access Token JWT de
Microsoft Entra ID (firma, issuer, audience, expiración) — no confía solo en
API Gateway/Lambda Authorizer — y actúa como reverse proxy hacia los
microservicios.

## Módulos

| Módulo | Responsabilidad |
|--------|-----------------|
| `config` | Carga y expone configuración por variables de entorno. |
| `auth` | Validación completa del JWT de Entra (jwks-rsa + passport-jwt). Guard global `JwtAuthGuard`; rutas públicas con `@IsPublic()`. |
| `authorization` | RBAC: `@Roles(...)` + `RolesGuard`. Mapeo claim→rol configurable (todavía sin definir en Entra). |
| `proxy` | Reverse proxy hacia microservicios. Solo Gastos Comunes por ahora. |
| `health` | Endpoint `/api/health` (liveness). |
| `messaging` | Contrato base para RabbitMQ / Amazon MQ. **Sin conexión** en esta etapa. |
| `common` | Filtro global de excepciones e interfaces compartidas. |

## Requisitos

- Node.js >= 26
- npm

## Instalación

```bash
cd bff
npm install
```

## Configuración

Copia el ejemplo y completa los valores (nunca commitees valores reales):

```bash
cp .env.example .env
```

Variables clave:

| Variable | Descripción |
|----------|-------------|
| `PORT` | Puerto del servidor (default 3000). |
| `NODE_ENV` | `development` / `production`. |
| `CORS_ORIGINS` | Orígenes permitidos separados por coma. |
| `ENTRA_TENANT_ID` | Tenant de Microsoft Entra ID. |
| `ENTRA_API_CLIENT_ID` | Client ID de la API de CONVIVO en Entra. |
| `GASTOS_COMUNES_URL` | URL base del microservicio Gastos Comunes. |
| `PROXY_TIMEOUT_MS` | Timeout de las llamadas del proxy. |
| `CLAIM_DE_ROL` / `CLAIM_MAPEO` | Claim y mapeo de roles (configurar cuando se definan los App Roles en Entra). |
| `RABBITMQ_ENABLED` | `false` hasta implementar la conexión a Amazon MQ. |

## Ejecutar

```bash
# desarrollo (watch)
npm run start:dev

# producción (build + run)
npm run build
npm run start:prod
```

## Probar health

```bash
curl http://localhost:3000/api/health
```

Respuesta esperada (HTTP 200):

```json
{
  "status": "ok",
  "service": "convivo-bff",
  "uptime": 7,
  "timestamp": "2026-09-04T00:00:00.000Z"
}
```

## Probar el proxy de Gastos Comunes

Requiere un Access Token válido de Entra ID y un microservicio corriendo en
`GASTOS_COMUNES_URL`. Sin token devuelve `401`:

```bash
curl -X GET http://localhost:3000/api/gastos/<ruta> \
  -H "Authorization: Bearer <ACCESS_TOKEN>"
```

## Mutaciones asíncronas

Las mutaciones de Espacios Comunes y Gastos Comunes no se ejecutan en la
petición: el BFF publica un comando en RabbitMQ y responde `202`
(`src/proxy/async-mutation.service.ts`).

```json
{
  "ticket_id": "<uuid>",
  "estado": "EN_COLA",
  "status_url": "/api/v1/gastos/jobs/<ticket_id>",
  "creado_en": "2026-09-04T00:00:00.000Z"
}
```

- `status_url` apunta a `/api/v1/espacios-comunes/jobs/:ticketId` o
  `/api/v1/gastos/jobs/:ticketId` (`src/proxy/jobs-proxy.controller.ts`). El
  cliente sondea ese `GET` hasta que el job termine.
- Solo el dueño del job (el `sub` del JWT con el que se creó) puede leerlo: un
  ticket ajeno responde `404`, igual que uno inexistente.
- El `202` se responde solo después de que el broker confirma la publicación
  (confirm channel). Si no hay confirmación en 5000 ms (`CONFIRM_TIMEOUT_MS`)
  o el broker responde nack, el BFF devuelve `503` sin ticket.

### Idempotency-Key

Cabecera opcional en las mutaciones asíncronas.

- Formato: `^[A-Za-z0-9_\-.:]{1,128}$` (1 a 128 caracteres: letras, números,
  `_`, `-`, `.`, `:`). Si el formato no cumple, responde `400`.
- Con key, el `ticket_id` es un UUIDv5 de `<sub>:<key>` (namespace fijo en
  `NAMESPACE_TICKET`). Un reintento con la misma key devuelve el mismo ticket y
  el consumer descarta el comando duplicado.
- Sin key, el `ticket_id` es un UUID aleatorio.
- Limitación conocida: la misma key con otro body devuelve el ticket original,
  no un `422`. El BFF no guarda estado para comparar bodies.
- Recomendación a clientes: una key por acción del usuario, reutilizada solo en
  los reintentos de esa acción (por ejemplo, tras un error de red). Una acción
  nueva lleva una key nueva.

### Colas de comandos

Definidas en `src/messaging/colas.ts`; ambas son `durable` y tienen dead-letter:

| Cola | `x-dead-letter-exchange` | `x-dead-letter-routing-key` |
| --- | --- | --- |
| `espacios_comandos_queue` | `espacios_dlx` | `espacios_comandos_dlq` |
| `gastos_comandos_queue` | `gastos.dlx` | `gastos_comandos_dlq` |

Los argumentos de una cola son inmutables: RabbitMQ responde `406
PRECONDITION_FAILED` si se redeclara con otros. El BFF y el consumer de cada
microservicio deben declararla idéntica; si cambia en uno, hay que cambiarla en
el otro.

## Errores

Todos los errores se devuelven en formato uniforme vía el filtro global:

```json
{
  "statusCode": 401,
  "code": "UNAUTHORIZED",
  "message": "Unauthorized",
  "requestId": "a07e1423-...-fe7c"
}
```

## Notas

- Los roles del BFF (`administrador`, `conserje`, `comite`) están preparados
  de forma modular; el claim/App Role definitivo de Entra se configura cuando
  se defina.
- RabbitMQ / Amazon MQ y Oracle se integrarán en etapas posteriores; no hay
  credenciales en el repositorio ni conexiones reales activas.
- El BFF propaga hacia Gastos Comunes los headers `Authorization`,
  `Content-Type` y `X-Correlation-Id` (generado si el cliente no lo envía).

## Prevención de fallos en CI y protocolo de PRs

Para evitar rechazos o fallos en GitHub Actions:

### 1. Verificación local pre-push
```bash
npm test
```
Ejecuta la suite completa de 15 suites de pruebas en Jest, incluyendo validación de filtros, proxies, circuit breaker, autenticación y convención de commits.

### 2. Formato estricto de PRs (Gitmoji)
`pr-quality.yml` valida que los títulos de PR comiencen con Gitmoji y sigan formato convencional (`^(?::\w+:|[^\w\s:]\S*)\s(\w*)(?:\(([\w$.\-*/ ]*)\))?!?:\s(.*)$`).

Ejemplos:
- `:sparkles: feat(proxy): circuit breaker con opossum`
- `:lock: fix(auth): aud claim dual validado`
- `:memo: docs(readme): documentar verificacion local`

### 3. Excepciones temporales de Trivy (`.trivyignore`)
Si se detecta un CVE `CRITICAL` en la imagen Docker base sin fix upstream, regístralo en `.trivyignore` con expiración y justificación técnica.

