# Instagram (mensajes directos)

El asistente contesta los mensajes directos de Instagram con la misma información que usa en WhatsApp.
Código: `src/instagram.js`, rutas `/webhook/instagram`, `/auth/instagram/*`, `/api/instagram*`,
`/admin/api/instagram*` en `src/server.js`, migración `047_instagram` en `src/db.js`.
Pruebas: `node scripts/test-instagram.js` (todo simulado).

## Cómo funciona

- Un cliente de Instagram es una conversación con `customer_id = 'ig:<IGSID>'`. Entra por
  `processIncomingMessage` igual que WhatsApp, con credenciales `{ provider: 'instagram', businessId, waFallback }`.
- `whatsapp.js` manda por Instagram todo envío a un destinatario `ig:`. Los avisos al dueño (a su
  teléfono) salen por el WhatsApp del negocio si tiene; si no, solo por mail.
- En Instagram el asistente contesta siempre por escrito (no notas de voz). Textos de más de 1000 bytes
  se parten. Fotos del negocio y PDF se mandan por una dirección temporal (`/ig-media/<código>`, 15 min).
- Fotos del cliente → el modelo las ve. Audios → se transcriben (ElevenLabs). Publicaciones, reels,
  videos o stickers sin texto → respuesta honesta ("No puedo abrir ese tipo de mensaje…").
- Si el dueño contesta desde la app de Instagram, llega como eco: se guarda y el asistente se calla en
  ese chat (pausa `owner`, igual que WhatsApp). Los ecos de lo que mandó el asistente se ignoran.
- El token dura 60 días y se renueva solo cuando faltan menos de 20 (cada 6 h se revisa; a mano:
  `POST /admin/api/run-instagram-refresh` con el token de admin). Si vence, el panel pide reconectar.
- Firma del webhook: obligatoria (X-Hub-Signature-256 con el secreto de la app de Instagram o el de Meta).

## Quién puede conectar

Hasta que Meta apruebe la app (App Review), solo funcionan las cuentas de Instagram agregadas a la app
como evaluadoras. Por eso:

- Todos los paneles muestran la tarjeta "Instagram" en cuanto el servidor tiene `INSTAGRAM_APP_ID` y
  `INSTAGRAM_APP_SECRET`.
- Negocio habilitado por el admin → botón "Conectar Instagram".
- Negocio no habilitado → "Quiero conectar Instagram": queda anotado y le llega un aviso al admin
  (mail + WhatsApp, una vez).
- El admin habilita desde `/admin/negocio/<id>` (botón "Habilitar Instagram") o con
  `POST /admin/set-instagram {email, enabled}` (token de admin).
- Cuando Meta apruebe la app: `INSTAGRAM_OPEN=1` en Railway y conecta cualquiera sin habilitar.

## Configuración en Meta (una sola vez)

En developers.facebook.com → app de Daxos (la misma de WhatsApp):

1. **Agregar producto → Instagram → "API setup with Instagram login"** (no la versión con Facebook login).
2. **Configurar webhooks:** Callback URL `https://daxos.lat/webhook/instagram`; Verify token: el que
   muestra `/admin/inicio` → sección Instagram (se deriva del secreto; no hace falta otra variable).
   Verificar y guardar. Suscribir el campo **messages**.
3. **Business login de Instagram:** Redirect URL `https://daxos.lat/auth/instagram/callback`. Guardar.
4. Copiar el **Instagram app ID** y el **Instagram app secret** (están en esa misma pantalla).
5. **Roles de la app → Roles → Instagram testers:** agregar la cuenta del negocio (ej. `fragmentouy`). El
   negocio acepta desde instagram.com en la compu: Configuración → Apps y sitios web → Invitaciones de
   evaluador → Aceptar. (Si esa opción no aparece: en "API setup with Instagram login" → "Generate access
   tokens" → "Add account", iniciando sesión con la cuenta del negocio.)
6. La app tiene que estar en modo **Live** (ya lo está por WhatsApp) para que lleguen los webhooks.

## Configuración en Railway

Variables del servicio `daxos`: `INSTAGRAM_APP_ID` y `INSTAGRAM_APP_SECRET` (los del paso 4).
Opcional: `INSTAGRAM_VERIFY_TOKEN` (si no está, se usa el derivado), `INSTAGRAM_OPEN=1` (después de App Review).
`APP_URL` ya existe y arma las direcciones (`https://daxos.lat`).

## Prueba real (checklist)

1. `/admin/inicio` → Instagram: App ID ✓, Secret ✓.
2. Habilitar el negocio en `/admin/negocio/<id>`.
3. El dueño entra a su panel → Configuración → Instagram → Conectar Instagram → acepta en Instagram →
   vuelve con "Listo: Instagram quedó conectado".
4. Desde otra cuenta de Instagram, mandarle un mensaje directo al negocio → contesta en segundos.
5. En el panel → Conversaciones aparece "Instagram · @usuario".
6. Contestar desde la app de Instagram del negocio → el asistente se calla en ese chat.
7. Registros: contexto `instagram` en el error_log (conexión, descartes, firma).

## App Review (para abrirlo a todos los negocios)

Permisos a pedir: `instagram_business_basic`, `instagram_business_manage_messages`
(opcional después: Human Agent, si el dueño necesita contestar después de 24 h).

**Cómo usa la app cada permiso (texto para el formulario):**

- `instagram_business_basic`: "Daxos lee el ID y el nombre de usuario de la cuenta profesional de
  Instagram que el dueño del negocio conecta, para mostrarle en su panel qué cuenta está conectada y para
  saber a qué negocio pertenece cada mensaje que llega."
- `instagram_business_manage_messages`: "Daxos es un asistente de atención al cliente para pequeños
  negocios. Cuando un cliente le escribe al negocio por mensaje directo, Daxos lee el mensaje y responde
  automáticamente con la información que el negocio cargó (precios, horarios, productos). El dueño ve
  todas las conversaciones en el panel de Daxos y puede contestar él; cuando contesta, el asistente deja
  de responder en ese chat. Solo se responde dentro de la ventana de mensajería permitida."

**Instrucciones para el revisor:** iniciar sesión en https://daxos.lat con la cuenta de prueba (o
registrarse), ir a Configuración → Instagram → Conectar Instagram, iniciar sesión con una cuenta
profesional de Instagram y aceptar los permisos; desde otra cuenta de Instagram mandar un mensaje
directo a esa cuenta ("¿Qué horarios tienen?") y ver la respuesta automática en menos de 30 segundos;
en el panel → Conversaciones ver la conversación; escribir "quiero hablar con una persona" para ver cómo
el asistente pasa la conversación al dueño.

**Video (screencast, ~2 min):**
1. Login en daxos.lat → Configuración → tarjeta Instagram → "Conectar Instagram".
2. Pantalla de login de Instagram → aceptar permisos → vuelve con "Instagram quedó conectado".
3. Desde un celular con otra cuenta: mandar un mensaje directo → llega la respuesta automática.
4. En el panel → Conversaciones: la conversación "Instagram · @usuario" con los mensajes.
5. Escribir "quiero hablar con una persona" → respuesta de pase a una persona; el dueño recibe el aviso.
6. El dueño contesta desde el panel → el mensaje llega al cliente.

Requisitos previos de Meta: verificación del negocio (Business Verification) y política de privacidad
pública que mencione Instagram (`/privacy.html`, sección 3 y 5).

## Pendiente (v1 no lo hace)

- Comentarios de publicaciones, menciones en historias, respuestas a historias sin texto.
- Notas de voz del asistente en Instagram.
- "Solo anuncios" no aplica a Instagram.
- Tarjetas del socio (Pupi) por Instagram no se probaron con datos reales.
