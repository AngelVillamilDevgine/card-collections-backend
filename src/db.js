// La base: el MySQL que ya corre en el servidor, el mismo que usan los otros back.
//
// Una sola tabla de cartas para todos: lo que separa una colección de otra es la
// columna usuario_id, que está en la clave primaria.
import fs from 'node:fs'
import mysql from 'mysql2/promise'
import { normalizeWhatsapp } from './profile.js'

// utf8mb4_unicode_ci no distingue mayúsculas, así que "Angel" y "angel" son el mismo
// usuario y el UNIQUE de abajo lo impide sin tener que normalizar nada a mano.
const TABLE_OPTIONS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'

const TABLE_DEFINITIONS = [
  `CREATE TABLE IF NOT EXISTS usuario (
     id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
     usuario     VARCHAR(64)  NOT NULL,
     hash        VARCHAR(255) NOT NULL,
     creado      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     -- 1 = entró con una clave provisoria y tiene que elegir la suya. Ver addMustChange().
     must_change TINYINT UNSIGNED NOT NULL DEFAULT 0,
     -- «Mi perfil», todo opcional. Ver addProfileColumns() y profile.js.
     first_name  VARCHAR(60)  NULL,
     middle_name VARCHAR(60)  NULL,
     last_name   VARCHAR(60)  NULL,
     -- E.164 sin el «+», sólo dígitos. Ver normalizeWhatsapp() en profile.js y, por el
     -- comentario, normalizeWhatsappColumn().
     whatsapp    VARCHAR(30)  NULL COMMENT 'e164',
     -- Una de las 24 de PROVINCES (profile.js). Hasta el 2026-09-30 fue city, texto libre:
     -- esa columna sigue existiendo en las bases viejas, vacía y sin uso. Ver addProfileColumns().
     province    VARCHAR(40)  NULL,
     -- HMAC de la conexión desde la que se creó (nunca la IP). Ver signup.js y addSignupNet().
     signup_net  CHAR(64)     NULL,
     -- Por qué camino llegó al formulario la carga de página que creó la cuenta: uno de
     -- SIGNUP_PATHS (signup.js). NULL en las de antes y en las de un front viejo. Ver addSignupFrom().
     signup_from VARCHAR(16)  NULL,
     -- El id del último aviso que esta cuenta cerró. Ver notices.js y addNoticeSeen().
     notice_seen INT UNSIGNED NOT NULL DEFAULT 0,
     -- Hasta cuándo ya se le avisó de cartas en venta que le faltan: el instante (en segundos)
     -- de la publicación más nueva que vio en ese cartel. Ver market.js y addMarketSeen().
     market_seen INT UNSIGNED NOT NULL DEFAULT 0,
     -- El grupo de WhatsApp: cuándo se le mandó la invitación (NULL = nunca) y si ya está
     -- adentro. Los anota el admin desde el panel. Ver group.js y addGroupColumns().
     group_invited DATETIME   NULL,
     group_member TINYINT UNSIGNED NOT NULL DEFAULT 0,
     UNIQUE KEY usuario_unico (usuario),
     KEY alta_por_conexion (signup_net, creado)
   ) ${TABLE_OPTIONS}`,

  /* Los avisos que Angel le manda a todos (notices.js). Uno activo a la vez: publicar uno
     nuevo apaga el anterior. Quién lo vio no vive acá sino en `usuario.notice_seen`. */
  `CREATE TABLE IF NOT EXISTS notice (
     id      INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
     title   VARCHAR(80)  NOT NULL,
     body    VARCHAR(600) NOT NULL,
     active  TINYINT UNSIGNED NOT NULL DEFAULT 1,
     created DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
   ) ${TABLE_OPTIONS}`,

  // Se guarda el sha256 del token, no el token: si alguien se lleva la base, no se
  // lleva sesiones vivas.
  `CREATE TABLE IF NOT EXISTS sesion (
     hash       CHAR(64)     NOT NULL PRIMARY KEY,
     usuario_id INT UNSIGNED NOT NULL,
     creado     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     vence      DATETIME     NOT NULL,
     KEY sesion_por_usuario (usuario_id),
     KEY sesion_por_vencimiento (vence),
     CONSTRAINT sesion_de_usuario FOREIGN KEY (usuario_id)
       REFERENCES usuario(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,

  // Un día en que el usuario usó la app. Sirve para lo único que importa saber:
  // cuántos vuelven. Antes se miraba `sesion`, pero una sesión dura 30 días, así que
  // el que entra una vez y la usa todos los días figuraba como que no volvió nunca.
  /* Cómo le fue a lo que corre FUERA de la app: el respaldo diario y el despliegue.
     Esos dos viven en el servidor, no acá, y cuando fallan no se entera nadie — el
     correo del servidor no llega a Gmail (probado en el VPS de antes: rebota), así que no hay a dónde avisar.
     La base sí la ven los dos lados, así que se usa de canal: ellos escriben acá y el
     panel de números lo muestra. Si algo deja de correr, la fecha se pone vieja sola y
     eso mismo es el aviso. */
  `CREATE TABLE IF NOT EXISTS salud (
     clave       VARCHAR(40) NOT NULL PRIMARY KEY,
     valor       TEXT        NOT NULL,
     actualizado TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
   ) ${TABLE_OPTIONS}`,

  `CREATE TABLE IF NOT EXISTS visita (
     usuario_id INT UNSIGNED NOT NULL,
     dia        DATE         NOT NULL,
     app        TINYINT UNSIGNED NOT NULL DEFAULT 0,
     PRIMARY KEY (usuario_id, dia),
     KEY visita_por_dia (dia),
     CONSTRAINT visita_de_usuario FOREIGN KEY (usuario_id)
       REFERENCES usuario(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,

  /* LA PASARELA: contadores anónimos por día, para el escalón que `visita` no puede ver
     — el de ANTES de tener cuenta. Lo pidió Angel el 2026-09-29 («faltan gráficos de
     visitantes, registros, clicks») y hasta ese día de ese tramo no existía un solo dato.

     Es la alternativa first-party al beacon de Cloudflare que estaba pendiente: los datos
     quedan en NUESTRO panel, no hay que abrirle la CSP a un CDN ajeno, y el riesgo
     documentado del token desaparece de raíz. Una fila por (día, clave) y un número que
     se incrementa: sin IPs, sin cookies, sin identificadores — no se puede filtrar lo que
     nunca se guardó. Las claves válidas viven en `pulse.js` (lista blanca): inundar el
     endpoint infla un contador informativo, no crea filas. */
  `CREATE TABLE IF NOT EXISTS pulse (
     day DATE         NOT NULL,
     k   VARCHAR(24)  NOT NULL,
     n   INT UNSIGNED NOT NULL DEFAULT 0,
     PRIMARY KEY (day, k)
   ) ${TABLE_OPTIONS}`,

  /* PERSONAS DISTINTAS, no cargas. Lo pidió Angel el 2026-09-29: «si es la misma persona
     10 veces cuenta 1, pero si son 10 personas cuentan 10, aunque tengan sesión». Eso no
     se puede sin identificar al navegador, así que el `vid` es un ID AL AZAR de 16 hex
     que la landing guarda en localStorage — anónimo, first-party, sin un solo dato de la
     persona: acá no hay IP, ni nombre, ni nada que cruce con `usuario`. «Misma persona»
     quiere decir «mismo navegador», que es el techo honesto de esta medición.

     `visitor` es el resumen por navegador (con qué aparato, si tenía sesión, cuántas
     veces vino); `visitor_day` es la presencia por día, para la tira de únicos diarios.
     El vid se valida con forma exacta antes de tocar la base: uno inventado que no sea
     16 hex no inserta nada. */
  `CREATE TABLE IF NOT EXISTS visitor (
     vid          CHAR(16)         NOT NULL PRIMARY KEY,
     first_day    DATE             NOT NULL,
     last_day     DATE             NOT NULL,
     visits       INT UNSIGNED     NOT NULL DEFAULT 1,
     with_session TINYINT UNSIGNED NOT NULL DEFAULT 0,
     standalone   TINYINT UNSIGNED NOT NULL DEFAULT 0,
     device       VARCHAR(12)      NOT NULL DEFAULT 'otro'
   ) ${TABLE_OPTIONS}`,

  `CREATE TABLE IF NOT EXISTS visitor_day (
     day DATE     NOT NULL,
     vid CHAR(16) NOT NULL,
     -- 1 = ese día vio la landing al menos una vez (pasó sin sesión y no como app instalada).
     -- NULL sólo en lo que escribe una versión de antes. Ver addVisitDetail() y pulse.js.
     saw_landing TINYINT UNSIGNED NULL,
     -- De dónde vino, uno de SOURCES (pulse.js). NULL = no se sabe (lo de antes).
     source      VARCHAR(12)      NULL,
     PRIMARY KEY (day, vid)
   ) ${TABLE_OPTIONS}`,

  /* Quién hizo click en un botón de la landing: UN renglón por día, botón y navegador, así
     que recargar la página de entrada no suma (lo pidió Angel: «si alguien recarga cuenta
     dos veces»). El contador `pulse` de siempre sigue sumando cargas. La clave primaria
     empieza por el día y el botón, que es como se la consulta: un rango de días de un botón. */
  `CREATE TABLE IF NOT EXISTS visitor_click (
     day DATE        NOT NULL,
     k   VARCHAR(32) NOT NULL,
     vid CHAR(16)    NOT NULL,
     PRIMARY KEY (day, k, vid)
   ) ${TABLE_OPTIONS}`,

  // No tener una carta no es una fila con un cero: es no tener fila.
  `CREATE TABLE IF NOT EXISTS carta (
     usuario_id INT UNSIGNED     NOT NULL,
     clave      VARCHAR(40)      NOT NULL,
     cantidad   SMALLINT UNSIGNED NOT NULL,
     estado     VARCHAR(12)      NULL,
     -- Cuándo se tocó por última vez. Ver addMarkedAt() para por qué existe y por qué
     -- las filas anteriores a la migración quedan en NULL.
     marked_at  TIMESTAMP        NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
     PRIMARY KEY (usuario_id, clave),
     CONSTRAINT carta_de_usuario FOREIGN KEY (usuario_id)
       REFERENCES usuario(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,

  /* EL MERCADO (market.js): las publicaciones y sus fotos. Van al final porque apuntan a
     `usuario`. Las fotos en sí viven en un bucket de R2; acá queda sólo cómo se llaman. */
  `CREATE TABLE IF NOT EXISTS listing (
     id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
     usuario_id     INT UNSIGNED NOT NULL,
     -- card | lot | sealed
     kind           VARCHAR(10)  NOT NULL,
     title          VARCHAR(80)  NOT NULL,
     description    VARCHAR(1000) NOT NULL DEFAULT '',
     -- En pesos, sin centavos.
     price          INT UNSIGNED NOT NULL,
     negotiable     TINYINT UNSIGNED NOT NULL DEFAULT 0,
     -- El id de la colección del front (cromeros, leyenda, serie-dorada) o NULL.
     collection     VARCHAR(24)  NULL,
     -- Sólo si es una carta: la misma clave que usa la tabla carta, y su estado.
     card_key       VARCHAR(40)  NULL,
     card_condition VARCHAR(12)  NULL,
     -- draft | pending | approved | rejected | paused | sold
     status         VARCHAR(10)  NOT NULL DEFAULT 'draft',
     created        DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     published      DATETIME     NULL,
     expires        DATETIME     NULL,
     KEY listing_feed (status, published),
     KEY listing_owner (usuario_id),
     CONSTRAINT listing_de_usuario FOREIGN KEY (usuario_id)
       REFERENCES usuario(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,

  `CREATE TABLE IF NOT EXISTS listing_photo (
     id         INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
     listing_id INT UNSIGNED NOT NULL,
     -- El nombre del objeto en el bucket, al azar: p/<publicación>/<16 hex>.<ext>
     object_key VARCHAR(80)  NOT NULL,
     bytes      INT UNSIGNED NOT NULL,
     created    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY photo_de_listing (listing_id),
     CONSTRAINT photo_de_listing FOREIGN KEY (listing_id)
       REFERENCES listing(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,

  /* CUÁNTAS FOTOS SUBIÓ CADA CUENTA CADA DÍA. Sólo suma: una foto borrada no deja fila en
     `listing_photo`, y lo que acá se cuida —las operaciones del bucket— ya se gastó igual.
     Es de donde salen los dos topes diarios de market.js. */
  `CREATE TABLE IF NOT EXISTS photo_upload (
     day        DATE         NOT NULL,
     usuario_id INT UNSIGNED NOT NULL,
     n          INT UNSIGNED NOT NULL DEFAULT 0,
     PRIMARY KEY (day, usuario_id),
     CONSTRAINT upload_de_usuario FOREIGN KEY (usuario_id)
       REFERENCES usuario(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,

  /* CUÁNTO SE USA CADA BOTÓN (uses.js): las veces que cada cuenta tocó cada botón, por día.
     Por cuenta y no un contador suelto, para poder decir cuántas PERSONAS lo usan y dejar
     afuera los toques del admin. La primaria empieza por el día y el botón, que es como se la
     resume; el índice por cuenta es el de la clave foránea y el del tope diario de cada cuenta.
     Lo más viejo que lo que el panel muestra se poda solo (`USE_KEEP_DAYS`). */
  `CREATE TABLE IF NOT EXISTS button_use (
     day        DATE         NOT NULL,
     k          VARCHAR(40)  NOT NULL,
     usuario_id INT UNSIGNED NOT NULL,
     n          INT UNSIGNED NOT NULL DEFAULT 0,
     PRIMARY KEY (day, k, usuario_id),
     KEY use_de_cuenta (usuario_id, day),
     CONSTRAINT use_de_usuario FOREIGN KEY (usuario_id)
       REFERENCES usuario(id) ON DELETE CASCADE
   ) ${TABLE_OPTIONS}`,
]

/* La URL lleva la contraseña del MySQL, así que en producción no viaja como variable
   de entorno sino como secret del swarm, que Docker deja en un archivo. */
export function readConnectionUrl() {
  const secretFile = process.env.DBZ_MYSQL_URL_FILE
  if (secretFile) return fs.readFileSync(secretFile, 'utf8').trim()
  return process.env.DBZ_MYSQL_URL
}

export function createDbPool(url = readConnectionUrl()) {
  if (!url) throw new Error('Falta DBZ_MYSQL_URL (o DBZ_MYSQL_URL_FILE)')
  const pool = mysql.createPool({
    uri: url,
    waitForConnections: true,
    connectionLimit: 10,
    // El servidor tiene 2 CPUs y varios back compartiendo el mismo MySQL: mejor
    // esperar que abrir conexiones sin límite.
    //
    // Pero esperar CON TECHO. `queueLimit: 0` es cola infinita: diez reemplazos de
    // colección tomaban las diez conexiones y todo lo que llegaba después se apilaba
    // para siempre, sin fallar nunca. Con techo, el pedido 71 se entera en el acto en
    // vez de quedar colgado, y eso es lo que el front necesita para reintentar.
    queueLimit: 60,
    // Un TCP que no completa no puede quedarse tomando un lugar de la cola.
    connectTimeout: 10000,
    // El MySQL corta las conexiones ociosas por su cuenta (wait_timeout). Sin esto, la
    // primera consulta después de un rato quieto sale por una conexión ya muerta.
    enableKeepAlive: true,
    keepAliveInitialDelay: 30000,
    timezone: 'Z',
    charset: 'utf8mb4_unicode_ci',
  })

  /* Cada conexión dice en qué huso está, y no se da por sentado.

     El SQL de las estadísticas convierte de UTC a -03:00 (`toLocalTime()` en stats.js) y
     la opción `timezone: 'Z'` de arriba NO alcanza: ésa sólo le dice a mysql2 cómo pasar
     un DATETIME a Date de JavaScript, no ejecuta ningún `SET time_zone`. O sea que todo
     dependía de con qué huso levantara el contenedor de MySQL.

     Si alguna vez se recreara con otro, las cuentas se correrían tres horas sin que nadie
     se entere, y las filas de `visita` —que las escribe el JS con todayInArgentina()— dejarían de
     alinearse con las que compara el SQL. El número de "cuántos vuelven", que es el que
     decide sobre la app, se habría inflado solo. */
  pool.on('connection', (connection) => connection.query("SET time_zone = '+00:00'"))

  return pool
}

/* Un pool aparte, de UNA conexión, sólo para el healthcheck.

   El healthcheck decide si el swarm mata la tarea, y no puede decidirlo con la cola que
   llenó el propio tráfico: diez reemplazos simultáneos dejaban a `/api/salud` esperando
   turno, el swarm daba la tarea por muerta y la reiniciaba — justo cuando más carga
   había, y dejando la app sin API en el peor momento. Con su conexión propia, la salud
   contesta lo que de verdad importa para esa decisión: si el proceso llega al MySQL.

   Una conexión de más sobre un pool de diez es barato al lado de un reinicio en falso. */
export function createHealthPool(url = readConnectionUrl()) {
  return mysql.createPool({
    uri: url,
    waitForConnections: true,
    connectionLimit: 1,
    queueLimit: 4,
    connectTimeout: 5000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 30000,
    timezone: 'Z',
    charset: 'utf8mb4_unicode_ci',
  })
}

export async function prepareSchema(pool) {
  for (const sql of TABLE_DEFINITIONS) await pool.query(sql)
  await widenUsernameColumn(pool)
  await addVisitAppColumn(pool)
  await addMarkedAt(pool)
  await addMustChange(pool)
  await addProfileColumns(pool)
  await normalizeWhatsappColumn(pool)
  await addSignupNet(pool)
  await addNoticeSeen(pool)
  await addSignupFrom(pool)
  await addVisitDetail(pool)
  await addMarketSeen(pool)
  await addGroupColumns(pool)
  await seedVisits(pool)
}

/* El seguimiento del grupo de WhatsApp (2026-12-15, group.js): a quién se invitó y quién ya
   está. Migración aparte y no sólo en el CREATE, por lo de siempre. Una nullable y la otra con
   DEFAULT 0, para que la versión vieja —que convive con la nueva en el deploy— siga insertando
   cuentas sin nombrarlas. Cada columna se mira por separado: si un arranque se cortara entre
   las dos, el siguiente completa la que falta. */
async function addGroupColumns(pool) {
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME IN ('group_invited', 'group_member')`
  )
  const present = new Set(rows.map((r) => r.name))
  if (!present.has('group_invited'))
    await pool.query('ALTER TABLE usuario ADD COLUMN group_invited DATETIME NULL')
  if (!present.has('group_member'))
    await pool.query('ALTER TABLE usuario ADD COLUMN group_member TINYINT UNSIGNED NOT NULL DEFAULT 0')
}

/* Hasta cuándo se le avisó a cada cuenta de las cartas en venta que le faltan (2026-12-14).
   Migración aparte y no sólo en el CREATE, por lo de siempre: CREATE TABLE IF NOT EXISTS no
   toca una tabla que ya existe. Con DEFAULT 0 —«nunca se le avisó»—, para que la versión
   vieja, que convive con la nueva en el deploy, siga insertando sin nombrarla. */
async function addMarketSeen(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'market_seen'`
  )
  if (!rows.length)
    await pool.query('ALTER TABLE usuario ADD COLUMN market_seen INT UNSIGNED NOT NULL DEFAULT 0')
}

/* Por qué camino llegó cada alta (2026-12-14): el panel dividía «Registros» por los clicks a
   anotarse, y desde que el Mercado se ve sin cuenta hay altas que no pasan por ese botón.
   Nullable, para que la versión vieja —que convive con la nueva en el deploy— siga insertando
   sin nombrarla; las cuentas de antes quedan en NULL, y de ésas no se puede saber. */
async function addSignupFrom(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'signup_from'`
  )
  if (!rows.length) await pool.query('ALTER TABLE usuario ADD COLUMN signup_from VARCHAR(16) NULL')
}

/* La presencia del día gana dos datos: si vio la landing y de dónde vino (pulse.js). Las dos
   columnas van nullable por lo de siempre: la versión vieja sigue insertando (día, vid) a secas.

   LO DE ANTES SE ESTIMA, y conviene saber con qué. El origen no se puede reconstruir: queda en
   NULL. «Vio la landing» sí, casi siempre: quien NUNCA pasó con sesión ni como app la vio todos
   sus días (`visitor` guarda esas dos banderas, que suben y no bajan), y quien ese día tocó un
   botón de la landing también. Lo único que se supone es el resto —un navegador que alguna vez
   pasó con sesión, en un día sin ningún click—: se lo da por redirigido, que es lo normal en
   quien ya tiene cuenta. Medido sobre diciembre de 2026 antes de aplicarlo: 15 de 89 visitantes.

   Corre en CADA arranque y sólo toca lo que está en NULL: lo que haya escrito la versión vieja
   durante un deploy, o después de un rollback, se completa solo en el arranque siguiente. */
async function addVisitDetail(pool) {
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'visitor_day' AND COLUMN_NAME IN ('saw_landing', 'source')`
  )
  const present = new Set(rows.map((r) => r.COLUMN_NAME))
  if (!present.has('saw_landing')) await pool.query('ALTER TABLE visitor_day ADD COLUMN saw_landing TINYINT UNSIGNED NULL')
  if (!present.has('source')) await pool.query('ALTER TABLE visitor_day ADD COLUMN source VARCHAR(12) NULL')
  await pool.query(
    `UPDATE visitor_day d JOIN visitor v ON v.vid = d.vid
        SET d.saw_landing = IF(
              (v.with_session = 0 AND v.standalone = 0)
              OR EXISTS (SELECT 1 FROM visitor_click c
                          WHERE c.vid = d.vid AND c.day = d.day
                            AND c.k IN ('login:hero', 'login:closing', 'login:hero-acct', 'login:closing-acct')),
              1, 0)
      WHERE d.saw_landing IS NULL`
  )
}

/* Qué aviso cerró cada cuenta. Migración aparte y no sólo en el CREATE, por lo de siempre:
   CREATE TABLE IF NOT EXISTS no toca una tabla que ya existe. Con DEFAULT 0, para que la
   versión vieja —que convive con la nueva en el deploy— siga insertando sin nombrarla. */
async function addNoticeSeen(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'notice_seen'`
  )
  if (!rows.length)
    await pool.query('ALTER TABLE usuario ADD COLUMN notice_seen INT UNSIGNED NOT NULL DEFAULT 0')
}

/* De qué conexión salió cada alta, como HMAC (signup.js), para el tope de tres por día.
   Columna e índice juntos y sólo si faltan: las cuentas de antes quedan en NULL, que no
   cuenta para nadie. Nullable, para que la versión vieja —que convive con la nueva en el
   deploy— siga insertando sin nombrarla. */
async function addSignupNet(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'signup_net'`
  )
  if (!rows.length)
    await pool.query('ALTER TABLE usuario ADD COLUMN signup_net CHAR(64) NULL, ADD KEY alta_por_conexion (signup_net, creado)')
}

/* EL WHATSAPP PASÓ A SÓLO DÍGITOS el 2026-09-30, a horas de haber salido «Mi perfil», y lo
   que se guardó en esas horas quedó como lo tipeó cada uno. Esto lo lleva a la forma nueva.

   Hay que convertir TODOS los valores una vez, no sólo los que tienen algo que no es un
   dígito: un «3516710050» tipeado a secas, leído como E.164, es Portugal (+351). La marca
   de «ya se hizo» es el COMENTARIO de la columna (`e164`), que cambia sin tocar el ancho:
   achicarla a 15 —lo primero que se probó— rompía a la versión vieja, que durante el deploy
   convive con la nueva (start-first) y vuelve si el swarm hace rollback, y que guarda con
   formato hasta 30 caracteres. Con 30 la vieja sigue andando, y lo que escriba con formato
   lo convierte el próximo arranque: ésos se reconocen solos, porque la forma nueva es sólo
   dígitos. Lo único que se escapa es un número a secas guardado por la vieja en esos
   minutos, y se acepta.

   Tres cuidados, los tres de una revisión del mismo día:
   - Lo que no se puede leer como teléfono queda vacío y se avisa con el valor en el log (y
     el respaldo de la madrugada lo tiene): recortado a dígitos pasaría por otro país.
   - Un valor que YA es la forma nueva no se vuelve a leer como si alguien lo hubiera
     tipeado acá: un 6581234567 de Singapur leído «a la argentina» se perdía. Pasa si un
     arranque se corta a la mitad y el siguiente repite la vuelta entera.
   - Se escribe sólo si el valor sigue siendo el que se leyó: si en el medio la versión
     vieja guardó otro, gana el de la persona y lo convierte el próximo arranque. */
const WHATSAPP_MARK = 'e164'
async function normalizeWhatsappColumn(pool) {
  const [cols] = await pool.query(
    `SELECT COLUMN_COMMENT note FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'whatsapp'`
  )
  if (!cols.length) return
  const everything = cols[0].note !== WHATSAPP_MARK
  const [rows] = await pool.query(everything
    ? 'SELECT id, whatsapp FROM usuario WHERE whatsapp IS NOT NULL'
    : "SELECT id, whatsapp FROM usuario WHERE whatsapp REGEXP '[^0-9]'")
  for (const { id, whatsapp } of rows) {
    let { digits } = normalizeWhatsapp(whatsapp)
    if (!digits && /^\d+$/.test(whatsapp) && normalizeWhatsapp('+' + whatsapp).digits === whatsapp) digits = whatsapp
    if (digits === whatsapp) continue
    if (!digits) console.warn(`whatsapp sin forma de teléfono, se vació: usuario ${id}, valor ${JSON.stringify(whatsapp)}`)
    await pool.query('UPDATE usuario SET whatsapp = ? WHERE id = ? AND whatsapp = ?', [digits ?? null, id, whatsapp])
  }
  if (everything)
    await pool.query(`ALTER TABLE usuario MODIFY COLUMN whatsapp VARCHAR(30) NULL COMMENT '${WHATSAPP_MARK}'`)
}

/* `visita` nació sin la columna `app`, y CREATE TABLE IF NOT EXISTS no toca una tabla
   que ya existe. Igual que con el ancho de `usuario`: se agrega a mano, y sólo si
   falta. Cuenta si ese día entró desde la app instalada en el teléfono. */
/* LA CLAVE PROVISORIA. Quien se olvida la clave le escribe a Angel por WhatsApp (el
   servidor no puede mandar mail), y hasta el 2026-09-30 no había cómo resetearla: el
   primer caso fue Gabriel Rivarola, con 2845 cartas cargadas. `bin/reset-password.js`
   le pone una clave provisoria y prende esta marca; la app, al verla, no deja hacer nada
   hasta elegir una clave propia, y `changePassword` la apaga. Así la provisoria —que viajó
   por WhatsApp y la conocen dos personas— dura lo que tarda en entrar.

   Migración aparte y no sólo en el CREATE, por lo de siempre: CREATE TABLE IF NOT EXISTS
   no toca una tabla que ya está. */
async function addMustChange(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'must_change'`
  )
  if (!rows.length)
    await pool.query('ALTER TABLE usuario ADD COLUMN must_change TINYINT UNSIGNED NOT NULL DEFAULT 0')
}

/* «MI PERFIL»: nombre, segundo nombre, apellido, WhatsApp y provincia, todos opcionales.
   Lo pidió Angel el 2026-09-30: con sólo un mail no hay forma de saber quién es quién ni
   de contactar a nadie. Columnas de `usuario` y no una tabla aparte: son cinco datos de
   uno a uno con la cuenta, y así se borran solos con ella. NULL es «no lo cargó». Una
   por una y preguntando, para que correr esto dos veces —o en una base que ya tiene
   algunas— no rompa.

   LA PROVINCIA ES COLUMNA NUEVA Y NO UN RENOMBRE DE `city`, que es lo que fue ese mismo
   día. Renombrarla rompía a la versión vieja, que convive con la nueva durante el deploy
   (start-first) y vuelve si el swarm hace rollback: sus SELECT y UPDATE nombran `city`.
   `city` queda en las bases viejas, vacía —en producción no tenía ni un valor— y sin uso;
   borrarla es un paso aparte, cuando la imagen vieja ya no pueda volver. */
const PROFILE_COLUMNS = [
  ['first_name', 'VARCHAR(60) NULL'], ['middle_name', 'VARCHAR(60) NULL'],
  ['last_name', 'VARCHAR(60) NULL'], ['whatsapp', "VARCHAR(30) NULL COMMENT 'e164'"], ['province', 'VARCHAR(40) NULL'],
]
async function addProfileColumns(pool) {
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario'`
  )
  const existing = new Set(rows.map((r) => r.name))
  for (const [name, type] of PROFILE_COLUMNS) {
    if (!existing.has(name)) await pool.query(`ALTER TABLE usuario ADD COLUMN ${name} ${type}`)
  }
}

async function addVisitAppColumn(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'visita' AND COLUMN_NAME = 'app'`
  )
  if (!rows.length)
    await pool.query('ALTER TABLE visita ADD COLUMN app TINYINT UNSIGNED NOT NULL DEFAULT 0')
}

/* Cuándo se tocó cada carta por última vez.

   Hasta ahora `carta` no tenía ninguna fecha, así que **era imposible saber cuántas cartas
   se marcaron un día**. Lo único que había era `visita`, que dice «entró» pero no cuánto
   hizo: alguien que abre la app y no toca nada y alguien que carga doscientas cartas
   contaban exactamente igual. Es la métrica de actividad que más dice sobre si la app
   sirve, y no existía.

   Se agrega ahora aunque el panel todavía no la muestre, porque esto **sólo se llena
   hacia adelante**: cada día que pasa sin la columna es un día que no se recupera nunca.

   Dos decisiones del cómo:

   - `DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP` y no un valor que mande el
     código: el upsert de cada toque ya existe y no hay que tocarlo, así que esto no
     agrega ni una escritura al camino caliente. Una carta que se vuelve a guardar con el
     mismo número no cuenta como cambio y no mueve la fecha, que es lo correcto.
   - Las filas que YA existían quedan en `NULL`, no en la fecha de hoy. El `ALTER` las
     pondría a todas en este instante y el panel diría que las 7885 cartas se marcaron el
     día que se corrió la migración, que es mentira. `NULL` quiere decir «no sabemos», que
     es la verdad. Por eso el UPDATE de abajo, que corre UNA sola vez: una asignación
     explícita le gana al `ON UPDATE`, así que no se pisa sola. */
async function addMarkedAt(pool) {
  const [rows] = await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'carta' AND COLUMN_NAME = 'marked_at'`
  )
  if (rows.length) return
  await pool.query(
    `ALTER TABLE carta ADD COLUMN marked_at TIMESTAMP NULL
       DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`
  )
  await pool.query('UPDATE carta SET marked_at = NULL')
}

/* `visita` nació vacía, con la app andando hace una semana. Lo que ya se sabía de
   antes son dos cosas: el día que cada uno se anotó, y los días en que escribió la
   clave. No es todo lo que hizo, pero es mejor que empezar de cero.

   Sólo la primera vez: si la tabla tiene algo, esto no corre. */
async function seedVisits(pool) {
  const [[{ visitCount }]] = await pool.query('SELECT COUNT(*) visitCount FROM visita')
  if (visitCount) return
  const toLocalDate = (col) => `DATE(CONVERT_TZ(${col}, '+00:00', '-03:00'))`
  await pool.query(`INSERT IGNORE INTO visita (usuario_id, dia)
                    SELECT id, ${toLocalDate('creado')} FROM usuario`)
  await pool.query(`INSERT IGNORE INTO visita (usuario_id, dia)
                    SELECT usuario_id, ${toLocalDate('creado')} FROM sesion`)
}

/* La columna nació de 32 y un mail entra justo o no entra. CREATE TABLE IF NOT EXISTS
   no toca una tabla que ya existe, así que hay que ensancharla a mano — sólo si hace
   falta, para no reconstruir la tabla en cada arranque. */
async function widenUsernameColumn(pool) {
  const [rows] = await pool.query(
    `SELECT CHARACTER_MAXIMUM_LENGTH maxLength FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME = 'usuario'`
  )
  if (rows[0] && rows[0].maxLength < 64) {
    await pool.query('ALTER TABLE usuario MODIFY COLUMN usuario VARCHAR(64) NOT NULL')
  }
}

/* Las sesiones vencidas no se borran solas. Se limpia al arrancar y una vez por día. */
export async function deleteExpiredSessions(pool) {
  const [r] = await pool.query('DELETE FROM sesion WHERE vence < NOW()')
  return r.affectedRows
}
