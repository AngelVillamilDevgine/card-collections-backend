/* EL MERCADO: publicaciones de cartas, lotes y sobres. Lo pidió Angel el 2026-12-02.
 *
 * LO QUE ÉL DECIDIÓ, y que este archivo implementa:
 *   · tres tipos: carta, lote y sellado;
 *   · si es una carta, se elige del catálogo (viaja su `card_key`) y el título lo arma el front;
 *   · hasta 4 fotos, y al menos 1 para poder publicar;
 *   · las publicaciones las aprueba él a mano (la de un admin sale aprobada).
 *
 * CÓMO VIVE UNA PUBLICACIÓN. Nace como BORRADOR, ahí se le suben las fotos, y recién al
 * publicarla sale a revisión o al feed. En dos pasos y no en uno porque las fotos van una
 * por pedido: si la tercera falla con datos móviles, lo que queda es un borrador al que le
 * falta una foto, no una publicación a medias a la vista de todos.
 *
 *   draft ──publicar──> pending ──aprobar──> approved <──> paused
 *                          └────rechazar──> rejected        └──> sold
 *
 * UNA VENDIDA SIGUE A LA VISTA (2026-12-10): no sale del feed ni deja de abrirse su enlace; lo
 * que cambia es que viaja con `status: 'sold'`, y el front le pone el cartel. Ver `ON_VIEW`.
 *
 * EL CONTACTO ES EL WHATSAPP DEL PERFIL, y por eso publicar exige tenerlo cargado junto con
 * la provincia. El perfil promete que esos datos «los ve sólo el administrador»: el front
 * tiene que avisar, al publicar, que en una publicación se van a ver.
 *
 * El `usuario_id` sale siempre del token, como en todo: nadie toca la publicación de otro.
 * La validación vive acá y no en la ruta, igual que `validateReplacement` y `validateProfile`. */
import crypto from 'node:crypto'
import { isValidCardKey } from './collection.js'
import { sniffImage } from './photos.js'

export const KINDS = ['card', 'lot', 'sealed']
export const MAX_PHOTOS = 4
/* El front achica cada foto antes de subirla (queda en unos 200 KB); esto es el techo para
   una que llegue sin achicar, no el tamaño esperado. */
export const PHOTO_MAX_BYTES = 800 * 1024
export const TITLE_MAX = 80
export const DESCRIPTION_MAX = 1000
export const PRICE_MAX = 99_999_999
/* CUÁNTAS PUBLICACIONES NUEVAS POR HORA puede crear una cuenta (2026-12-14). Angel, con veinte
   abiertas y sin poder publicar más: «¿y cómo hago si yo quiero subir más? (…) de última que no
   deje subir más de 30 pero por hora». Hasta ese día el techo era de CUÁNTAS SE TIENEN: 20
   abiertas a la vez (`MAX_OPEN_LISTINGS`), para que una sola cuenta no llenara el feed ni el
   bucket. Ya no hay un tope de cuántas se tienen.

   Lo que hoy cuida cada cosa:
     · el feed: ya no es una ventana de 60 que alguien pueda ocupar entera — se pagina;
     · el bucket y las operaciones que se pagan: los topes de fotos de más abajo (por cuenta y
       por día, entre todas, y el techo de espacio), que son los que tocan plata. Éste no.
   Por eso es un «cuento y después inserto» sin más: una ráfaga puede colar alguna de más, y no
   cuesta nada. Cuenta las FILAS de la última hora, así que una que se borró —un borrador
   descartado— devuelve su lugar. */
export const LISTINGS_PER_HOUR = 30
/* EL FEED VA DE A PÁGINAS (2026-12-14). Angel: «¿por qué no tiene un auto scroll el feed?». Traía
   las 60 más nuevas y nada más. Hoy el front pide una página (`limit` y `offset`) y va trayendo
   la siguiente al llegar abajo.
     · `FEED_LIMIT`: lo que se entrega SIN `limit`. Son las 60 de siempre, que es lo que pide
       una pestaña abierta de antes del cambio y la tarjeta del catálogo de un vendedor.
     · `PAGE_MAX`: el techo de un pedido. El front pide de a 24; el techo es más alto porque
       después de pausar o borrar relee de una vez todo lo que ya tenía en pantalla.
     · `IDS_MAX`: cuántas se pueden pedir por su número de una vez (ver `pageOfListings`).
     · `WANTED_LIMIT`: cuántas cartas en venta viajan en /api/yo (ver `cardsOnSaleFor`). */
const FEED_LIMIT = 60
export const PAGE_MAX = 300
export const IDS_MAX = 60
export const WANTED_LIMIT = 500

/* QUÉ ESTÁ «A LA VISTA» DE CUALQUIERA: lo aprobado y, desde el 2026-12-10, LO VENDIDO.
   Angel: «cuando marco algo como vendido no quiero que deje de mostrarse, sólo que se agregue
   un chip que diga vendido sobre la miniatura». Hasta ese día una vendida salía del feed como
   una pausada, y con pocas publicaciones cada venta dejaba el Mercado más vacío.

   NADA VENCE (2026-12-14). Angel: «¿por qué después de 30 días se borran? eso no está bien». No
   se borraban: a los 30 días dejaban de mostrarse hasta que su dueño las renovara, y para quien
   busca era lo mismo. Hoy una publicación en venta sigue a la vista hasta que su dueño la pausa,
   la da por vendida o la borra. La columna `expires` sigue en la tabla, con lo que tenga cada
   fila de antes, y NADIE LA LEE NI LA ESCRIBE: sacarla es un paso aparte, cuando la versión
   anterior ya no pueda volver. (Ese día no había vencido ninguna: el Mercado abrió el 2 de
   diciembre.) Lo que crece sin vencer —las que nadie cierra— queda abajo en el feed, que se
   ordena por fecha y se pagina.

   Una vendida sigue a la vista hasta que su dueño la borre, también una que estaba pausada
   cuando se la dio por vendida: vuelve a verse, con su cartel.

   Está UNA vez y la usan las tres lecturas —el feed (con y sin sesión, y el catálogo de un
   vendedor), una publicación por su número y la tarjeta de compartir—: con tres copias, una
   vendida podría estar en la lista y que su enlace conteste que no existe. Espera que la tabla
   se llame `l`. */
const ON_VIEW = `(l.status IN ('approved', 'sold'))`

/* EL TECHO DEL BUCKET (2026-12-02). Lo pidió Angel: «que cuando la capa gratuita del bucket se
   vaya a colmar vos cortes las subidas». La capa gratuita de R2 son 10 GB por mes; con esto
   las fotos no pasan de 8, y los 2 de margen son para el otro bucket (las copias de la base),
   para algún archivo suelto que un borrado fallido haya dejado sin contar, y porque Cloudflare
   redondea para arriba al gigabyte siguiente.

   NO SE LE PREGUNTA AL BUCKET, que era la idea original («preguntarle antes de cada carga
   cuánto tiene»): el protocolo de S3 no tiene «cuánto pesa este bucket», así que habría que
   LISTAR todos los objetos de a mil y sumarlos — lento, y cada página es una operación de las
   que también tienen cupo. La base ya lo sabe: cada foto se anotó con sus bytes al subirla, y
   la fila se borra con ella. Es una suma, sin salir del server.

   Si algún día se decide pagar, es cambiar este número (0,015 dólares por GB por mes). */
export const STORAGE_LIMIT_BYTES = 8 * 1024 ** 3

/* CUÁNTAS FOTOS SE PUEDEN SUBIR POR DÍA (2026-12-02, al abrir el Mercado a todos). Angel: «revisá
   los rate limits porque no quiero bots gastándome gigas y gigas».

   El techo de arriba cuida el ESPACIO, pero no el otro cupo de la capa gratuita: cada subida es
   una operación de clase A, y entran un millón por mes (después, 4,50 dólares el millón). Un bot
   que sube y borra en loop no llena nada —borrar devuelve el lugar— y gasta operaciones sin
   parar. Las fotos borradas no dejan fila, así que esto se cuenta APARTE, en `photo_upload`,
   una fila por cuenta y por día que sólo suma.

     · por cuenta, 300. Fueron 40 («diez publicaciones con sus cuatro fotos») hasta el
       2026-12-14, cuando el tope de publicaciones pasó a ser de 30 por hora: con 40 fotos por
       día, quien publica mucho se frenaba acá mucho antes que en el tope que pidió Angel. 300
       alcanza para más de dos horas enteras al tope con las cuatro fotos, o para 300 de una
       foto. Lo que este número cuida NO es la plata —eso es el de abajo— sino que una sola
       cuenta no se gaste el cupo del día de todos: hoy hacen falta diez.
     · entre todas, 3000: aunque el bot tenga mil cuentas, en un mes son 93.000 operaciones,
       menos de la décima parte de lo que entra gratis. Este es el que lo hace incondicional.

   El precio del segundo es que un ataque puede dejar a todos sin subir fotos por ese día. Es
   el lado que Angel eligió: que no se pueda subir, antes que pagar. Se cuenta el INTENTO, antes
   de mandarla al bucket: una subida que R2 rechaza gastó su operación igual. */
export const UPLOADS_PER_ACCOUNT_PER_DAY = 300
export const UPLOADS_PER_DAY = 3000

/* Cuántas subidas van hoy, entre todas las cuentas. */
export async function uploadsToday(pool) {
  const [[{ n }]] = await pool.query('SELECT COALESCE(SUM(n), 0) n FROM photo_upload WHERE day = CURRENT_DATE()')
  return Number(n)
}

/* Anota una subida más de esa cuenta, si todavía le queda cupo a ella y al día.

   PRIMERO SE ANOTA Y DESPUÉS SE MIRA, y no al revés (2026-12-02, de la revisión de costos). La
   primera versión leía cuánto iba y, si había lugar, sumaba una: treinta subidas mandadas A LA
   VEZ leían todas el mismo número y pasaban todas. Medido con un test: con el tope del día en 4,
   al bucket llegaban 18. O sea que los dos topes —lo único que cuida las operaciones que
   Cloudflare cobra— se salteaban con un script que no espera la respuesta.

     · POR CUENTA: el `UPDATE … AND n < tope` es UNA sentencia sobre UNA fila, así que la base
       las pone en fila sola: pasan exactamente las que entran. La que no entra no suma nada.
     · DEL DÍA: con la propia ya anotada se mira el total; si se pasó, se devuelve y se rechaza.
       Cada pedido ve por lo menos su propia subida, así que al bucket nunca llegan más que el
       tope. En una ráfaga justo en el borde pueden rechazarse algunas de más: es el lado
       inofensivo, y lo que quedó sin usar sigue disponible para el pedido siguiente.

   Las rechazadas NO quedan contadas. Si quedaran, un script podría gastarle el cupo del día a
   toda la app con pedidos que ni llegan al bucket. */
async function takeUploadTurn(pool, userId, { perAccount, perDay }) {
  await pool.query('INSERT IGNORE INTO photo_upload (day, usuario_id, n) VALUES (CURRENT_DATE(), ?, 0)', [userId])
  const [mine] = await pool.query(
    'UPDATE photo_upload SET n = n + 1 WHERE day = CURRENT_DATE() AND usuario_id = ? AND n < ?', [userId, perAccount]
  )
  if (mine.affectedRows !== 1)
    return { error: 'Hoy ya subiste muchas fotos. Mañana podés seguir.', status: 429, code: 'uploads' }
  if ((await uploadsToday(pool)) > perDay) {
    await pool.query('UPDATE photo_upload SET n = n - 1 WHERE day = CURRENT_DATE() AND usuario_id = ? AND n > 0', [userId])
    return { error: 'Hoy se subieron demasiadas fotos a la app. Probá de nuevo mañana.', status: 429, code: 'uploads-day' }
  }
  return {}
}

/* Cuánto pesan TODAS las fotos guardadas: las de cualquier cuenta y en cualquier estado,
   borradores incluidos, que es lo que ocupa lugar. */
export async function storageUsed(pool) {
  const [[{ used }]] = await pool.query('SELECT COALESCE(SUM(bytes), 0) used FROM listing_photo')
  return Number(used)
}
/* Los mismos tres estados de una carta en la colección (collection.js): son valores que ya
   existen en la base y en el catálogo, no un vocabulario nuevo. */
const CONDITIONS = new Set(['bien', 'perfecta', 'reemplazar'])
const COLLECTION_ID = /^[a-z0-9-]{1,24}$/

const text = (value) => (typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '')

export function validateListing(input) {
  const kind = input?.kind
  if (!KINDS.includes(kind)) return { error: 'Elegí qué estás publicando: una carta, un lote o algo sellado.' }

  const title = text(input.title).replace(/\s+/g, ' ')
  if (!title) return { error: 'A la publicación le falta el título.' }
  if (title.length > TITLE_MAX) return { error: `El título no puede pasar de ${TITLE_MAX} letras.` }

  const description = text(input.description)
  if (description.length > DESCRIPTION_MAX) return { error: `La descripción no puede pasar de ${DESCRIPTION_MAX} letras.` }

  const price = input.price
  if (!Number.isInteger(price) || price < 1 || price > PRICE_MAX)
    return { error: 'El precio tiene que ser un número entero, en pesos.' }

  const collection = input.collection ?? null
  if (collection !== null && (typeof collection !== 'string' || !COLLECTION_ID.test(collection)))
    return { error: 'Esa colección no existe.' }

  /* La carta del catálogo va sólo en las de tipo «carta», y ahí es obligatoria: es lo que
     permite cruzar una publicación con lo que le falta a cada uno. Se valida la FORMA de la
     clave y no que exista, igual que al guardar una carta: el catálogo vive en el front. */
  const cardKey = input.cardKey ?? null
  const condition = input.condition ?? null
  if (kind === 'card') {
    if (typeof cardKey !== 'string' || !isValidCardKey(cardKey)) return { error: 'Elegí qué carta es.' }
    if (condition !== null && !CONDITIONS.has(condition)) return { error: 'Ese estado no existe.' }
  } else if (cardKey !== null || condition !== null) {
    return { error: 'Sólo una publicación de una carta lleva carta y estado.' }
  }

  return {
    data: { kind, title, description, price, negotiable: input.negotiable === true, collection, card_key: cardKey, card_condition: condition },
  }
}

export async function createListing(pool, userId, data) {
  const [[{ recent }]] = await pool.query(
    'SELECT COUNT(*) recent FROM listing WHERE usuario_id = ? AND created > NOW() - INTERVAL 1 HOUR', [userId]
  )
  if (Number(recent) >= LISTINGS_PER_HOUR)
    return { error: `Se pueden crear hasta ${LISTINGS_PER_HOUR} publicaciones por hora. Probá de nuevo en un rato.`, status: 429, code: 'rate' }
  const [r] = await pool.query(
    `INSERT INTO listing (usuario_id, kind, title, description, price, negotiable, collection, card_key, card_condition)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, data.kind, data.title, data.description, data.price, data.negotiable ? 1 : 0, data.collection, data.card_key, data.card_condition]
  )
  return { id: r.insertId }
}

/* La publicación, sólo si es de esa cuenta. Es LA guarda de todo lo que escribe. */
async function ownListing(pool, userId, listingId) {
  const id = Number(listingId)
  if (!Number.isInteger(id) || id < 1) return null
  const [rows] = await pool.query('SELECT id, status FROM listing WHERE id = ? AND usuario_id = ?', [id, userId])
  return rows[0] ?? null
}

const NOT_FOUND = { error: 'Esa publicación no existe.', status: 404 }

/* EDITAR (2026-12-15). Angel: «poné que se pueda editar una publicación». Hasta ese día, para
   cambiar un precio había que borrarla y crearla de nuevo, con sus fotos.

   SE EDITA MIENTRAS ESTÁ VIVA: borrador, en revisión, publicada o pausada. Una vendida es un
   estado final, y una que no se aprobó se borra (como antes). Se cambia todo menos el TIPO:
   de carta a lote es otra publicación.

   EDITAR NO PUEDE SALTEAR LA REVISIÓN. Las publicaciones de una cuenta común las aprueba Angel
   a mano («yo tengo que aprobar a mano las publicaciones por ahora»); si después pudieran
   cambiar libremente, aprobar una no querría decir nada: alcanzaba con publicar algo inocente y
   editarlo. Así que lo que él miró no cambia sin que lo vuelva a mirar:
     · `REVIEWED_FIELDS`: el título, la descripción, la colección, la carta y su estado. Si
       alguno cambia en una publicada o en una pausada, queda EN REVISIÓN —fuera del feed—
       hasta que se apruebe. (La pausada también: si no, pausar, editar y retomar la saltearía.)
     · una FOTO NUEVA, lo mismo (`addPhoto`).
     · EL PRECIO y «negociable» NO: es el cambio de todos los días, y un número no trae nada
       que revisar. Sacar una foto tampoco: no agrega nada.
   La de un admin no pasa por revisión (`autoApprove`), igual que al publicar. Y lo que ya
   estaba en revisión, o es un borrador, se queda donde estaba.

   Editar NO toca `published`: no es publicarla de nuevo, así que no sube en el feed ni vuelve a
   avisarle a nadie. (Si pasa por revisión, al aprobarla sí lleva la fecha de ese momento: es
   desde cuándo está a la vista así.) */
const EDITABLE = ['draft', 'pending', 'approved', 'paused']
const REVIEWED_FIELDS = ['title', 'description', 'collection', 'card_key', 'card_condition']
const NOT_EDITABLE = { error: 'Esta publicación ya no se puede editar.' }
/* A revisión va lo que estaba A LA VISTA o podía volver a estarlo sin pasar por nadie. En SQL
   y no en una cuenta de acá, para que no dependa de un estado leído un instante antes. */
const BACK_TO_REVIEW = `status = IF(status IN ('approved', 'paused'), 'pending', status)`

export async function updateListing(pool, userId, listingId, data, { autoApprove = false } = {}) {
  const id = Number(listingId)
  if (!Number.isInteger(id) || id < 1) return NOT_FOUND
  const [rows] = await pool.query(
    'SELECT id, status, kind, title, description, collection, card_key, card_condition FROM listing WHERE id = ? AND usuario_id = ?',
    [id, userId]
  )
  const listing = rows[0]
  if (!listing) return NOT_FOUND
  if (!EDITABLE.includes(listing.status)) return NOT_EDITABLE
  if (data.kind !== listing.kind) return { error: 'El tipo de una publicación no se cambia: para eso, borrala y creala de nuevo.' }
  const reviewedChanged = REVIEWED_FIELDS.some((field) => (listing[field] ?? null) !== (data[field] ?? null))
  await pool.query(
    `UPDATE listing SET title = ?, description = ?, price = ?, negotiable = ?, collection = ?, card_key = ?, card_condition = ?
            ${reviewedChanged && !autoApprove ? `, ${BACK_TO_REVIEW}` : ''}
      WHERE id = ? AND usuario_id = ? AND status IN (?)`,
    [data.title, data.description, data.price, data.negotiable ? 1 : 0, data.collection, data.card_key, data.card_condition, id, userId, EDITABLE]
  )
  return { id }
}

/* Los tres techos se inyectan para poder probarlos sin subir ocho gigas ni tres mil fotos. */
/* LAS FOTOS SE CAMBIAN MIENTRAS LA PUBLICACIÓN SE PUEDE EDITAR (2026-12-15); hasta ese día,
   sólo en el borrador. Una foto NUEVA en una publicada o pausada de una cuenta común la deja en
   revisión (ver `updateListing`): nadie la miró. */
export async function addPhoto(pool, store, userId, listingId, buffer, {
  storageLimit = STORAGE_LIMIT_BYTES, perAccount = UPLOADS_PER_ACCOUNT_PER_DAY, perDay = UPLOADS_PER_DAY,
  autoApprove = false,
} = {}) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (!EDITABLE.includes(listing.status)) return NOT_EDITABLE
  if (!store) return { error: 'Todavía no se pueden subir fotos.', status: 503 }
  const image = sniffImage(buffer)
  if (!image) return { error: 'Eso no es una foto: tiene que ser JPG, PNG o WebP.' }
  if (buffer.length > PHOTO_MAX_BYTES) return { error: 'Esa foto pesa demasiado.', status: 413 }
  const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM listing_photo WHERE listing_id = ?', [listing.id])
  if (Number(n) >= MAX_PHOTOS) return { error: `Una publicación lleva hasta ${MAX_PHOTOS} fotos.` }
  /* Se mira ANTES de subir: lo que no entra no llega al bucket. Dos subidas a la vez pueden
     pasar las dos y excederse por una foto; para eso está el margen. */
  if ((await storageUsed(pool)) + buffer.length > storageLimit)
    return { error: 'Por ahora no se pueden subir más fotos: se llenó el espacio. Quien administra la app ya está avisado.', status: 507, code: 'storage' }
  /* Lo último antes de mandarla: el cupo del día. Va al final para que una foto que igual se
     iba a rechazar —no es una imagen, pesa de más, no hay lugar— no le gaste el cupo a nadie. */
  const turn = await takeUploadTurn(pool, userId, { perAccount, perDay })
  if (turn.error) return turn

  /* El nombre es AL AZAR y no se reusa: por eso la foto se puede guardar en caché para
     siempre, y nadie adivina la de un borrador recorriendo números. */
  const objectKey = `p/${listing.id}/${crypto.randomBytes(8).toString('hex')}.${image.ext}`
  await store.put(objectKey, buffer, image.type)
  /* A REVISIÓN ANTES DE ANOTAR LA FOTO, no después: hasta que tiene su fila la foto no se ve en
     ningún lado, así que con este orden no hay un instante con una foto sin revisar a la vista.
     (Si la fila después no entra, queda en revisión sin foto nueva: es el lado inofensivo.) */
  if (!autoApprove) await pool.query(`UPDATE listing SET ${BACK_TO_REVIEW} WHERE id = ?`, [listing.id])
  /* SI LA FILA NO ENTRA, LA FOTO SE SACA DEL BUCKET. Pasa cuando la publicación se borra
     mientras la foto viaja: ya no hay de qué colgarla. Sin esto el archivo quedaba arriba para
     siempre y SIN fila, o sea ocupando lugar que el techo de 8 GB no cuenta — y repitiéndolo a
     propósito se llenaba el bucket por fuera del techo. */
  let r
  try {
    [r] = await pool.query(
      'INSERT INTO listing_photo (listing_id, object_key, bytes) VALUES (?, ?, ?)', [listing.id, objectKey, buffer.length]
    )
  } catch (error) {
    await store.remove(objectKey).catch(() => {})
    if (error?.code === 'ER_NO_REFERENCED_ROW_2') return NOT_FOUND
    throw error
  }
  /* Dos subidas a la vez pasan las dos el conteo de arriba. Se cuenta de nuevo con la fila
     ya puesta, y la que sobra se saca: el techo se cumple aunque lleguen juntas. */
  const [[{ after }]] = await pool.query('SELECT COUNT(*) after FROM listing_photo WHERE listing_id = ? AND id <= ?', [listing.id, r.insertId])
  if (Number(after) > MAX_PHOTOS) {
    await pool.query('DELETE FROM listing_photo WHERE id = ?', [r.insertId])
    await store.remove(objectKey).catch(() => {})
    return { error: `Una publicación lleva hasta ${MAX_PHOTOS} fotos.` }
  }
  return { photo: { id: r.insertId, url: store.urlOf(objectKey) } }
}

/* Sacar una foto no pasa por revisión —no agrega nada que mirar—, pero UNA QUE YA SALIÓ NO SE
   QUEDA SIN FOTOS: publicar exige al menos una, y sacarlas después sería la forma de saltearlo.
   El borrador sí puede quedar vacío (no se puede publicar hasta que tenga una). Es «cuento y
   después borro»: dos pedidos a la vez podrían sacar las dos últimas, y lo único que pasa es
   que esa publicación se ve con el dibujo del Mercado en lugar de su foto. */
export async function removePhoto(pool, store, userId, listingId, photoId) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (!EDITABLE.includes(listing.status)) return NOT_EDITABLE
  const [rows] = await pool.query('SELECT id, object_key FROM listing_photo WHERE id = ? AND listing_id = ?', [Number(photoId) || 0, listing.id])
  if (!rows.length) return NOT_FOUND
  if (listing.status !== 'draft') {
    const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM listing_photo WHERE listing_id = ?', [listing.id])
    if (Number(n) <= 1) return { error: 'Una publicación tiene que tener al menos una foto: agregá otra antes de sacar ésta.' }
  }
  await pool.query('DELETE FROM listing_photo WHERE id = ?', [rows[0].id])
  /* La fila primero: si el borrado en R2 falla queda un archivo suelto que nadie ve, que es
     mejor que una foto en la publicación que apunta a un archivo que ya no está. */
  await store?.remove(rows[0].object_key).catch(() => {})
  return { ok: true }
}

/* Publicar: de borrador a revisión —o derecho al feed si quien publica es admin—. */
export async function publishListing(pool, userId, listingId, { autoApprove = false } = {}) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (listing.status !== 'draft') return { error: 'Esa publicación ya se había enviado.' }
  const [[{ photos }]] = await pool.query('SELECT COUNT(*) photos FROM listing_photo WHERE listing_id = ?', [listing.id])
  if (Number(photos) < 1) return { error: 'Agregá al menos una foto.' }
  /* SIN WHATSAPP Y PROVINCIA NO SE PUBLICA: el contacto es el WhatsApp, y la provincia es lo
     primero que pregunta quien compra. `code` le dice al front que lo que falta es el perfil,
     para que lo pida ahí mismo en vez de mostrar un error. */
  const [[seller]] = await pool.query('SELECT whatsapp, province FROM usuario WHERE id = ?', [userId])
  if (!seller?.whatsapp || !seller?.province)
    return { error: 'Para publicar hacen falta tu WhatsApp y tu provincia: es cómo te van a contactar.', code: 'profile' }
  const status = autoApprove ? 'approved' : 'pending'
  await pool.query('UPDATE listing SET status = ?, published = NOW() WHERE id = ?', [status, listing.id])
  return { status }
}

/* Lo que el dueño puede hacer con una que ya salió: pausarla, retomarla, darla por vendida.
   Vendida no tiene vuelta: no se retoma ni se pausa. Sigue a la vista (`ON_VIEW`) hasta que
   se la borre. */
const OWNER_MOVES = { paused: ['approved'], approved: ['paused'], sold: ['approved', 'paused'] }

export async function setListingStatus(pool, userId, listingId, next) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (!OWNER_MOVES[next]?.includes(listing.status)) return { error: 'Eso no se puede hacer con esta publicación.' }
  await pool.query('UPDATE listing SET status = ? WHERE id = ?', [next, listing.id])
  return { status: next }
}

/* Borrar: el dueño la suya, y el admin cualquiera (es su herramienta de moderación). */
export async function deleteListing(pool, store, listingId, { userId, admin = false }) {
  const id = Number(listingId)
  if (!Number.isInteger(id) || id < 1) return NOT_FOUND
  const [rows] = await pool.query('SELECT id FROM listing WHERE id = ? AND (usuario_id = ? OR ?)', [id, userId, admin ? 1 : 0])
  if (!rows.length) return NOT_FOUND
  const [photos] = await pool.query('SELECT object_key FROM listing_photo WHERE listing_id = ?', [id])
  await pool.query('DELETE FROM listing WHERE id = ?', [id]) // las filas de las fotos se van solas (FK)
  await Promise.all(photos.map((p) => store?.remove(p.object_key).catch(() => {})))
  return { ok: true }
}

/* --- Leer ---------------------------------------------------------------------------- */

const LISTING_COLUMNS = `l.id, l.usuario_id, l.kind, l.title, l.description, l.price, l.negotiable, l.collection,
  l.card_key, l.card_condition, l.status,
  DATE_FORMAT(l.created, '%Y-%m-%dT%H:%i:%sZ') created,
  DATE_FORMAT(l.published, '%Y-%m-%dT%H:%i:%sZ') published,
  u.usuario, u.first_name, u.province, u.whatsapp`

async function withPhotos(pool, store, rows, viewerId, { showAccount = false, contact = true } = {}) {
  if (!rows.length) return []
  const [photos] = await pool.query(
    'SELECT id, listing_id, object_key FROM listing_photo WHERE listing_id IN (?) ORDER BY id', [rows.map((r) => r.id)]
  )
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    description: r.description,
    price: r.price,
    negotiable: Number(r.negotiable) === 1,
    collection: r.collection,
    cardKey: r.card_key,
    condition: r.card_condition,
    status: r.status,
    /* Ya nada vence (2026-12-14). El campo sigue viajando, siempre en falso, por las pestañas
       abiertas de antes del cambio, que con él deciden si ofrecen «Renovar»: sacarlo es el
       segundo paso, cuando ya no quede ninguna. */
    expired: false,
    created: r.created,
    published: r.published,
    mine: r.usuario_id === viewerId,
    /* Del vendedor viaja lo justo para contactarlo: cómo se llama, de dónde es y su
       WhatsApp. El mail —la cuenta— sólo se le muestra al admin, que la necesita para moderar.
       Y a quien mira SIN SESIÓN (`contact: false`) el WhatsApp no le viaja: ver `listPublicListings`. */
    seller: {
      /* El número del vendedor: es lo que arma la dirección de SU catálogo (`?seller=`, más
         abajo). No abre ninguna puerta —de quién es cada cosa lo dice siempre el token— y con
         él sólo se puede pedir lo que ese vendedor ya tiene a la vista. */
      id: r.usuario_id,
      name: r.first_name,
      province: r.province,
      ...(contact ? { whatsapp: r.whatsapp } : {}),
      ...(showAccount ? { account: r.usuario } : {}),
    },
    photos: photos.filter((p) => p.listing_id === r.id).map((p) => ({ id: p.id, url: store ? store.urlOf(p.object_key) : null })),
  }))
}

/* EL FEED: lo que está a la vista (`ON_VIEW`: aprobado o vendido), lo más nuevo
   primero. Con `mine`, las de esa cuenta en cualquier estado —incluidos los borradores, que
   nadie más ve—. Las vendidas van en su lugar por fecha, no al fondo: lo pedido fue que no
   dejaran de mostrarse, con su cartel. */
/* EL CATÁLOGO DE UN VENDEDOR (2026-12-02). Angel: «me gustaría que cada vendedor tenga su propio
   compartir catálogo». Es el MISMO feed con un filtro más, `seller`: lo que está a la vista de
   esa cuenta, y nada más. No hay una ruta de «perfil del vendedor» a propósito: el nombre y la
   provincia viajan pegados a cada publicación a la vista, así que de una cuenta que no tiene
   nada publicado no se puede saber NADA —ni cómo se llama, ni si existe—: la lista viene vacía.
   Un `seller` que no es un número tampoco trae el feed entero: trae la lista vacía, que si no
   la pantalla mostraría el Mercado completo diciendo que es de un vendedor. Con `mine` no se
   mira: «las mías» ya son de una sola cuenta, y la dice el token. */
/* DE A PÁGINAS: `limit` y `offset`, y `more` dice si queda otra. Lo que llega de la dirección es
   texto de cualquiera: sólo vale un entero razonable, y lo demás cae en lo de siempre (60 desde
   el principio) en vez de romper o de traer de más. Va con `offset` y no con un cursor porque el
   orden es por fecha de salida, que no es el del número; si entre dos páginas se publica o se
   borra algo, la segunda puede repetir o saltear una, y el front descarta las repetidas.

   POR SUS NÚMEROS (`ids`): las que pide la pestaña «Me faltan», que con el feed de a páginas ya
   no puede filtrar «la lista cargada». Es una lectura de LO QUE ESTÁ A LA VISTA y nada más: ni
   `mine`, ni dueño, ni admin —pedir el número de una pausada o de un borrador no la destapa—,
   con los filtros de siempre encima y en el orden del feed. Si `ids` llega y no trae ningún
   número, la lista viene VACÍA: nunca el feed entero diciendo que es otra cosa. */
const wholeNumber = (value) => (/^\d{1,9}$/.test(String(value ?? '')) ? Number(value) : null)
const NO_PAGE = { listings: [], more: false }

/* POR EXPANSIÓN (2026-12-15). Angel: «cuando selecciono una colección que se renderice otro
   filtro (nuevo) que sea por expansión». Va acá y no en el front porque el feed llega de a
   páginas: filtrar «lo cargado» escondería las que están en la página que todavía no llegó.

   EL SERVIDOR NO SABE DE CATÁLOGOS, y no le hace falta: la clave de una carta es
   `<expansión>[-<variante>]:<número>`, con la variante de una a tres letras (collection.js),
   así que «las cartas de esta expansión» son las claves que empiezan con su id seguido de los
   dos puntos, o de un guion y una variante. Con eso «exp-1» no trae la «exp-10», ni «ley-gl1»
   la «ley-gl1f». Que ningún id de expansión sea otro id más un guion y hasta tres letras lo ata
   un test del front, que es el que conoce los catálogos.

   SÓLO CARTAS: un lote o algo sellado no tiene clave, así que no es de ninguna expansión.

   Y lo que llega es texto de cualquiera, que termina adentro de una expresión regular: sólo vale
   lo que tiene la forma de un id (minúsculas, números y guiones sueltos; hasta 34, que es lo
   que entra en una clave). Cualquier otra cosa trae la lista VACÍA —nunca el feed entero
   diciendo que es de una expansión—, igual que un `seller` mal escrito. */
const EXPANSION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const EXPANSION_MAX = 34

export async function pageOfListings(pool, store, {
  viewerId, mine = false, collection = null, kind = null, seller = null, expansion = null, contact = true, offset, limit, ids,
} = {}) {
  const byIds = ids !== undefined && ids !== null
  const own = mine && !byIds
  const where = own ? ['l.usuario_id = ?'] : [ON_VIEW]
  const params = own ? [viewerId] : []
  if (byIds) {
    const wanted = [...new Set(String(ids).split(',').filter((id) => /^[1-9]\d{0,9}$/.test(id)).map(Number))].slice(0, IDS_MAX)
    if (!wanted.length) return NO_PAGE
    where.push('l.id IN (?)')
    params.push(wanted)
  }
  if (!own && seller !== null && seller !== undefined && seller !== '') {
    if (!/^[1-9]\d{0,9}$/.test(String(seller))) return NO_PAGE
    where.push('l.usuario_id = ?')
    params.push(Number(seller))
  }
  if (typeof collection === 'string' && COLLECTION_ID.test(collection)) { where.push('l.collection = ?'); params.push(collection) }
  if (KINDS.includes(kind)) { where.push('l.kind = ?'); params.push(kind) }
  if (expansion !== null && expansion !== undefined && expansion !== '') {
    if (typeof expansion !== 'string' || expansion.length > EXPANSION_MAX || !EXPANSION_ID.test(expansion)) return NO_PAGE
    where.push('l.card_key REGEXP ?')
    params.push(`^${expansion}(-[a-z0-9]{1,3})?:[0-9]+$`)
  }
  const asked = wholeNumber(limit)
  const size = byIds ? IDS_MAX : asked ? Math.min(asked, PAGE_MAX) : FEED_LIMIT
  const skip = byIds ? 0 : wholeNumber(offset) ?? 0
  /* Una de más, para saber si queda otra página sin contar la tabla. */
  const [rows] = await pool.query(
    `SELECT ${LISTING_COLUMNS} FROM listing l JOIN usuario u ON u.id = l.usuario_id
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(l.published, l.created) DESC, l.id DESC LIMIT ${size + 1} OFFSET ${skip}`,
    params
  )
  return { listings: await withPhotos(pool, store, rows.slice(0, size), viewerId, { contact }), more: rows.length > size }
}

/* La lista pelada, para quien no pagina (los scripts y los tests de siempre). */
export const listListings = async (pool, store, options) => (await pageOfListings(pool, store, options)).listings

/* «SE VENDE UNA CARTA QUE TE FALTA» (2026-12-14). Angel: «estaría bueno que de alguna forma el
   market te avise cuando alguna carta que te falta se está vendiendo, te moleste».

   EL SERVIDOR NO SABE QUÉ LE FALTA A NADIE, y no tiene que saberlo: qué es un hueco, qué
   variantes tiene y qué expansión es de qué colección lo dice el catálogo, que vive en el front.
   Lo que manda —en /api/yo, para no sumar un pedido al arranque— es QUÉ CARTAS ESTÁN EN VENTA:
   la clave de la carta, el precio y desde cuándo. El front las cruza con la colección.

   Lo que hay que sostener:
     · SON TODAS LAS CARTAS EN VENTA que no son de quien pregunta, lo más nuevo primero. Hasta
       el 2026-12-14 era «la misma ventana que el feed» —las 60 más nuevas—, porque la pestaña
       «Me faltan» filtraba la lista cargada y con otra cuenta no cerraba con el número del
       botón. Con el feed de a páginas esa pestaña pide las suyas por número (`ids`), así que
       la carta que te falta cuenta esté donde esté. El techo (`WANTED_LIMIT`) es por el tamaño
       de la respuesta —esto viaja en cada arranque, unos 70 bytes por carta—, no una ventana.
     · NADA DE QUIÉN VENDE: para saber si te falta no hace falta, y esto viaja en cada arranque.
     · «YA ME AVISARON» ES UN INSTANTE POR CUENTA (`usuario.market_seen`), como el `notice_seen`
       de los avisos: el de la publicación más nueva que esa persona vio en el cartel. Va en la
       cuenta y no en el aparato, para que quien lo cerró en el teléfono no lo vuelva a ver en
       la compu. Es un instante y no un número de publicación porque una publicación sale a la
       venta cuando se APRUEBA, no cuando se crea: la 30 puede aparecer después que la 31. */
export async function cardsOnSaleFor(pool, userId) {
  const [[rows], [[me]]] = await Promise.all([
    pool.query(
      `SELECT l.id, l.card_key, l.price, UNIX_TIMESTAMP(COALESCE(l.published, l.created)) at
         FROM listing l
        WHERE l.status = 'approved' AND l.kind = 'card' AND l.card_key IS NOT NULL AND l.usuario_id <> ?
        ORDER BY COALESCE(l.published, l.created) DESC, l.id DESC LIMIT ${WANTED_LIMIT}`,
      [userId]
    ),
    pool.query('SELECT market_seen FROM usuario WHERE id = ?', [userId]),
  ])
  return {
    cards: rows.map((r) => ({ id: r.id, cardKey: r.card_key, price: r.price, at: Number(r.at) })),
    seen: Number(me?.market_seen) || 0,
  }
}

/* Cerrar el cartel. `GREATEST` para que un instante más viejo no «des-avise», y `LEAST` contra
   el reloj de la base para que nadie se dé por avisado de lo que todavía no se publicó
   mandando un número enorme. */
export async function markMarketSeen(pool, userId, at) {
  if (!Number.isSafeInteger(at) || at < 1) return false
  await pool.query(
    'UPDATE usuario SET market_seen = GREATEST(market_seen, LEAST(?, UNIX_TIMESTAMP())) WHERE id = ?',
    [at, userId]
  )
  return true
}

/* UNA SOLA, POR SU NÚMERO (2026-12-02). Hace falta desde que las publicaciones se comparten:
   quien llega por un enlace cae en `#mercado/p/12`, y esa publicación puede no estar en la
   página del feed que se cargó —o ser propia y estar pausada—. La ve quien podría verla
   por las listas: cualquiera con sesión si está a la vista (publicada o vendida), su
   dueño siempre, y el admin siempre (con la cuenta de quien publica, que es lo que necesita para
   moderar). */
export async function findListing(pool, store, listingId, { viewerId, admin = false, contact = true }) {
  const id = Number(listingId)
  if (!Number.isInteger(id) || id < 1) return null
  const [rows] = await pool.query(
    `SELECT ${LISTING_COLUMNS} FROM listing l JOIN usuario u ON u.id = l.usuario_id
      WHERE l.id = ? AND (${ON_VIEW} OR l.usuario_id = ? OR ?)`,
    [id, viewerId, admin ? 1 : 0]
  )
  const [listing] = await withPhotos(pool, store, rows, viewerId, { showAccount: admin, contact })
  return listing ?? null
}

/* MIRAR SIN SESIÓN (2026-12-02, a la noche). Angel: «me gustaría que el market se pueda ver sin
   iniciar sesión, no te deja hacer nada más que compartir». Quien abría un enlace compartido sin
   tener cuenta caía en la pantalla de entrada, sin ver la publicación que le habían mandado.

   Son las MISMAS dos lecturas —el feed y una por su número— con dos diferencias, y las dos son
   el punto:
     · sólo lo que ya está a la vista: aprobado (o vendido). Sin sesión no hay «las mías», ni
       dueño, ni admin: `viewerId` es null, así que `mine` da siempre falso y la comparación
       contra el dueño (`usuario_id = NULL`) no es verdad para ninguna fila;
     · EL WHATSAPP DEL VENDEDOR NO VIAJA. Contactar pide entrar, y no alcanza con esconder el
       botón en la pantalla: una dirección pública que devuelve teléfonos es una lista para
       quien quiera juntarlos, con o sin navegador. Del vendedor quedan el nombre de pila y la
       provincia; el mail, como siempre, nunca.
   Lo demás es lo que su dueño escribió para que se vea: título, descripción, precio y fotos
   (que ya eran públicas por su dirección). */
export const pageOfPublicListings = (pool, store, { collection = null, kind = null, seller = null, expansion = null, offset, limit, ids } = {}) =>
  pageOfListings(pool, store, { viewerId: null, collection, kind, seller, expansion, contact: false, offset, limit, ids })

export const listPublicListings = async (pool, store, options) => (await pageOfPublicListings(pool, store, options)).listings

export const findPublicListing = (pool, store, listingId) =>
  findListing(pool, store, listingId, { viewerId: null, contact: false })

/* LO QUE SE VE AL COMPARTIR UNA PUBLICACIÓN (2026-12-02). Angel: «quiero que cuando yo comparta la
   url me use la imagen de portada el preview, al menos en WhatsApp». Quien arma esa vista previa
   es un robot sin sesión, así que esto es PÚBLICO, y por eso devuelve lo justo: el título, el
   precio y la foto de portada de una publicación que YA está a la vista de cualquiera que entre
   a la app. Nada del vendedor: ni el nombre, ni la provincia, ni el WhatsApp. Lo que no está
   a la vista —borrador, en revisión, pausada— contesta que no existe. Una VENDIDA sí
   está (2026-12-10), y viaja con `sold: true` para que la tarjeta lo diga. */
export async function shareOf(pool, store, listingId) {
  const id = Number(listingId)
  if (!Number.isInteger(id) || id < 1) return null
  const [rows] = await pool.query(
    `SELECT l.id, l.kind, l.title, l.price, l.negotiable, l.status FROM listing l WHERE l.id = ? AND ${ON_VIEW}`, [id]
  )
  if (!rows.length) return null
  const [photos] = await pool.query('SELECT object_key FROM listing_photo WHERE listing_id = ? ORDER BY id LIMIT 1', [id])
  const listing = rows[0]
  return {
    id: listing.id,
    kind: listing.kind,
    title: listing.title,
    price: listing.price,
    negotiable: Number(listing.negotiable) === 1,
    sold: listing.status === 'sold',
    cover: photos.length && store ? store.urlOf(photos[0].object_key) : null,
  }
}

/* --- Moderar (sólo el admin) --------------------------------------------------------- */

/* Cuántas esperan revisión. Viaja en `/api/yo` del admin para que se entere SIN abrir el
   Mercado: sin esto, una publicación podía esperar días a que alguien mirara la pestaña. */
export async function countPending(pool) {
  const [[{ n }]] = await pool.query(`SELECT COUNT(*) n FROM listing WHERE status = 'pending'`)
  return Number(n)
}

export async function listPendingListings(pool, store, viewerId) {
  const [rows] = await pool.query(
    `SELECT ${LISTING_COLUMNS} FROM listing l JOIN usuario u ON u.id = l.usuario_id
      WHERE l.status = 'pending' ORDER BY l.published, l.id LIMIT ${FEED_LIMIT}`
  )
  return withPhotos(pool, store, rows, viewerId, { showAccount: true })
}

/* Aprobar le pone la fecha de AHORA (`published`): es desde cuándo está a la vista, que es
   por lo que se ordena el feed y lo que dice «hace cuánto» en la campana. */
export async function moderateListing(pool, listingId, approve) {
  const id = Number(listingId)
  const [r] = await pool.query(
    approve
      ? `UPDATE listing SET status = 'approved', published = NOW() WHERE id = ? AND status = 'pending'`
      : `UPDATE listing SET status = 'rejected' WHERE id = ? AND status = 'pending'`,
    [Number.isInteger(id) ? id : 0]
  )
  return r.affectedRows > 0
}
