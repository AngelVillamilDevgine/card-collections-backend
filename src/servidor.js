// La API. Cada pedido de cartas pasa por `requireSession`, así que no hay forma de leer
// ni tocar la colección de otro: el usuario_id sale del token, nunca de la URL.
import Fastify from 'fastify'
import cors from '@fastify/cors'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDbPool, createHealthPool, prepareSchema, deleteExpiredSessions, readConnectionUrl } from './db.js'
import {
  hashPassword, verifyPassword, createSession, revokeSession,
  findUserByToken, validateSignupCredentials, validatePassword, getBearerToken, simulatePasswordCheck,
  changePassword, revokeOtherSessions, resetPassword,
} from './auth.js'
import { validateProfile, readProfile, saveProfile } from './profile.js'
import { validateNotice, noticeFor, markNoticeSeen, publishNotice, repeatNotice, turnOffNotice, listNotices } from './notices.js'
import {
  validateListing, createListing, updateListing, addPhoto, removePhoto, publishListing, setListingStatus, deleteListing,
  pageOfListings, listPendingListings, moderateListing, findListing, pageOfPublicListings, findPublicListing,
  shareOf, countPending, cardsOnSaleFor, markMarketSeen, PHOTO_MAX_BYTES,
} from './market.js'
import { createPhotoStore, readPhotoConfig } from './photos.js'
import { readCollection, saveCard, saveCards, replaceCollection, validateCard, validateBatch, validateReplacement, isValidCardKey } from './collection.js'
import { recordUserVisit, buildAdminSummary, parseCollections, readHealth, todayInArgentina } from './stats.js'
import { recordPulse, recordVisit } from './pulse.js'
import { parseUses, recordUses, usesSummary } from './uses.js'
import { readGroupLink, validateGroupChange, setGroupState } from './group.js'
import { createLimiter, WINDOW } from './limiter.js'
import { looksLikeTestEmail, connectionKey, oneAtATime, SIGNUPS_PER_CONNECTION, SIGNUP_PATHS } from './signup.js'

const PORT = Number(process.env.PORT ?? 8787)
// En Docker hay que escuchar en todas las interfaces o Traefik no llega al contenedor.
const HOST = process.env.DBZ_DIRECCION ?? '0.0.0.0'

// El front vive en otro dominio (Cloudflare), así que hay que decir cuáles pueden
// pedirle a esta API. Sin esto el navegador corta el pedido.
/* Quién ve las estadísticas. Por variable y no por una columna en la base: hay un solo
   admin, y así se saca a alguien sin tocar datos. */
const ADMINS = (process.env.DBZ_ADMINS ?? '')
  .split(',').map((a) => a.trim().toLowerCase()).filter(Boolean)

/* La clave del HMAC de la conexión de cada alta (signup.js): la URL de la base, que es un
   secret del swarm y no está en ningún otro lado. Sin ella (los tests) vale cualquiera. */
const SIGNUP_HMAC_KEY = readConnectionUrl() ?? 'dev'

const ALLOWED_ORIGINS = (process.env.DBZ_ORIGENES ?? 'http://localhost:5173')
  .split(',').map((o) => o.trim()).filter(Boolean)

const isAdmin = (username) => ADMINS.includes(String(username).toLowerCase())
/* Quién puede usar el Mercado. Es UNA función porque de acá salen las dos cosas que tienen
   que coincidir: el `market` de /api/yo, que le enciende el botón, y la puerta de cada ruta
   de /api/market/.

   DESDE EL 2026-12-02 ESTÁ ABIERTO A TODOS, en beta (Angel: «ponele el cartelito de Beta al
   mercado y lanzalo»). Mientras estuvo en construcción esto era `isAdmin(username)`: para
   volver a cerrarlo, es reponer eso y nada más. Lo que sigue siendo sólo del admin es la
   revisión (`/api/admin/market/…`): las publicaciones de los demás salen a revisión.

   Las dos lecturas públicas (`/api/market/public/…`) preguntan lo mismo con `null` en lugar
   de una cuenta: con el Mercado cerrado a los admins, `isAdmin(null)` da falso y se cierran solas. */
const canUseMarket = () => true

/* `photoStore` es dónde se guardan las fotos del Mercado (photos.js). Sale del entorno, y
   los tests le pasan uno de mentira. Si no hay —falta el secret o el dominio—, la API anda
   igual y subir una foto contesta que todavía no se puede. */
/* `groupLink` es el enlace de invitación al grupo de WhatsApp (group.js): sale del entorno
   (`DBZ_GRUPO_URL`), nunca del código, y los tests le pasan uno inventado. */
export function createApp(pool, healthPool = pool, { photoStore = createPhotoStore(readPhotoConfig()), groupLink = readGroupLink() } = {}) {
  const app = Fastify({
    bodyLimit: 2 * 1024 * 1024,
    logger: { level: process.env.DBZ_LOG ?? 'info' },
  })

  /* Las fotos llegan como el archivo pelado, no como JSON: una por pedido, con su tipo.
     El techo de tamaño es propio y más chico que el del resto de la API. */
  app.addContentTypeParser(['image/jpeg', 'image/webp', 'image/png'], { parseAs: 'buffer', bodyLimit: PHOTO_MAX_BYTES },
    (request, body, done) => done(null, body))

  /* `maxAge` NO ES UN DETALLE ACÁ. El PUT de cada carta manda `Content-Type` y
     `Authorization`, así que no es un pedido simple: el navegador pregunta primero con un
     OPTIONS. Sin `Access-Control-Max-Age` cada navegador usa su propio plazo y Chrome
     guarda la respuesta **cinco segundos**, o sea que casi todo toque espaciado —mirás el
     álbum, buscás la carta, tocás— paga un viaje entero de más ANTES de que salga el PUT.
     En un teléfono con datos eso son entre 300 y 3000 ms, que es exactamente lo que este
     proyecto ya mide para el viaje de guardado.

     Medido contra producción el 2026-09-27: el OPTIONS contesta 204 y NO trae la
     cabecera. Van dos horas y no un día porque **Chrome recorta a 7200 y descarta lo que
     se pase**; Firefox acepta 86400. Poner 86400 haría que Chrome —que es por donde entra
     casi toda la gente— se quedara sin nada. */
  /* HSTS también en la API, y no sólo en el front.

     La cabecera es POR HOST: la que manda cromeros.com.ar no cubre a
     api.cromeros.com.ar. Y acá importa igual o más, porque por esta puerta viajan el
     token de sesión en cada pedido y la clave al entrar. La primera visita es la única
     ventana que esto cierra —el `http://` que el navegador intenta antes de que lo
     redirijan—, pero es la ventana donde quien esté en el medio se lleva todo.

     Sin `preload` y sin `includeSubDomains`, por las mismas razones que en el `_headers`
     del front: las dos son puertas de una sola dirección y ninguna hace falta para tener
     el beneficio.

     Y VA ANTES del register de CORS, a propósito: el plugin contesta el preflight ADENTRO
     de su propio hook y corta ahí, así que un hook dado de alta después no corre para el
     OPTIONS — el 204 del preflight salía sin HSTS (medido en producción el 09-10; los
     hooks corren en orden de alta). Hay un caso OPTIONS en el test de HSTS. */
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Strict-Transport-Security', 'max-age=31536000')
  })

  app.register(cors, { origin: ALLOWED_ORIGINS, credentials: false, maxAge: 7200 })

  /* --- Freno a la fuerza bruta -------------------------------------------------
     Sin esto, probar claves contra /sesion sale gratis. Se cuenta por IP y se
     olvida solo; alcanza para lo que es, y no agrega ni una dependencia. */

  /* De dónde sale la IP del cliente, que es la clave del balde.

     Antes esto era `trustProxy: true` y `request.ip`. Fastify, con esa opción, toma el
     valor más a la IZQUIERDA de `X-Forwarded-For`, que es exactamente el que pone el
     cliente: con una cabecera distinta en cada pedido, cada intento estrenaba su propio
     contador y el tope no existía.

     Por el camino normal eso hoy no se puede explotar, porque Cloudflare reescribe esa
     cabecera y descarta lo que haya mandado el cliente — se verificó contra producción:
     doce intentos con la misma IP falsa activaron el freno, y seis con IPs distintas
     dieron 429 igual. Pero el origen es alcanzable directo por el 443, y por ahí sí la
     controlaría el atacante.

     Así que se usa `CF-Connecting-IP`. Por el camino normal no se puede falsificar, y
     por una razón más fuerte que "Cloudflare la pisa": **Cloudflare rechaza con 403, en
     el borde, cualquier pedido que traiga una cabecera CF-* puesta por el cliente**. Se
     comprobó contra producción — doce intentos con CF-Connecting-IP inventada dieron los
     doce 403 y no llegaron nunca al origen.

     Si no está, se cae al socket, que detrás de Traefik es el mismo para todos: eso falla
     CERRADO, porque quien le pegue directo al origen sin la cabecera comparte un solo
     balde con todos los que hagan lo mismo.

     LO QUE ESTO NO CIERRA, para que quede escrito: quien le pegue **directo al origen**
     por el 443 (que está abierto a internet) y encima se invente la cabecera,
     sigue estrenando contador. Cerrarlo del todo es de red, no de esta app: que al
     origen sólo lleguen los rangos de Cloudflare. Está anotado como hallazgo aparte. */
  const getClientIp = (request) => {
    const cf = request.headers['cf-connecting-ip']
    return (typeof cf === 'string' && cf.trim()) || request.ip
  }

  /* El balde cuenta FRACASOS, no intentos, y bajo dos llaves a la vez:

       ip|usuario -> el que le pega a UNA cuenta
       ip         -> el que prueba la misma clave en muchas cuentas

     Un login bueno perdona sólo la primera; la de la IP no se toca. Antes se contaban
     todos los intentos y `forgive` borraba el balde entero de la IP, así que el
     atacante se registraba una cuenta propia y la usaba de botón de reinicio: diez tiros
     a la víctima, uno bueno a la suya, y a empezar de nuevo. Eso no lo tapaba ninguna de
     las otras defensas. */
  const MAX_FAILS_PER_ACCOUNT = 10        // fracasos contra una misma cuenta
  const MAX_FAILS_PER_IP = 20             // fracasos desde una misma IP, contra las cuentas que sean
  const MAX_SIGNUP_ATTEMPTS_PER_IP = 10   // registros desde una misma IP, salgan bien o mal

  /* Las reglas del balde viven en `limiter.js`, afuera, y no en un closure de acá: el tope
     de baldes y a quién se desaloja necesitan cinco mil baldes para probarse, o sea cinco
     mil scrypt si se prueba por HTTP. Nadie corre ese test, y las dos reglas estaban mal.
     Ver `test/limiter.test.js`. */
  const limiter = createLimiter()
  const isBlocked = (bucketKey, limit) => limiter.blocked(bucketKey, limit)
  const recordFailure = (bucketKey) => limiter.fail(bucketKey)
  const forgive = (bucketKey) => limiter.forgive(bucketKey)

  const sweepTimer = setInterval(() => limiter.sweep(), WINDOW)
  sweepTimer.unref()
  app.addHook('onClose', () => clearInterval(sweepTimer))


  /* LO QUE FASTIFY CONTESTA SOLO VIENE EN INGLÉS, y el front lo muestra tal cual.
     Su cuerpo de error es `{ statusCode, error, message }`, donde `error` es el NOMBRE del
     estado HTTP — «Bad Request», «Payload Too Large»— y el front lee justamente ese campo
     porque es el que usan todas nuestras rutas. Así que un json cortado a la mitad, un
     cuerpo de más de 2 MB o una dirección que no existe le mostraban a la persona
     «Bad Request» en el medio de una app en castellano.

     No se traduce cada caso: se dicen los tres que alguien puede provocar sin querer y el
     resto cae en una frase honesta. Y `message` NO se reenvía: puede traer detalles del
     parseo que no le sirven a nadie y que además cuentan de más sobre el servidor. */
  app.setErrorHandler((e, request, reply) => {
    const statusCode = e.statusCode ?? 500
    if (statusCode >= 500) request.log.error(e)
    const message =
      e.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
        ? 'No se entendió lo que mandó la app. Probá de nuevo.'
        : statusCode === 400 ? 'No se entendió lo que mandó la app. Probá de nuevo.'
          : statusCode === 413 ? 'Eso es demasiado grande para mandarlo de una.'
            : statusCode === 429 ? 'Demasiados intentos. Probá en un rato.'
              : statusCode >= 500 ? 'El servidor tuvo un problema. Probá de nuevo en un minuto.'
                : 'No se pudo completar la operación.'
    return reply.code(statusCode).send({ error: message })
  })

  /* Y lo mismo para una dirección que no existe, que no pasa por el manejador de errores. */
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ error: 'Esa dirección no existe.' })
  )

  /* --- Sesión ---------------------------------------------------------------- */

  async function requireSession(request, reply) {
    const user = await findUserByToken(pool, getBearerToken(request))
    /* `sesion: true` DICE CUÁL DE LOS DOS 401 ES, y el servidor es el único que lo sabe.
       En `PUT /api/clave` pueden salir dos 401 con el mismo código y cuerpos indistinguibles:
       éste —el token venció o lo revocaron— y «tu clave actual no es esa». El front trata
       esa ruta con `credentialsInBody: true` justamente para que el segundo no te eche de una
       sesión sana; el precio era que el PRIMERO tampoco te echaba, así que una sesión
       muerta se mostraba como un error del formulario y el diálogo quedaba sin salida:
       escribieras lo que escribieras, no iba a andar nunca. */
    if (!user) return reply.code(401).send({ error: 'Tenés que entrar de nuevo.', sesion: true })
    request.user = user
    // `?app=1` lo manda el front cuando corre como app instalada. Va en la dirección y
    // no en una cabecera para no obligar a un pedido de permiso previo.
    /* Abrir el panel de números NO cuenta como usar la app: se anotaba tu visita del
       día ANTES de calcular nada, así que "la usaron hoy" y tu propia retención se
       inflaban con tus propios chequeos. Con 28 cuentas, mirar el panel todos los días
       era una parte medible del número que el panel existe para mostrar. */
    /* Por PREFIJO y no por ruta exacta desde que hay más de una de admin: generar una
       clave provisoria tampoco es usar la app. */
    /* Y mandar la tanda de toques de los botones tampoco: es una estadística sobre un uso que
       ya anotó el pedido que cargó la app. Si contara, los toques del admin adentro del panel
       volverían a anotarle la visita que la regla de arriba le saca. */
    const route = request.routeOptions?.url ?? ''
    if (!route.startsWith('/api/admin/') && route !== '/api/uses')
      recordUserVisit(pool, user.id, request.query?.app === '1') // una vez por día, sin esperarla
  }

  app.post('/api/registro', async (request, reply) => {
    /* El mismo freno que /sesion, que acá faltaba. Cada pedido corre un scrypt —16 MB
       y ~100 ms de CPU, con 0.5 disponibles en el contenedor—, así que un bucle trivial
       saturaba el threadpool y frenaba TODA la API, incluido /api/salud: con el
       healthcheck en rojo, Docker mata y reinicia la tarea. Y de paso llenaba la tabla
       de cuentas basura. */
    const bucketKey = limiter.key('signup', getClientIp(request))
    if (isBlocked(bucketKey, MAX_SIGNUP_ATTEMPTS_PER_IP))
      return reply.code(429).send({ error: 'Demasiados intentos. Probá en un rato.' })
    // Cuentan todos, salgan bien o mal: lo que se limita acá es crear cuentas.
    recordFailure(bucketKey)

    const { usuario: username, clave: password, from } = request.body ?? {}
    const signupFrom = SIGNUP_PATHS.has(from) ? from : null
    const validationError = validateSignupCredentials(username, password)
    if (validationError) return reply.code(400).send({ error: validationError })

    /* Mirar antes de hashear. El scrypt se evaluaba como argumento del INSERT, o sea
       que se pagaba entero aunque el usuario ya existiera y el UNIQUE fuera a rechazar
       la fila igual. El UNIQUE sigue siendo el que decide —dos registros simultáneos
       con el mismo nombre los resuelve la base, no este SELECT, que puede quedar viejo
       entre medio—; esto sólo evita pagar el scrypt por cada intento repetido. */
    const [existing] = await pool.query('SELECT 1 FROM usuario WHERE usuario = ? LIMIT 1', [username])
    if (existing.length) return reply.code(409).send({ error: 'Ese usuario ya está tomado.' })

    /* Las cuentas basura (ver signup.js): un mail de prueba no entra, y desde una misma
       conexión no se crean más de tres por día. Contar e insertar van en fila por
       conexión, porque juntos en paralelo pasaban todos; y el conteo va antes del scrypt,
       para no pagarlo cuando ya no hay lugar. */
    if (looksLikeTestEmail(username))
      return reply.code(400).send({ error: 'Ese mail parece de prueba: usá el tuyo de verdad.' })
    const signupNet = connectionKey(getClientIp(request), SIGNUP_HMAC_KEY)
    const signupResult = await oneAtATime(signupNet, async () => {
      const [[{ recentSignups }]] = await pool.query(
        'SELECT COUNT(*) recentSignups FROM usuario WHERE signup_net = ? AND creado > NOW() - INTERVAL 1 DAY',
        [signupNet]
      )
      if (recentSignups >= SIGNUPS_PER_CONNECTION) return { limitReached: true }
      try {
        const [r] = await pool.query(
          'INSERT INTO usuario (usuario, hash, signup_net, signup_from) VALUES (?, ?, ?, ?)',
          [username, await hashPassword(password), signupNet, signupFrom]
        )
        return { id: r.insertId }
      } catch (e) {
        // Dos registros a la vez con el mismo nombre: el UNIQUE de la tabla es el que
        // decide, no un SELECT previo que puede quedar viejo entre medio.
        if (e.code === 'ER_DUP_ENTRY') return { taken: true }
        throw e
      }
    })
    if (signupResult.limitReached)
      return reply.code(429).send({ error: 'Desde esta conexión ya se crearon varias cuentas hoy. Probá mañana.' })
    if (signupResult.taken) return reply.code(409).send({ error: 'Ese usuario ya está tomado.' })
    const id = signupResult.id

    recordUserVisit(pool, id, request.query?.app === '1')
    return { token: await createSession(pool, id), usuario: username, admin: isAdmin(username) }
  })

  app.post('/api/sesion', async (request, reply) => {
    // Por `key` aunque sea una sola parte: es lo que la recorta, y la IP también la manda
    // el cliente (`CF-Connecting-IP` es una cabecera).
    const ipKey = limiter.key(getClientIp(request))
    const { usuario: username, clave: password } = request.body ?? {}
    // Minúsculas porque la colación de la base tampoco distingue: si no, cambiando una
    // mayúscula se estrenaría contador contra la misma cuenta. Y recortado, porque esto
    // corre ANTES de validar nada: el nombre viene del cuerpo tal como lo mandaron.
    const accountKey = limiter.key(ipKey, typeof username === 'string' ? username.toLowerCase() : '')

    if (isBlocked(accountKey, MAX_FAILS_PER_ACCOUNT) || isBlocked(ipKey, MAX_FAILS_PER_IP))
      return reply.code(429).send({ error: 'Demasiados intentos. Probá en un rato.' })

    let row = null
    if (typeof username === 'string') {
      const [rows] = await pool.query(
        'SELECT id, usuario, hash, must_change FROM usuario WHERE usuario = ?', [username]
      )
      row = rows[0] ?? null
    }

    // El mismo mensaje exista o no el usuario: si no, se puede averiguar quién está
    // registrado probando nombres.
    const rejectLogin = () => {
      recordFailure(accountKey)
      recordFailure(ipKey)
      return reply.code(401).send({ error: 'Usuario o clave incorrectos.' })
    }

    /* Si el usuario no existe se gasta igual un scrypt contra un hash de descarte. Sin
       eso, negarle a uno inexistente vuelve al instante y a uno real recién después del
       hash: midiendo el tiempo se arma la lista de quién tiene cuenta, que es justo lo
       que el mensaje único intenta evitar. */
    if (!row || typeof password !== 'string') {
      await simulatePasswordCheck(password)
      return rejectLogin()
    }
    if (!await verifyPassword(password, row.hash)) return rejectLogin()

    // Sólo el balde de ESTA cuenta. El de la IP no se toca: si no, entrar a una cuenta
    // propia serviría de botón de reinicio para seguir probando contra las ajenas.
    forgive(accountKey)
    recordUserVisit(pool, row.id, request.query?.app === '1')
    /* `mustChange`: entró con una clave provisoria (`bin/reset-password.js`) y la app no
       lo deja seguir hasta que elija la suya. También viaja en `/api/yo`, así que
       recargar la página no se lo saltea. */
    return {
      token: await createSession(pool, row.id), usuario: row.usuario, admin: isAdmin(row.usuario),
      mustChange: Number(row.must_change) === 1,
    }
  })

  app.delete('/api/sesion', { preHandler: requireSession }, async (request) => {
    await revokeSession(pool, getBearerToken(request))
    return { chau: true }
  })

  /* Cambiar la clave, que también echa a todas las demás sesiones.

     Sin esto, a quien le robaban el token o le adivinaban la clave no tenía NADA que
     hacer: la sesión ajena vive 30 días y no había forma de cortarla ni de cambiar nada.
     La única salida era escribirle a Angel para que borrara filas a mano.

     Las dos mitades van juntas a propósito. Cambiar la clave y dejar vivas las sesiones
     abiertas no echa a nadie —el token no sabe nada de la clave—, y cerrar sesiones sin
     cambiar la clave deja entrar de nuevo al que la sabe. Por separado, cada mitad da una
     falsa sensación de haber resuelto algo.

     La sesión que hace el pedido sobrevive: si se cerraran todas, el dueño quedaría
     afuera por cuidarse. */
  app.put('/api/clave', { preHandler: requireSession }, async (request, reply) => {
    /* Con freno, y por cuenta. Acá el atacante YA tiene el token —si no, no llega—, así
       que no está adivinando desde cero; pero sin freno esto es un oráculo cómodo para
       probar la clave actual sin que el usuario se entere de nada. */
    const bucketKey = limiter.key('password', request.user.id)
    if (isBlocked(bucketKey, MAX_FAILS_PER_ACCOUNT))
      return reply.code(429).send({ error: 'Demasiados intentos. Probá en un rato.' })

    const { actual: currentPassword, nueva: newPassword } = request.body ?? {}
    if (typeof currentPassword !== 'string' || !currentPassword)
      return reply.code(400).send({ error: 'Falta tu clave actual.' })

    /* SÓLO LA CLAVE. Acá se pasaba el usuario de la cuenta por `validateSignupCredentials`, que
       lo hace pasar por el formato de mail — y hay cuentas viejas con nombre a secas, así
       que a ésas les contestaba «Para crear tu cuenta hace falta un mail» y no podían
       cambiar la clave nunca. El nombre no se está cambiando: no hay nada que validar. */
    const validationError = validatePassword(newPassword)
    if (validationError) return reply.code(400).send({ error: validationError })
    if (newPassword === currentPassword)
      return reply.code(400).send({ error: 'La clave nueva tiene que ser distinta.' })

    if (!(await changePassword(pool, request.user.id, currentPassword, newPassword))) {
      recordFailure(bucketKey)
      return reply.code(401).send({ error: 'Tu clave actual no es esa.' })
    }
    forgive(bucketKey)

    const revokedCount = await revokeOtherSessions(pool, request.user.id, getBearerToken(request))
    return { echadas: revokedCount }
  })

  /* EL AVISO DE LA COPIA VIAJA ACÁ, y no sólo en el panel. Angel: «lo único que me importa
     es que se haga la copia de seguridad, y si no se hace que ahí sí me avise».
     El bloque Salud del panel ya lo decía, pero para verlo hay que ABRIR el panel — o sea
     que si el respaldo deja de correr, el rojo está ahí y no lo mira nadie. Eso es un
     tablero, no una alarma. Yendo en `/api/yo`, el aviso aparece en la app, que se abre
     todos los días.

     Va SÓLO para el admin: al resto no le sirve de nada y es información del servidor.
     Y va CRUDA, con su `hace` en minutos, igual que en el panel: quién decide si «hace
     tres días» es un problema es el front, en `health.js`, para que el umbral viva en un
     solo lugar. */
  app.get('/api/yo', { preHandler: requireSession }, async (request) => {
    const admin = isAdmin(request.user.usuario)
    /* El aviso que a esta cuenta le falta ver (notices.js). Viaja acá para no sumar un
       pedido al arranque, y con el mismo criterio que la salud: si falla, la app entra igual. */
    const notice = await noticeFor(pool, request.user.id).catch(() => null)
    const market = canUseMarket(request.user.usuario)
    /* Las cartas que están en venta, para que el front diga cuáles le faltan a esta cuenta, y
       hasta cuándo ya se le avisó (market.js, `cardsOnSaleFor`). Con el mismo criterio que el
       aviso: si la consulta falla, la app entra igual, sin ese cartel. */
    const onSale = market ? await cardsOnSaleFor(pool, request.user.id).catch(() => null) : null
    return {
      usuario: request.user.usuario,
      /* EL NÚMERO DE LA CUENTA (2026-12-16): es el que lleva cada publicación en `seller.id` y el
         que arma la dirección del catálogo propio (`/p?v=<número>`), adonde lleva «Las mías».
         Hasta ese día la app lo sacaba de una publicación propia ya a la vista: sin ninguna, no
         había a dónde ir. */
      id: request.user.id,
      admin,
      mustChange: Number(request.user.must_change) === 1,
      /* EL NOMBRE, si lo cargó en «Mi perfil» (2026-12-09). Angel: «cuando despliego el chip,
         si tengo nombre cargado debería aparecer ahí». Van el nombre y el apellido, que es lo
         que muestra el desplegable de la cuenta, y nada más del perfil: el WhatsApp y la
         provincia no tienen por qué viajar en cada arranque. Sin cargar, el campo no viene. */
      ...(request.user.first_name ? { firstName: request.user.first_name } : {}),
      ...(request.user.last_name ? { lastName: request.user.last_name } : {}),
      /* SI ESTA CUENTA PUEDE USAR EL MERCADO. Desde el 2026-12-02, todas (está en beta). Lo
         decide el servidor y no el front: mientras estuvo en construcción era sólo el admin,
         y abrirlo fue cambiar `canUseMarket`, sin tocar el front. */
      market,
      ...(onSale ? { marketCards: onSale.cards, marketSeen: onSale.seen } : {}),
      /* Si la consulta falla, la app tiene que andar igual: un aviso que no se puede leer
         no puede ser motivo de que no entres a tus cartas. */
      ...(admin ? { salud: await readHealth(pool).catch(() => null) } : {}),
      /* Cuántas publicaciones esperan que el admin las revise: con esto el botón del Mercado
         le muestra el número en la app, sin tener que entrar a mirar. */
      ...(admin ? { marketPending: await countPending(pool).catch(() => 0) } : {}),
      ...(notice ? { notice } : {}),
    }
  })

  /* --- Los avisos ------------------------------------------------------------------ */
  /* Cerrar el aviso: queda anotado en la cuenta y no vuelve a salir, en ningún aparato. */
  app.post('/api/notice/seen', { preHandler: requireSession }, async (request, reply) => {
    if (!(await markNoticeSeen(pool, request.user.id, request.body?.id)))
      return reply.code(400).send({ error: 'Falta decir qué aviso.' })
    return reply.code(204).send()
  })

  /* Publicarlos es sólo del admin. A cualquier otro, el mismo 404 que una dirección que no
     existe, igual que el resto de /api/admin/. */
  app.get('/api/admin/notices', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    return { notices: await listNotices(pool) }
  })

  app.post('/api/admin/notices', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    const { data, error } = validateNotice(request.body)
    if (error) return reply.code(400).send({ error })
    const id = await publishNotice(pool, data)
    request.log.info({ by: request.user.usuario, notice: id }, 'aviso publicado')
    return { notices: await listNotices(pool) }
  })

  app.post('/api/admin/notices/:id/repeat', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    const id = await repeatNotice(pool, request.params.id)
    if (!id) return reply.code(404).send({ error: 'Ese aviso no existe.' })
    request.log.info({ by: request.user.usuario, notice: id }, 'aviso publicado de nuevo')
    return { notices: await listNotices(pool) }
  })

  app.post('/api/admin/notices/:id/off', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    if (!(await turnOffNotice(pool, request.params.id))) return reply.code(404).send({ error: 'Ese aviso no existe.' })
    return { notices: await listNotices(pool) }
  })

  /* --- Mi perfil, para todos ------------------------------------------------------ */
  /* Como todo lo de la cuenta, el id sale del TOKEN y nunca de la URL ni del cuerpo: no
     hay forma de leer ni escribir el perfil de otro. Nada es obligatorio; PUT reemplaza el
     perfil entero y contesta con cómo quedó. */
  app.get('/api/profile', { preHandler: requireSession }, async (request) =>
    readProfile(pool, request.user.id))

  app.put('/api/profile', { preHandler: requireSession }, async (request, reply) => {
    const { data, error } = validateProfile(request.body)
    if (error) return reply.code(400).send({ error })
    await saveProfile(pool, request.user.id, data)
    return readProfile(pool, request.user.id)
  })

  /* --- El Mercado ------------------------------------------------------------------ */
  /* ABIERTO A TODOS, EN BETA, desde el 2026-12-02. Cada ruta sigue pasando por `canUseMarket`:
     si hubiera que volver a cerrarlo, a quien no entra le toca el MISMO 404 que una dirección
     que no existe. Las reglas viven en market.js. */
  const sendResult = (reply, result, body) =>
    result.error
      ? reply.code(result.status ?? 400).send({ error: result.error, ...(result.code ? { code: result.code } : {}) })
      : body

  app.get('/api/market/listings', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    /* `seller`: el catálogo de un vendedor, que es el feed con un filtro más (ver `listListings`). */
    /* De a páginas (`limit`, `offset`) o por sus números (`ids`): contesta `{ listings, more }`. */
    /* `expansion`: las cartas de una expansión (ver `EXPANSION_ID`, en market.js). */
    const { collection, kind, mine, seller, expansion, offset, limit, ids } = request.query ?? {}
    return pageOfListings(pool, photoStore, { viewerId: request.user.id, mine: mine === '1', collection, kind, seller, expansion, offset, limit, ids })
  })

  /* Una sola, por su número: es a donde llega quien abrió un enlace compartido. */
  app.get('/api/market/listings/:id', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const listing = await findListing(pool, photoStore, request.params.id, { viewerId: request.user.id, admin: isAdmin(request.user.usuario) })
    return listing ? { listing } : reply.callNotFound()
  })

  app.post('/api/market/listings', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const { data, error } = validateListing(request.body)
    if (error) return reply.code(400).send({ error })
    const result = await createListing(pool, request.user.id, data)
    return sendResult(reply, result, { id: result.id })
  })

  /* Una foto por pedido, como el archivo pelado. Lo que no llegó como imagen —o sea, lo
     que no pasó por el lector de imágenes de arriba— no es un Buffer y se rechaza acá. */
  /* LA SESIÓN SE MIRA EN `onRequest` Y NO EN `preHandler`, sólo en esta ruta: `preHandler`
     corre DESPUÉS de leer el cuerpo, o sea que sin sesión el servidor igual se tragaba hasta
     800 KB por pedido antes de contestar 401. Así, a quien no tiene sesión no se le lee nada. */
  app.post('/api/market/listings/:id/photos', { onRequest: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    if (!Buffer.isBuffer(request.body)) return reply.code(400).send({ error: 'Mandá la foto como imagen.' })
    const result = await addPhoto(pool, photoStore, request.user.id, request.params.id, request.body, { autoApprove: isAdmin(request.user.usuario) })
    /* El techo del bucket cortó una subida: que quede en el log, además del aviso del panel. */
    if (result.code === 'storage') request.log.warn({ by: request.user.usuario }, 'las fotos llegaron al techo: subida rechazada')
    if (result.code === 'uploads' || result.code === 'uploads-day')
      request.log.warn({ by: request.user.usuario, code: result.code }, 'tope diario de subidas: subida rechazada')
    return sendResult(reply, result, { photo: result.photo })
  })

  /* EDITAR (2026-12-15): los mismos datos que al crear, con las mismas reglas. Contesta la
     publicación como quedó —con su estado: la de una cuenta común puede haber vuelto a
     revisión, ver `updateListing`—. El dueño sale del token, como siempre. */
  app.put('/api/market/listings/:id', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const { data, error } = validateListing(request.body)
    if (error) return reply.code(400).send({ error })
    const admin = isAdmin(request.user.usuario)
    const result = await updateListing(pool, request.user.id, request.params.id, data, { autoApprove: admin })
    if (result.error) return sendResult(reply, result)
    const listing = await findListing(pool, photoStore, result.id, { viewerId: request.user.id, admin })
    return listing ? { listing } : reply.callNotFound()
  })

  app.delete('/api/market/listings/:id/photos/:photoId', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const result = await removePhoto(pool, photoStore, request.user.id, request.params.id, request.params.photoId)
    return sendResult(reply, result, { ok: true })
  })

  /* Publicar: sale a revisión, o derecho al feed si quien publica es admin. */
  app.post('/api/market/listings/:id/publish', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const result = await publishListing(pool, request.user.id, request.params.id, { autoApprove: isAdmin(request.user.usuario) })
    return sendResult(reply, result, { status: result.status })
  })

  app.post('/api/market/listings/:id/status', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const result = await setListingStatus(pool, request.user.id, request.params.id, request.body?.status)
    return sendResult(reply, result, { status: result.status })
  })

  /* Cerrar el cartel de «se vende una carta que te falta»: queda anotado en la cuenta hasta
     cuándo se le avisó, y lo que ya vio no vuelve a salir en ningún aparato. */
  app.post('/api/market/seen', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    if (!(await markMarketSeen(pool, request.user.id, request.body?.at)))
      return reply.code(400).send({ error: 'Falta decir hasta cuándo.' })
    return reply.code(204).send()
  })

  app.delete('/api/market/listings/:id', { preHandler: requireSession }, async (request, reply) => {
    if (!canUseMarket(request.user.usuario)) return reply.callNotFound()
    const admin = isAdmin(request.user.usuario)
    const result = await deleteListing(pool, photoStore, request.params.id, { userId: request.user.id, admin })
    if (!result.error && admin) request.log.info({ by: request.user.usuario, listing: request.params.id }, 'publicación borrada')
    return sendResult(reply, result, { ok: true })
  })

  /* MIRAR SIN SESIÓN (2026-12-02). Públicas: el feed y una publicación por su número, para
     quien todavía no tiene cuenta —o abrió un enlace compartido en un navegador donde no
     entró—. Sólo lo publicado y vigente, y SIN el WhatsApp del vendedor (el porqué, en
     `listPublicListings`): contactar, publicar y manejar las propias siguen pidiendo sesión,
     arriba. Pasan por `canUseMarket` como todas —si el Mercado se cierra, esto se cierra con
     él— y `mine` ni se lee: mande lo que mande quien pregunta, la respuesta es la misma. */
  app.get('/api/market/public/listings', async (request, reply) => {
    if (!canUseMarket(null)) return reply.callNotFound()
    const { collection, kind, seller, expansion, offset, limit, ids } = request.query ?? {}
    return pageOfPublicListings(pool, photoStore, { collection, kind, seller, expansion, offset, limit, ids })
  })

  app.get('/api/market/public/listings/:id', async (request, reply) => {
    if (!canUseMarket(null)) return reply.callNotFound()
    const listing = await findPublicListing(pool, photoStore, request.params.id)
    return listing ? { listing } : reply.callNotFound()
  })

  /* LA VISTA PREVIA AL COMPARTIR. Pública y sin sesión: la pide la función de Pages que arma
     la tarjeta (`functions/p/[id].js` en el front), no una persona. Sólo lo publicado, y sólo
     título, precio y portada (ver `shareOf`). El 404 es el de siempre. */
  app.get('/api/market/share/:id', async (request, reply) => {
    const listing = await shareOf(pool, photoStore, request.params.id)
    return listing ?? reply.callNotFound()
  })

  /* LA REVISIÓN A MANO, que es de Angel: «yo tengo que aprobar a mano las publicaciones por
     ahora». Sólo el admin ve lo que espera y decide. */
  app.get('/api/admin/market/pending', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    return { listings: await listPendingListings(pool, photoStore, request.user.id) }
  })

  for (const [action, approve] of [['approve', true], ['reject', false]]) {
    app.post(`/api/admin/market/listings/:id/${action}`, { preHandler: requireSession }, async (request, reply) => {
      if (!isAdmin(request.user.usuario)) return reply.callNotFound()
      if (!(await moderateListing(pool, request.params.id, approve)))
        return reply.code(404).send({ error: 'Esa publicación no está esperando revisión.' })
      request.log.info({ by: request.user.usuario, listing: request.params.id, action }, 'publicación moderada')
      return { listings: await listPendingListings(pool, photoStore, request.user.id) }
    })
  }

  /* --- Sólo para el admin: las estadísticas y la clave provisoria ------------------ */
  /* LA CLAVE PROVISORIA, DESDE EL PANEL. Lo mismo que `bin/reset-password.js` pero con un
     botón en la lista de usuarios, que es lo que pidió Angel. A quien no es admin,
     `callNotFound`: el MISMO 404 que una dirección inexistente. La ruta igual es pública
     (viaja en el bundle); lo que la protege es `isAdmin`, no esconderla. Deja rastro en el
     log —quién la generó y para quién, nunca la clave— porque es una acción sobre la
     cuenta de otra persona.

     UNA CUENTA DE ADMIN NO SE RESETEA DESDE ACÁ, y lo encontró la revisión adversarial del
     2026-09-30: con un token de admin robado —dura 30 días— alcanzaba un pedido para
     resetear la cuenta del propio admin, entrar con la provisoria, cambiarla, y echar al
     dueño de todas sus sesiones (lo probó contra la base de prueba). Antes de esta ruta,
     un token robado sólo leía el panel. Las cuentas de admin van por el script, que pide
     SSH. */
  app.post('/api/admin/reset-password', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    const { usuario: username } = request.body ?? {}
    if (typeof username !== 'string' || !username) return reply.code(400).send({ error: 'Falta la cuenta.' })
    const [rows] = await pool.query('SELECT id, usuario FROM usuario WHERE usuario = ?', [username])
    if (!rows.length) return reply.code(404).send({ error: 'No existe esa cuenta.' })
    if (isAdmin(rows[0].usuario))
      return reply.code(400).send({ error: 'Una cuenta de admin se resetea desde el servidor, con bin/reset-password.js.' })
    const temp = await resetPassword(pool, rows[0].id)
    request.log.info({ by: request.user.usuario, target: rows[0].usuario }, 'clave provisoria generada')
    return { usuario: rows[0].usuario, temp }
  })

  app.get('/api/admin/resumen', { preHandler: requireSession }, async (request, reply) => {
    /* 404 y no 403 — y el MISMO 404 que una dirección inexistente (`callNotFound`): con un
       cuerpo propio, «No existe.» contra «Esa dirección no existe.», se distinguía igual. */
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    /* El front manda qué prefijos son de cada colección y cuáles de ésos se marcan pero no
       cuentan (`aparte`). Si no manda nada —o manda cualquier cosa— el panel contesta igual,
       sin partir por colección. */
    return {
      ...(await buildAdminSummary(pool, parseCollections(request.query?.cols, request.query?.aparte))),
      /* El enlace del grupo de WhatsApp, para el botón «Invitar» de la lista de cuentas.
         `null` si el servicio no lo tiene configurado: el panel no ofrece invitar. */
      groupLink,
    }
  })

  /* EL GRUPO DE WHATSAPP (group.js): el admin anota a quién ya invitó y quién ya está, desde
     la lista de cuentas. Sólo llegan las marcas que cambian; lo que no viene no se toca. A
     quien no es admin, el 404 de siempre. Deja rastro en el log, como la clave provisoria:
     es una acción sobre la cuenta de otra persona. */
  app.post('/api/admin/group', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    const { error, username, change } = validateGroupChange(request.body)
    if (error) return reply.code(400).send({ error })
    const result = await setGroupState(pool, username, change)
    if (!result) return reply.code(404).send({ error: 'No existe esa cuenta.' })
    request.log.info({ by: request.user.usuario, target: result.usuario, ...change }, 'grupo de WhatsApp')
    return result
  })

  /* --- Cuánto se usa cada botón (uses.js) ------------------------------------ */

  /* La tanda de toques que junta el front. Contesta 204 SIEMPRE que haya sesión, valga o no lo
     que llegó: lo que no vale se saltea adentro de `parseUses`, y el front no mira la respuesta.
     El cuerpo de una tanda de verdad no pasa de 3 KB. */
  app.post('/api/uses', { preHandler: requireSession, bodyLimit: 8 * 1024 }, async (request, reply) => {
    await recordUses(pool, request.user.id, todayInArgentina(), parseUses(request.body))
    return reply.code(204).send()
  })

  /* El resumen, para el panel. Va APARTE de `/api/admin/resumen` a propósito: son cuatro
     consultas que sólo hacen falta cuando se abre la pantalla de los botones, y Angel ya sacó
     del resumen lo que se calculaba en cada apertura sin que nadie lo mirara («no quiero gastar
     procesamiento al pedo»). Los toques de los admins no cuentan. */
  app.get('/api/admin/uses', { preHandler: requireSession }, async (request, reply) => {
    if (!isAdmin(request.user.usuario)) return reply.callNotFound()
    return usesSummary(pool, todayInArgentina(), ADMINS)
  })

  /* --- Colección ------------------------------------------------------------- */

  app.get('/api/coleccion', { preHandler: requireSession }, async (request) =>
    readCollection(pool, request.user.id))

  // El camino caliente: un toque en una carta manda sólo esa carta.
  app.put('/api/cartas/:cardKey', { preHandler: requireSession }, async (request, reply) => {
    const { cardKey } = request.params
    if (!isValidCardKey(cardKey)) return reply.code(400).send({ error: 'Clave inválida.' })

    const validationError = validateCard(request.body)
    if (validationError) return reply.code(400).send({ error: validationError })

    await saveCard(pool, request.user.id, cardKey, request.body.cantidad, request.body.estado)
    return reply.code(204).send()
  })

  /* Varias cartas juntas: la carga masiva del front. Una sola transacción, y sólo agrega o
     cambia lo que llega (cantidad 0 saca la carta). NO borra lo que no viene: eso es el
     reemplazo de abajo. Ver `validateBatch`. */
  app.post('/api/cartas/lote', { preHandler: requireSession }, async (request, reply) => {
    const validationError = validateBatch(request.body)
    if (validationError) return reply.code(400).send({ error: validationError })
    return await saveCards(pool, request.user.id, request.body.cartas)
  })

  // La colección entera. La usa "Restaurar una copia", no el uso diario.
  app.put('/api/coleccion', { preHandler: requireSession }, async (request, reply) => {
    const { estados: conditions, cantidades: quantities } = request.body ?? {}
    if (typeof quantities !== 'object' || quantities === null)
      return reply.code(400).send({ error: 'Falta "cantidades".' })

    /* Las tres guardas del reemplazo viven en `collection.js` y no acá, aunque esta ruta
       sea la única que las usaba: `bin/import-collection.js` llama a `replaceCollection()` directo, sin
       pasar por HTTP, y por eso no tenía NINGUNA de las tres. Ver `validateReplacement`. */
    const validationError = validateReplacement({ estados: conditions, cantidades: quantities })
    if (validationError) return reply.code(400).send({ error: validationError })

    return { cartas: await replaceCollection(pool, request.user.id, { estados: conditions, cantidades: quantities }) }
  })

  /* --- Para el deploy: si esto no contesta, la versión nueva no sirve. ---------
     Toca la base a propósito: un proceso vivo que no llega al MySQL no sirve.

     Pero por un pool APARTE, de una conexión. Este endpoint decide si el swarm mata la
     tarea, y no puede decidirlo con la cola que llenó el propio tráfico: con diez
     reemplazos simultáneos quedaba esperando turno, el swarm lo daba por muerto y
     reiniciaba justo cuando más carga había. En los tests no hay pool aparte y usa el
     mismo, que es lo que corresponde ahí. */
  app.get('/api/salud', async (request, reply) => {
    try {
      await healthPool.query('SELECT 1')
    } catch {
      return reply.code(503).send({ bien: false, error: 'sin base' })
    }
    return { bien: true, version: process.env.DBZ_VERSION ?? 'dev' }
  })

  /* EL PULSO DE LA PASARELA. Sin sesión a propósito: cuenta el tramo de ANTES de tener
     cuenta — la landing, y con qué botón se llegó al formulario. El cuerpo es texto plano
     y no JSON para que el POST sea un pedido simple: sin OPTIONS previo, que es el mismo
     viaje de más que este archivo ya pagó una vez con el maxAge.

     Contesta 204 SIEMPRE, valga o no la clave: un contador no es un oráculo, y la lista
     blanca de `pulse.js` ya decide qué se anota. Sin await, como `recordUserVisit`: nadie
     espera por una estadística. El `bodyLimit` chico es porque la clave más larga mide
     18 letras y el límite global son 2 MB. */
  app.addContentTypeParser(/^text\/plain/, { parseAs: 'string' }, (request, body, done) =>
    done(null, body)
  )
  app.post('/api/pulse', { bodyLimit: 512 }, async (request, reply) => {
    const body = typeof request.body === 'string' ? request.body.trim() : ''
    /* `v1|…` es la visita a la landing con su visitante único; lo demás, los contadores
       de siempre. El User-Agent se clasifica en el servidor y no se guarda crudo. */
    if (body.startsWith('v1|')) recordVisit(pool, body, todayInArgentina(), request.headers['user-agent'], request.log)
    else recordPulse(pool, body, todayInArgentina())
    return reply.code(204).send()
  })

  return app
}

/* Sólo arranca si lo corrés directo, no si lo importa un test. */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pool = createDbPool()
  const healthPool = createHealthPool()

  /* Reintentar con espera creciente en vez de morir.

     Antes esto era un `await prepareSchema(pool)` pelado: si el MySQL no estaba —se
     reinició el contenedor, se quedó sin disco, tardó en levantar— el proceso salía, el
     `restart_policy: on-failure` del stack lo volvía a levantar a los 5 segundos, y otra
     vez. Un bucle de reinicio cada 5 segundos contra una base caída no ayuda a que la
     base vuelva: la castiga, llena el log y no deja ninguna pista de qué pasó.

     Ahora espera. Y si después de todos los intentos sigue sin base, ARRANCA IGUAL: con
     `/api/salud` devolviendo 503, que es la verdad, y cada pedido fallando rápido en vez
     de un proceso que nace y muere. El swarm decide con el healthcheck, que para eso
     está, y nosotros dejamos el motivo escrito en el log una sola vez. */
  const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000]
  let schemaReady = false
  for (let i = 0; i <= RETRY_DELAYS_MS.length; i++) {
    try { await prepareSchema(pool); schemaReady = true; break } catch (e) {
      const isLastAttempt = i === RETRY_DELAYS_MS.length
      console.error(`[arranque] no pude preparar el esquema (intento ${i + 1}): ${e.message}`)
      if (isLastAttempt) break
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[i]))
    }
  }
  if (!schemaReady)
    console.error('[arranque] arranco igual, sin base: /api/salud va a contestar 503 hasta que vuelva')

  await deleteExpiredSessions(pool).catch(() => {})
  const cleanupTimer = setInterval(() => deleteExpiredSessions(pool).catch(() => {}), 24 * 60 * 60 * 1000)
  cleanupTimer.unref()

  const app = createApp(pool, healthPool)
  app.listen({ port: PORT, host: HOST })
    .then(() => app.log.info(`origenes permitidos: ${ALLOWED_ORIGINS.join(', ')}`))
    .catch((e) => { app.log.error(e); process.exit(1) })

  /* Docker manda SIGTERM al reemplazar el contenedor, y CERRAR AL INSTANTE ERA EL BUG:
     el Traefik del edge está en modo swarm, que descubre los cambios POR SONDEO (sin
     swarmModeRefreshSeconds configurado son 15 segundos), así que después de que la tarea
     vieja muere le sigue mandando tráfico hasta 15 segundos — y la IP del contenedor
     muerto no rechaza: desaparece del overlay y el pedido CUELGA 30 segundos hasta el 504,
     que Cloudflare envuelve en su página HTML. Medido en producción el 09-10: un
     /api/salud que entró en el mismo segundo del apagado (19:43:28,8) colgó 30,005 s y
     salió 504, una vez por deploy desde que hay deploys.

     Así que al SIGTERM el viejo SIGUE SIRVIENDO 18 segundos —más que el sondeo de 15—
     y recién ahí cierra: para cuando deja de escuchar, Traefik ya no lo tiene en la
     rotación. Los números tienen que cerrar con la gracia del swarm: 18 de drenaje
     + hasta 8 de cierre < 30 s de stop_grace_period (subido de los 10 por defecto con
     `docker service update --stop-grace-period=30s dbz-api_api`; el stack lo documenta,
     pero el stack no se re-aplica solo). Nació cuando el Traefik era de los clientes y no
     se podía tocar; en el server propio el Traefik es nuestro, pero sondea igual cada 15 s
     y el arreglo sigue haciendo falta (medido el 2026-12-02: 506 pedidos, ningún fallo).

     SIGINT queda inmediato: es el Ctrl+C de npm run dev, y ahí no hay ningún Traefik
     esperando. Ojo si algún día el dev corre en Linux o Mac: node --watch reinicia al
     hijo con SIGTERM, o sea que cada guardado de archivo esperaría los 18 segundos.
     Acá no pasa porque el dev es Windows, donde Node no entrega SIGTERM (el Ctrl+C es
     SIGINT), y en producción no hay --watch. */
  const DRAIN_MS = 18_000
  let shuttingDown = false
  const shutDown = async (drainMs) => {
    if (shuttingDown) return
    shuttingDown = true
    if (drainMs > 0) {
      app.log.info(`apagando: sigo sirviendo ${drainMs / 1000}s mientras el proxy me saca de la rotación`)
      await new Promise((done) => setTimeout(done, drainMs))
    }
    app.log.info('apagando: cierro el servidor')
    // El techo cubre el cierre ENTERO, pools incluidos: una conexión que no termina
    // nunca no puede dejarnos vivos hasta el KILL de los 30 s.
    const closeEverything = async () => {
      await app.close()
      await Promise.all([pool.end(), healthPool.end()].map((p) => p.catch(() => {})))
    }
    await Promise.race([closeEverything(), new Promise((done) => setTimeout(done, 8_000))])
    process.exit(0)
  }
  process.on('SIGTERM', () => shutDown(DRAIN_MS))
  process.on('SIGINT', () => shutDown(0))
}
