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
export const LISTING_DAYS = 30
/* Cuántas puede tener abiertas una cuenta a la vez (borradores, en revisión, a la vista o
   pausadas). Sin techo, una sola cuenta llena el feed y el bucket. */
export const MAX_OPEN_LISTINGS = 20
const FEED_LIMIT = 60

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

const OPEN_STATUSES = ['draft', 'pending', 'approved', 'paused']

export async function createListing(pool, userId, data) {
  const [[{ open }]] = await pool.query(
    'SELECT COUNT(*) open FROM listing WHERE usuario_id = ? AND status IN (?)', [userId, OPEN_STATUSES]
  )
  if (Number(open) >= MAX_OPEN_LISTINGS)
    return { error: `Podés tener hasta ${MAX_OPEN_LISTINGS} publicaciones abiertas a la vez. Cerrá o borrá alguna.` }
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

/* `storageLimit` se inyecta para poder probar el techo sin subir ocho gigas. */
export async function addPhoto(pool, store, userId, listingId, buffer, { storageLimit = STORAGE_LIMIT_BYTES } = {}) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (listing.status !== 'draft') return { error: 'A una publicación que ya salió no se le cambian las fotos.' }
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

  /* El nombre es AL AZAR y no se reusa: por eso la foto se puede guardar en caché para
     siempre, y nadie adivina la de un borrador recorriendo números. */
  const objectKey = `p/${listing.id}/${crypto.randomBytes(8).toString('hex')}.${image.ext}`
  await store.put(objectKey, buffer, image.type)
  const [r] = await pool.query(
    'INSERT INTO listing_photo (listing_id, object_key, bytes) VALUES (?, ?, ?)', [listing.id, objectKey, buffer.length]
  )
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

export async function removePhoto(pool, store, userId, listingId, photoId) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (listing.status !== 'draft') return { error: 'A una publicación que ya salió no se le cambian las fotos.' }
  const [rows] = await pool.query('SELECT id, object_key FROM listing_photo WHERE id = ? AND listing_id = ?', [Number(photoId) || 0, listing.id])
  if (!rows.length) return NOT_FOUND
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
  await pool.query(
    `UPDATE listing SET status = ?, published = NOW(), expires = NOW() + INTERVAL ? DAY WHERE id = ?`,
    [status, LISTING_DAYS, listing.id]
  )
  return { status }
}

/* Lo que el dueño puede hacer con una que ya salió: pausarla, retomarla, darla por vendida.
   Retomar también le renueva el plazo, que es la forma de «renovar» una vencida. */
const OWNER_MOVES = { paused: ['approved'], approved: ['paused'], sold: ['approved', 'paused'] }

export async function setListingStatus(pool, userId, listingId, next) {
  const listing = await ownListing(pool, userId, listingId)
  if (!listing) return NOT_FOUND
  if (!OWNER_MOVES[next]?.includes(listing.status)) return { error: 'Eso no se puede hacer con esta publicación.' }
  if (next === 'approved')
    await pool.query('UPDATE listing SET status = ?, expires = NOW() + INTERVAL ? DAY WHERE id = ?', [next, LISTING_DAYS, listing.id])
  else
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
  (l.expires IS NOT NULL AND l.expires <= NOW()) expired,
  u.usuario, u.first_name, u.province, u.whatsapp`

async function withPhotos(pool, store, rows, viewerId, { showAccount = false } = {}) {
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
    expired: Number(r.expired) === 1,
    created: r.created,
    published: r.published,
    mine: r.usuario_id === viewerId,
    /* Del vendedor viaja lo justo para contactarlo: cómo se llama, de dónde es y su
       WhatsApp. El mail —la cuenta— sólo se le muestra al admin, que la necesita para moderar. */
    seller: { name: r.first_name, province: r.province, whatsapp: r.whatsapp, ...(showAccount ? { account: r.usuario } : {}) },
    photos: photos.filter((p) => p.listing_id === r.id).map((p) => ({ id: p.id, url: store ? store.urlOf(p.object_key) : null })),
  }))
}

/* EL FEED: lo aprobado y vigente, lo más nuevo primero. Con `mine`, las de esa cuenta en
   cualquier estado —incluidos los borradores, que nadie más ve—. */
export async function listListings(pool, store, { viewerId, mine = false, collection = null, kind = null } = {}) {
  const where = mine ? ['l.usuario_id = ?'] : [`l.status = 'approved'`, 'l.expires > NOW()']
  const params = mine ? [viewerId] : []
  if (typeof collection === 'string' && COLLECTION_ID.test(collection)) { where.push('l.collection = ?'); params.push(collection) }
  if (KINDS.includes(kind)) { where.push('l.kind = ?'); params.push(kind) }
  const [rows] = await pool.query(
    `SELECT ${LISTING_COLUMNS} FROM listing l JOIN usuario u ON u.id = l.usuario_id
      WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(l.published, l.created) DESC, l.id DESC LIMIT ${FEED_LIMIT}`,
    params
  )
  return withPhotos(pool, store, rows, viewerId)
}

/* --- Moderar (sólo el admin) --------------------------------------------------------- */

export async function listPendingListings(pool, store, viewerId) {
  const [rows] = await pool.query(
    `SELECT ${LISTING_COLUMNS} FROM listing l JOIN usuario u ON u.id = l.usuario_id
      WHERE l.status = 'pending' ORDER BY l.published, l.id LIMIT ${FEED_LIMIT}`
  )
  return withPhotos(pool, store, rows, viewerId, { showAccount: true })
}

/* Aprobar arranca el plazo de 30 días DESDE la aprobación: si no, una que esperó una
   semana a que Angel la mire saldría con una semana menos. */
export async function moderateListing(pool, listingId, approve) {
  const id = Number(listingId)
  const [r] = await pool.query(
    approve
      ? `UPDATE listing SET status = 'approved', published = NOW(), expires = NOW() + INTERVAL ${LISTING_DAYS} DAY WHERE id = ? AND status = 'pending'`
      : `UPDATE listing SET status = 'rejected' WHERE id = ? AND status = 'pending'`,
    [Number.isInteger(id) ? id : 0]
  )
  return r.affectedRows > 0
}
