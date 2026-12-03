# MCP Events: mensajes entrantes de WhatsApp

La funcionalidad es opcional y está **desactivada por defecto**. Publicar esta versión del servidor no crea suscripciones, credenciales ni webhooks de Evolution. La activación requiere preparar almacenamiento y políticas, revisar el webhook existente y obtener autorización para las instancias y los datos que recibirán los consumidores.

## Protección frente a respuestas HTTP 410 tardías (2026-10-17)

Cada creación o renovación persiste una revisión interna nueva. Una respuesta
HTTP 410 solo retira la suscripción si sigue siendo la revisión con la que
comenzó esa entrega. Si ya se renovó o recreó la misma identidad, termina el
intento antiguo y conserva la revisión vigente y sus entregas posteriores.
Un HTTP 410 de la revisión actual continúa retirándola.

El arranque añade una columna `revision` a SQLite y asigna revisiones a las
filas existentes en una transacción. Conserva identidad, callback, clave,
expiración, cola y deduplicación. La migración es aditiva: la versión anterior
puede abrir y escribir la base con esa columna adicional. Para un rollback
de imagen, conservar la base actual; no restaurar automáticamente un backup
antiguo que descartaría renovaciones o ingresos posteriores.

La regresión cubre renovación concurrente con y sin cambio de clave, respuesta
tardía después de recrear el mismo ID, eliminación válida de la revisión vigente,
migración con cola existente y compatibilidad con escrituras del esquema anterior.
Esta corrección no demuestra que la carrera causara una interrupción histórica
ni sustituye la renovación que debe realizar el cliente oficial.

## Contrato y compatibilidad

El servidor implementa el subconjunto de [MCP Events documentado por OpenAI](https://developers.openai.com/plugins/build/mcp-events): MCP 2.0, versión `2026-07-28`, descubrimiento mediante `server/discover`, y métodos `events/list`, `events/subscribe` y `events/unsubscribe` en el mismo endpoint autenticado que las herramientas. Solo se admite entrega `webhook` con verificación del callback. No hay polling, push, replay, cursores históricos ni mensajes de control `gap`/`terminated`.

La guía de OpenAI utiliza `-32015` para errores de verificación del callback; esta implementación conserva ese código. El [borrador experimental de MCP Events](https://github.com/modelcontextprotocol/experimental-ext-triggers-events/blob/main/docs/design-sketch-proposal.md) es más amplio y actualmente propone `-32027` para ese error. No se debe tratar el borrador completo como el contrato de esta integración. Los parámetros inválidos producen `-32602`.

Con Events habilitado, HTTP utiliza el SDK oficial MCP 2 con compatibilidad con clientes anteriores para herramientas. El transporte stdio y HTTP con Events desactivado conservan el SDK anterior. Events solo se habilita en HTTP con `MCP_AUTH_MODE=oauth`; no se admite con autenticación bearer estática ni sin autenticación. El servidor exige un JWT validado con identidad `issuer`/`sub` y vencimiento.

Use Node.js 24 LTS para Events. El almacenamiento emplea `node:sqlite`; en Node.js 22 se necesita 22.13 o posterior y puede aparecer una advertencia experimental. Consulte también la [configuración del servidor OAuth](remote-deployment.md).

### Solicitudes MCP 2 y descubrimiento del cliente

Use el cliente oficial con soporte MCP 2 y su conexión OAuth existente. Una petición JSON-RPC antigua sin el envelope y los headers modernos no prueba compatibilidad con Events. El SDK comprueba su coherencia y rechaza campos ausentes o versiones incompatibles antes de ejecutar el método.

Para una comprobación de solo lectura de `server/discover`, el formato canónico implementado y probado en `tests/events-rpc.test.mjs` incluye:

```text
POST /mcp
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: server/discover
Authorization: Bearer <OAUTH_ACCESS_TOKEN>
```

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "server/discover",
  "params": {
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
}
```

El header `Mcp-Method` debe coincidir con `method`; la versión del header y `_meta` también deben coincidir. Las llamadas `tools/call` además llevan `Mcp-Name` igual al nombre de la herramienta. Deje que el cliente gestione el token; no lo copie a comandos, capturas o logs para reproducir el ejemplo.

Después de cambiar el catálogo, vuelva a escanear el servidor desde el complemento existente y confirme `events/list` con el usuario autorizado. No cree otro complemento para refrescarlo. La [guía de prueba de OpenAI](https://developers.openai.com/plugins/build/mcp-events#test-in-chatgpt) sitúa el flujo en Work web, Work con Cloud en escritorio o dots; la aparición de herramientas en una conversación anterior no demuestra que su catálogo de eventos esté actualizado.

## Configuración y archivos privados

Las siguientes rutas son ejemplos dentro del contenedor. Deben ser absolutas y accesibles para el usuario que ejecuta el proceso:

```dotenv
MCP_EVENTS_ENABLED=false
MCP_EVENTS_DATABASE=/var/lib/mcp-events/events.sqlite
MCP_EVENTS_POLICY_FILE=/run/mcp-events/policy.json
MCP_EVENTS_WEBHOOK_SECRETS_FILE=/run/mcp-events/webhook-secrets.json
```

Mantenga `MCP_EVENTS_ENABLED=false` hasta completar la revisión de activación. Solo se aceptan `true`, `false` o ausencia de la variable. Las tres rutas son obligatorias al habilitar Events; no contienen claves en variables de entorno. Se conservan las variables OAuth y Evolution existentes.

Monte `/var/lib/mcp-events` en almacenamiento persistente local y privado. El directorio debe tener permisos `0700`, y la base de datos `0600`. El proceso crea ambos con esos permisos si no existen y rechaza permisos de grupo u otros usuarios. Prepare la propiedad de los archivos para el UID/GID del contenedor; no resuelva un error de permisos haciendo los archivos públicos. La política y el archivo de secretos deben ser archivos regulares de hasta 64 KiB, con permisos `0600` dentro de un directorio privado `0700`; móntelos como solo lectura cuando sea posible.

Ejemplo de `policy.json` — reemplace el marcador por el `sub` del usuario final emitido por el proveedor OAuth, no por el nombre de una cuenta administradora:

```json
{
  "principals": {
    "<OAUTH_SUB>": {
      "enabled": true,
      "toolInstances": ["example-instance", "other-tool-instance"],
      "eventInstances": ["example-instance"],
      "eventChatScope": "individual",
      "allowEventText": false
    }
  }
}
```

Ejemplo de estructura de `webhook-secrets.json` — el marcador **no es una credencial válida**:

```json
{
  "instances": {
    "example-instance": "<REPLACE_WITH_A_RANDOM_PER_INSTANCE_SECRET>"
  }
}
```

Genere un secreto distinto por instancia mediante un gestor de secretos: por ejemplo, 32 bytes aleatorios codificados en base64url. El valor debe tener entre 32 y 1024 caracteres y usar letras, dígitos, `.`, `_`, `~`, `+`, `/`, `-` y, opcionalmente, `=` al final. No reutilice la clave de Evolution, un token OAuth ni la clave de firma de un callback. No guarde estos archivos en Git ni copie sus valores a logs o incidencias.

Los permisos de herramientas y eventos son independientes:

| Campo de política | Alcance |
| --- | --- |
| `toolInstances` | Instancias autorizadas para llamadas a herramientas HTTP. Una lista vacía deniega esas llamadas. |
| `eventInstances` | Instancias autorizadas para descubrir, crear y entregar eventos. Una lista vacía no habilita Events para esa identidad. |
| `eventChatScope` | `individual` por defecto: solo identificadores válidos de chats individuales PN/LID; excluye grupos, estados, broadcasts, canales e identificadores malformados. `all` permite los demás chats que admita el normalizador. |
| `allowEventText` | `false` por defecto: prohíbe texto en callbacks. Solo `true` permite que una suscripción lo solicite explícitamente. |
| `enabled` | `false` revoca ambos tipos de acceso para esa identidad. |

Use las listas separadas del ejemplo; la antigua lista compartida `instances` se rechaza como configuración inválida. Migre explícitamente ambos permisos antes de habilitar esta versión. No hay un permiso implícito de Events por tener acceso a una herramienta. El ejemplo conserva herramientas en dos instancias, pero solo permite eventos individuales sin texto en una.

La política se vuelve a leer al autorizar suscripciones, al procesar mensajes y antes de cada intento de entrega en cola. Sus restricciones se aplican en el servidor, aunque el cliente omita filtros o envíe argumentos más amplios. Una política ilegible o inválida deniega acceso. Para revocar una identidad, cambie `enabled` a `false` o retire la entrada mediante un reemplazo atómico del archivo privado. Los límites globales y de identidad de OAuth siguen aplicándose.

**Efecto sobre las herramientas:** con Events habilitado, las herramientas cuyo esquema no tiene `instance` se bloquean para evitar acceso global o administrativo. Las demás requieren que `toolInstances` autorice su instancia explícita o la instancia predeterminada resuelta por el servidor. No cambia `EVOLUTION_DEFAULT_INSTANCE`: conservar el acceso anterior requiere mantener las instancias pertinentes en `toolInstances`, incluida la predeterminada si los clientes omiten `instance`. Los 32 métodos de los grupos `message` y `chat` tienen ese campo; la ACL no los convierte en herramientas de solo lectura. Los filtros de chat y texto de Events no restringen lecturas o escrituras posteriores mediante herramientas. Las suscripciones siempre requieren instancias explícitas autorizadas por `eventInstances` y nunca usan el default.

## Entrada de Evolution

La ruta de recepción es independiente del endpoint MCP:

```text
POST https://mcp.example.com/webhooks/evolution/example-instance
Authorization: Bearer <PER_INSTANCE_INGRESS_SECRET>
Content-Type: application/json
```

El secreto se compara con la entrada de esa instancia en `webhook-secrets.json`. No sirve como autorización OAuth ni como acceso a herramientas. La instancia del envelope debe coincidir con la ruta. El cuerpo JSON tiene un límite de 2 MiB; la autenticación se comprueba antes de analizarlo. Un secreto ausente o incorrecto devuelve `401`, un tipo de contenido incorrecto `415`, y un cuerpo demasiado grande `413`.

El normalizador acepta `messages.upsert` con `fromMe: false`, identificadores válidos y una fecha de mensaje entre cinco minutos en el pasado y un minuto en el futuro. Descarta eventos con `type` explícito distinto de `notify`, mensajes propios, fechas ausentes o inválidas y envelopes incompatibles. No sustituye la fecha del mensaje por la hora de recepción. Rechaza también fechas anteriores a la creación exacta de cada suscripción. Como Evolution expresa la fecha con resolución de segundos, ese corte conservador puede descartar mensajes nuevos del primer segundo incompleto de la suscripción. Los eventos descartados o duplicados se reconocen con `204`; ese estado no demuestra que se haya producido una entrega.

Los eventos aceptados se deduplican y encolan en una transacción durable antes de responder `204`. Un fallo de almacenamiento o capacidad produce `503` para permitir que el emisor reintente. La garantía depende de que el emisor efectivamente reintente; no hay mecanismo de replay para recuperar eventos que nunca llegaron.

**No sobrescriba un webhook existente.** Evolution mantiene un webhook por instancia. La herramienta `evolution_webhook_set` reemplaza `enabled`, `url` y `events`; otros campos conservan su valor si no se envían. Antes de cambiarlo, revise y respalde su configuración sin revelar headers secretos. Si otro sistema ya lo consume, acuerde un relay o fanout que preserve ese consumidor. El servidor MCP no configura automáticamente Evolution. Para esta ruta fija, la integración debe entregar el envelope `messages.upsert` a la URL exacta, sin añadir sufijos por evento ni enviar contenido multimedia/base64 innecesario.

### Limitación de Evolution 2.3.7

En Evolution 2.3.7, la fuente de upserts puede aceptar tanto `notify` como `append`, pero omite esa distinción al emitir el webhook. Cuando falta `type`, no es posible identificar siempre un `append` histórico reciente. Los filtros de fecha, creación de suscripción y deduplicación reducen el riesgo, pero no garantizan excluir todo el historial reciente. No presente el evento como prueba inequívoca de un mensaje recibido en tiempo real; confirme la semántica de la versión desplegada antes de activar automatizaciones con efectos externos.

## Catálogo, suscripción y datos enviados

El único evento es `whatsapp.message.received`. `events/list` expone únicamente `eventInstances` de la identidad actual; sin instancias de eventos autorizadas no se anuncia la capacidad Events. Los argumentos admitidos son:

| Argumento | Comportamiento |
| --- | --- |
| `instances` | Obligatorio: entre 1 y 20 instancias explícitas, todas autorizadas. |
| `chat_ids` | Opcional: entre 1 y 100 identificadores exactos de chat para restringir entregas, compatibles con `eventChatScope`. No amplía el alcance de la política. |
| `include_text` | `false` por defecto. Con `allowEventText:false`, solo se acepta omitido o `false`; una petición con `true` se rechaza. Si la política lo permite, `true` incluye como máximo 4096 caracteres. |

Los metadatos incluyen instancia, ID de mensaje, ID de chat, tipo de mensaje y `from_me: false`. Los identificadores de chat también son datos sensibles aunque `include_text` sea `false`. No se entregan el envelope original, claves API, nombres de perfil, adjuntos ni contenido multimedia. El texto se limita a los campos de conversación o texto extendido admitidos.

Omitir `chat_ids` abarca todos los chats permitidos por `eventChatScope`, no todos los chats de la instancia sin restricciones. Con `individual`, se aceptan únicamente JIDs individuales con sintaxis válida de número de teléfono (PN) o identidad LID; esto no consulta ni acredita la existencia de una cuenta. No se normalizan sufijos de dispositivo/agente ni se traducen automáticamente PN y LID para un filtro exacto. Un ID de chat puede contener un teléfono. Si el callback pertenece a OpenAI, esos metadatos y el envelope de evento se envían a OpenAI; habilitar metadatos no autoriza por sí solo leer texto con otras herramientas ni ejecutar respuestas automáticas.

Ejemplo **ilustrativo, no listo para ejecutar**, de parámetros de `events/subscribe`. Crear una suscripción realiza una llamada de verificación al callback y habilita futuras entregas; necesita autorización para esa acción y ese destino:

```json
{
  "name": "whatsapp.message.received",
  "arguments": {
    "instances": ["example-instance"],
    "include_text": false
  },
  "delivery": {
    "mode": "webhook",
    "url": "https://callback.example.com/events",
    "secret": "whsec_<BASE64_OF_24_TO_64_RANDOM_BYTES>"
  },
  "cursor": null,
  "ttlMs": 3600000
}
```

La respuesta contiene `id`, `refreshBefore`, `cursor: null` y `truncated: false`. La vigencia concedida es la menor entre el TTL pedido y una hora; ya no se recorta al vencimiento del JWT usado para suscribirse, que solo debe ser válido en el momento de la llamada. Omitir `ttlMs` o enviar `null` no crea una suscripción permanente. Cada entrega vuelve a comprobar emisor, sujetos permitidos y argumentos, y borra la suscripción si dejan de cumplirse. `refreshBefore` anticipa el vencimiento real para dar margen al cliente: diez minutos antes, o la mitad de la vida si es menor de veinte minutos. Las entregas continúan hasta el vencimiento. El cliente debe obtener credenciales vigentes y renovar antes de `refreshBefore`. Consecuencia de no atar la vigencia al token: revocar un token o un grant en el proveedor OAuth no corta las entregas ya suscritas, que siguen hasta una hora (solo metadatos permitidos por la política). Para cortarlas de inmediato, revoque la identidad en la política local (`enabled: false`) o retírela de los sujetos permitidos y reinicie.

Repetir la misma identidad OAuth, URL normalizada, evento y argumentos normalizados renueva la misma suscripción. Cambiar filtros o destino crea otra identidad de suscripción; retire la anterior explícitamente si ya no se necesita. `events/unsubscribe` usa los mismos `name`, `arguments` y `delivery: {mode, url}`, sin secreto. Es idempotente y solo puede retirar la suscripción de la propia identidad. No se admiten replay ni cursores distintos de `null`; `maxAgeMs` puede omitirse o ser `0`, sin solicitar historial.

## Verificación, firma y transporte del callback

Se usa HMAC-SHA256 de [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md). La clave debe tener el prefijo `whsec_` seguido de base64 estándar canónico con padding cuando corresponda, que decodifique entre 24 y 64 bytes. Se firma exactamente `webhook-id.webhook-timestamp.body`, conservando los bytes UTF-8 del cuerpo enviado. Los headers son `webhook-id`, `webhook-timestamp`, `webhook-signature` y `X-MCP-Subscription-Id`; la firma tiene formato `v1,<base64>`.

La verificación inicial envía un challenge aleatorio firmado con cuerpo `{"type":"verification","challenge":"…"}`. El receptor debe validar la firma y devolver un estado `2xx` con JSON que repita exactamente `challenge`. El servidor compara el valor en tiempo constante. El resultado positivo se puede reutilizar durante cinco minutos para la misma identidad, URL y clave; la validación sintáctica y los controles de destino siguen aplicándose.

Solo se permiten callbacks HTTPS sin usuario, contraseña ni fragmento. Cada intento resuelve DNS de nuevo y rechaza destinos no públicos, incluidos rangos privados, loopback, link-local, multicast, reservados e IPv4 mapeada en IPv6. Si una respuesta DNS mezcla direcciones públicas y bloqueadas, se rechaza toda la resolución. La conexión se fija a una IP validada manteniendo el nombre original para Host y comprobación TLS. No se siguen redirecciones. El clasificador es conservador y puede rechazar direcciones especiales aunque tengan algún uso público.

Cada intento tiene un máximo total de 10 segundos, incluyendo DNS y lectura de respuesta. El cuerpo enviado no puede superar 256 KiB y la respuesta no puede superar 64 KiB. Los errores son categorías sin URL, cuerpo ni claves. Un fallo TLS se informa como `network_error`; los fallos de verificación se devuelven como `-32015` con una razón categorizada, no con el error de red original.

Para rotar la clave de un callback, renueve la misma suscripción con la nueva clave. Tras verificarla, las entregas llevan firmas con la clave nueva y la anterior durante cinco minutos. El receptor debe aceptar cualquiera de las claves válidas durante esa ventana. La rotación no cambia el ID del evento ni sus bytes encolados.

## Persistencia, reintentos y límites

SQLite guarda suscripciones, cola y deduplicación; utiliza WAL y transacciones con sincronización completa. Se deduplica durante 24 horas por instancia, chat e ID de mensaje. Los IDs de evento y el cuerpo se conservan entre reintentos; el timestamp y la firma de cada intento se renuevan. El receptor también debe deduplicar por ID: un fallo después de aceptar un callback puede producir otra entrega.

Los límites actuales son fijos en código, no variables de entorno:

| Límite | Valor |
| --- | --- |
| Suscripciones por identidad OAuth | 100 |
| Entregas pendientes en la base de datos | 10 000 |
| IDs conservados para deduplicación | 100 000 |
| Intentos de entrega por evento y suscripción | Hasta 8, siempre antes del vencimiento |
| Ventana de verificación y rotación | 5 minutos |

Los reintentos usan espera exponencial con jitter para errores DNS/red/timeout y HTTP `408`, `425`, `429` o `5xx`. `410` elimina la suscripción solo si conserva la revisión usada al iniciar la entrega; `413` y otros fallos permanentes no se reintentan. Vencimiento, retiro o revocación de política eliminan las entregas pendientes de la suscripción. La cola no es un archivo histórico ni garantiza entrega más allá de esos límites.

Use una sola réplica activa para esta configuración con un volumen local persistente. No comparta el archivo SQLite a través de un sistema de archivos de red ni suponga coordinación entre bases separadas. Respaldar solo `events.sqlite` mientras WAL está activo puede perder estado: use una copia consistente de SQLite o detenga el proceso y respalde el directorio completo. Los respaldos contienen claves de callback y datos de eventos; aplique los mismos permisos privados y controles de acceso. No hay cifrado de aplicación en reposo; depende de la protección del volumen y sus respaldos.

## Activación y verificación operativa

1. Mantenga Events desactivado durante la publicación del código. Ejecute las pruebas offline y confirme la compatibilidad OAuth de los clientes existentes.
2. Acuerde con el propietario `eventInstances`, chats individuales o alcance `all`, filtro exacto opcional y permiso de texto. Mantenga `allowEventText:false` salvo consentimiento para compartir texto. Revise por separado las instancias que deben conservar herramientas; la autorización OAuth por sí sola no sustituye estas decisiones.
3. Prepare el volumen, la política y los secretos privados. Verifique permisos, propietario del proceso y un respaldo recuperable del estado OAuth actual. No copie credenciales al repositorio. La imagen ejecuta como `node`; compruebe su UID/GID y asigne el volumen y los archivos a ese usuario, sin ampliar permisos para que arranque.
4. Tras aprobar la activación, habilite Events y compruebe OAuth y `server/discover`/`events/list` mediante el cliente MCP 2 canónico. Vuelva a escanear el complemento existente para actualizar el catálogo. Estas lecturas no crean suscripciones. Compruebe además una herramienta de lectura explícita y su default para confirmar que `toolInstances` preserva el acceso acordado. `/health` solo indica que el proceso responde; no demuestra funcionamiento de Events.
5. Configure el emisor Evolution únicamente después de revisar y aprobar el cambio del webhook individual y la configuración global. Use solo `MESSAGES_UPSERT`, URL fija sin sufijo (`byEvents:false`) y `base64:false`; el ingreso requiere un header bearer estático por instancia, no `headers.jwt_key`. Respalde la configuración, incluidos headers sin mostrarlos, y compare hashes de los webhooks de otras instancias para comprobar que no cambiaron. Si existe otro consumidor, preserve su flujo mediante el mecanismo acordado.
6. Cree una suscripción de prueba solo con consentimiento para el callback, los datos y las acciones posteriores. El cliente suministra URL y secreto de firma; no invente el callback ni reutilice un secreto OAuth/Evolution. Use fixtures sintéticos en un entorno de prueba para validar firma, challenge, restricciones de instancia/chat/texto en suscripción e intentos posteriores, deduplicación, revocación, reinicio y expiración. No provoque mensajes de WhatsApp reales como parte de una comprobación automática.
7. Para detener entregas, retire suscripciones o revoque la política antes de desactivar Events. Al desactivarlo desaparece la ruta de ingreso, pero se conserva el volumen: suscripciones todavía vigentes podrían retomarse al reactivarlo. Coordine la restauración del webhook externo y conserve los respaldos.

## Vigilar las suscripciones

Una suscripción dura como máximo una hora: el cliente debe renovarla antes de que expire. Si deja de hacerlo (por ejemplo, porque su conexión OAuth pide reautenticación), las entregas cesan sin ningún error visible en el servidor. Por eso, con Events activado, el servidor expone:

```
GET /health/events
{"active":1,"nextExpiry":"2026-12-03T04:13:10.000Z","lastRenewalAgeSec":412}
```

- `active`: suscripciones no vencidas.
- `nextExpiry`: vencimiento más próximo (ISO 8601) o `null`.
- `lastRenewalAgeSec`: segundos desde la última alta o renovación de una suscripción activa, o `null`. Las filas anteriores a 0.4.1 cuentan desde su creación hasta que se renuevan.

Solo devuelve conteos y horas: ningún identificador de suscripción, cuenta, chat, instancia ni URL de callback. Por eso no exige autenticación y, como `/health`, responde a cualquier `Host`, de modo que un monitor de la red privada puede consultarlo por la dirección interna del contenedor. Lleva `Cache-Control: no-store`. Sin Events, la ruta no existe (404).

Condición de alerta sugerida, consultando cada 15 minutos: `active` es menor que el número de suscripciones que espera tener (por ejemplo, 1 automatización = 1), o la respuesta no es 200, o no llega en 10 segundos. Una suscripción vencida desaparece del recuento, así que una caída se ve como un `active` menor, también cuando solo falla una de varias. `nextExpiry` y `lastRenewalAgeSec` sirven para diagnosticar, no como umbral: una suscripción vive como máximo una hora, de modo que una fila activa nunca supera esa edad. Una alerta indica que el cliente dejó de renovar: revise su conexión y la automatización antes de tocar el servidor.

Además, el servidor registra en stderr una línea por llamada a `events/*`, sin identificadores (ni sujeto, ni id de suscripción, ni callback, ni instancias, ni chats, ni secretos):

```
[evolution-api-mcp] events/subscribe ok renewal=true ttlMs=default grantedSec=3600 refreshInSec=3000
[evolution-api-mcp] events/subscribe error -32602
[evolution-api-mcp] events/subscribe error -32015 timeout
[evolution-api-mcp] events/list ok
```

`renewal=true` indica que ya existía una suscripción con la misma identidad; `ttlMs` es el valor pedido o `default`. Los errores incluyen los rechazos de esquema (`-32602`) y, para `-32015`, el motivo de la verificación del callback. Las peticiones rechazadas antes, por el guard OAuth (401/403), no generan esta línea y solo aparecen en el registro de accesos (`POST /mcp 401`). Si un cliente deja de renovar y no hay línea `events/subscribe` ni rechazos en ese registro, no llegó a llamar al servidor.

La información es agregada pero pública: cualquiera que alcance la URL ve cuántas suscripciones hay y cuándo se renuevan. Si eso no es aceptable en su despliegue, bloquee `/health/events` en el proxy y consúltelo por la red interna.

La entrega de esta implementación no constituye una activación. Ninguno de los ejemplos anteriores crea cuentas, secretos, suscripciones o webhooks por sí mismo.
