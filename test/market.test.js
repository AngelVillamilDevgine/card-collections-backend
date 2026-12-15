// El Mercado: publicaciones con fotos.
//
// Lo que más importa: que nadie toque la publicación de otro (el id sale del token), que no
// se publique sin foto ni sin forma de contacto, que lo que no es una foto no se guarde como
// foto, que al feed llegue sólo lo aprobado y vigente, y que a quien mira SIN SESIÓN no le
// viaje el WhatsApp de nadie.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createDbPool, prepareSchema } from '../src/db.js'
import {
  validateListing, createListing, publishListing, moderateListing, listListings, listPendingListings,
  addPhoto, storageUsed, uploadsToday, shareOf, listPublicListings, findPublicListing,
  STORAGE_LIMIT_BYTES, UPLOADS_PER_ACCOUNT_PER_DAY, UPLOADS_PER_DAY,
  MAX_PHOTOS, MAX_OPEN_LISTINGS, TITLE_MAX, PRICE_MAX,
} from '../src/market.js'
import { sniffImage, createPhotoStore } from '../src/photos.js'
import { clearVisitMarks } from '../src/stats.js'

const TEST_DB_URL = process.env.DBZ_MYSQL_URL_TEST ?? 'mysql://root:prueba@127.0.0.1:3307/dbz_prueba'
const BOSS = 'boss@ejemplo.com'
const JEFA = 'jefa@ejemplo.com'
const ANA = 'ana@ejemplo.com'

/* El JPEG más chico que existe, un PNG de cabecera y algo que no es una imagen. */
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64')
const NOT_AN_IMAGE = Buffer.from('<script>alert(1)</script> esto no es una foto, por más que diga image/jpeg')

let pool
let app
let stored // lo que el almacén de mentira tiene guardado: nombre -> { buffer, type }
let clientSeq = 0

before(async () => {
  process.env.DBZ_ADMINS = `${BOSS},${JEFA}` // antes de importar el servidor: se lee al cargarlo
  const { createApp } = await import('../src/servidor.js')
  pool = createDbPool(TEST_DB_URL)
  await prepareSchema(pool)
  stored = new Map()
  const photoStore = {
    put: async (key, buffer, type) => { stored.set(key, { buffer, type }) },
    remove: async (key) => { stored.delete(key) },
    urlOf: (key) => `https://fotos.test/${key}`,
  }
  app = createApp(pool, pool, { photoStore })
  await app.ready()
})

after(async () => {
  delete process.env.DBZ_ADMINS
  await app?.close()
  await pool?.end()
})

beforeEach(async () => {
  await pool.query('DELETE FROM usuario') // se lleva las publicaciones y sus fotos (FK)
  stored.clear()
  clearVisitMarks()
})

const freshIp = () => ({ 'cf-connecting-ip': `10.7.0.${++clientSeq}` })
const auth = (t) => ({ authorization: `Bearer ${t}` })
const register = async (user) => {
  const r = await app.inject({ method: 'POST', url: '/api/registro', payload: { usuario: user, clave: 'kamehameha' }, headers: freshIp() })
  assert.equal(r.statusCode, 200, r.body)
  return r.json().token
}
/* El número de una cuenta: es el que lleva cada publicación en `seller.id` y el que arma la
   dirección de su catálogo. */
const idOf = async (user) => (await pool.query('SELECT id FROM usuario WHERE usuario = ?', [user]))[0][0].id
const withProfile = async (token) => {
  const r = await app.inject({ method: 'PUT', url: '/api/profile', headers: auth(token),
    payload: { firstName: 'Gabriel', middleName: '', lastName: 'Rivarola', whatsapp: '+54 9 351 671-0050', province: 'Córdoba' } })
  assert.equal(r.statusCode, 200, r.body)
}
const CARD = { kind: 'card', title: '1088 Verde Matrix · Guerreros Legendarios 1', description: 'Impecable.', price: 15000, negotiable: true, collection: 'leyenda', cardKey: 'ley-gl1-mtx:1088' }
const LOT = { kind: 'lot', title: 'Lote de 40 repetidas de la Expansión 3', price: 8000, collection: 'cromeros' }
const create = (token, payload = CARD) => app.inject({ method: 'POST', url: '/api/market/listings', payload, headers: auth(token) })
const upload = (token, id, buffer = JPEG, type = 'image/jpeg') =>
  app.inject({ method: 'POST', url: `/api/market/listings/${id}/photos`, payload: buffer, headers: { ...auth(token), 'content-type': type } })
const publish = (token, id) => app.inject({ method: 'POST', url: `/api/market/listings/${id}/publish`, headers: auth(token) })
const feed = async (token, query = '') => (await app.inject({ method: 'GET', url: `/api/market/listings${query}`, headers: auth(token) })).json().listings
/* Una publicación entera, ya a la vista. */
const live = async (token, payload = CARD) => {
  const id = (await create(token, payload)).json().id
  assert.equal((await upload(token, id)).statusCode, 200)
  assert.equal((await publish(token, id)).statusCode, 200)
  return id
}

// ------------------------------------------------------------ la validación

test('una publicación válida, y lo que le falta a cada una que no lo es', () => {
  assert.equal(validateListing(CARD).error, undefined)
  assert.equal(validateListing(LOT).error, undefined)
  assert.match(validateListing({ ...CARD, kind: 'auto' }).error, /carta, un lote o algo sellado/)
  assert.match(validateListing({ ...CARD, title: '   ' }).error, /título/)
  assert.match(validateListing({ ...CARD, title: 'a'.repeat(TITLE_MAX + 1) }).error, /título/)
  assert.match(validateListing(null).error, /carta, un lote/)
})

test('el precio es un entero en pesos: ni texto, ni decimales, ni cero, ni negativo', () => {
  for (const price of ['15000', 15000.5, 0, -1, PRICE_MAX + 1, null, undefined, NaN])
    assert.match(validateListing({ ...CARD, price }).error, /precio/, String(price))
  assert.equal(validateListing({ ...CARD, price: PRICE_MAX }).error, undefined)
})

test('una carta lleva su clave del catálogo; un lote y un sellado, no', () => {
  assert.match(validateListing({ ...CARD, cardKey: undefined }).error, /qué carta/)
  assert.match(validateListing({ ...CARD, cardKey: 'no es una clave' }).error, /qué carta/)
  assert.match(validateListing({ ...CARD, condition: 'rota' }).error, /estado/)
  assert.equal(validateListing({ ...CARD, cardKey: 'exp-1:5', condition: 'perfecta' }).data.card_condition, 'perfecta')
  assert.match(validateListing({ ...LOT, cardKey: 'exp-1:5' }).error, /Sólo una publicación de una carta/)
  assert.match(validateListing({ ...LOT, kind: 'sealed', condition: 'bien' }).error, /Sólo una publicación de una carta/)
})

test('«negociable» es verdadero sólo si llega un true de verdad, y la colección tiene forma de id', () => {
  assert.equal(validateListing({ ...CARD, negotiable: 'sí' }).data.negotiable, false)
  assert.equal(validateListing({ ...CARD, negotiable: true }).data.negotiable, true)
  assert.match(validateListing({ ...CARD, collection: 'Leyenda; DROP TABLE' }).error, /colección/)
  assert.equal(validateListing({ ...LOT, collection: undefined }).data.collection, null)
})

test('qué imagen es se decide por los bytes, no por lo que dice quien la manda', () => {
  assert.deepEqual(sniffImage(JPEG), { type: 'image/jpeg', ext: 'jpg' })
  assert.equal(sniffImage(Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n0000', 'latin1')])).ext, 'png')
  assert.equal(sniffImage(Buffer.from('RIFF0000WEBPVP8 ', 'latin1')).ext, 'webp')
  assert.equal(sniffImage(NOT_AN_IMAGE), null)
  assert.equal(sniffImage(Buffer.alloc(3)), null)
  assert.equal(sniffImage('no soy un buffer'), null)
})

// ------------------------------------------------------------ la puerta

test('LA IMPORTANTE: el mercado está abierto a cualquiera con sesión, y la REVISIÓN sigue siendo sólo del admin', async () => {
  const boss = await register(BOSS)
  const ana = await register(ANA)
  await withProfile(ana)
  assert.equal((await app.inject({ url: '/api/yo', headers: auth(ana) })).json().market, true)

  /* Quien no es admin entra, crea, sube y publica — y lo suyo sale a revisión, no al feed. */
  const id = (await create(ana)).json().id
  assert.equal((await upload(ana, id)).statusCode, 200)
  const published = await publish(ana, id)
  assert.equal(published.json().status, 'pending')
  assert.deepEqual(await feed(ana), [], 'en revisión no la ve nadie en el feed, ni ella')
  assert.equal((await feed(ana, '?mine=1'))[0].status, 'pending')

  /* Pero revisar no puede: el MISMO 404 que una dirección que no existe. */
  const missing = (await app.inject({ method: 'GET', url: '/api/no-existe', headers: auth(ana) })).json()
  for (const [method, url] of [
    ['GET', '/api/admin/market/pending'], ['POST', `/api/admin/market/listings/${id}/approve`], ['POST', `/api/admin/market/listings/${id}/reject`],
  ]) {
    const r = await app.inject({ method, url, headers: auth(ana) })
    assert.equal(r.statusCode, 404, `${method} ${url}`)
    assert.deepEqual(r.json(), missing, `${method} ${url}: el mismo cuerpo que una dirección que no existe`)
  }
  assert.equal((await feed(ana, '?mine=1'))[0].status, 'pending', 'y no se aprobó sola')

  /* El admin se entera sin abrir el Mercado: el número viaja en su /api/yo, y sólo en el suyo. */
  assert.equal((await app.inject({ url: '/api/yo', headers: auth(boss) })).json().marketPending, 1)
  assert.equal((await app.inject({ url: '/api/yo', headers: auth(ana) })).json().marketPending, undefined)
  const ok = await app.inject({ method: 'POST', url: `/api/admin/market/listings/${id}/approve`, headers: auth(boss) })
  assert.equal(ok.statusCode, 200)
  assert.equal((await feed(boss)).length, 1)
  assert.equal((await app.inject({ url: '/api/yo', headers: auth(boss) })).json().marketPending, 0)
})

test('sin sesión no se sube nada: la foto ni se lee', async () => {
  const boss = await register(BOSS)
  const id = (await create(boss)).json().id
  const r = await app.inject({ method: 'POST', url: `/api/market/listings/${id}/photos`, payload: JPEG, headers: { 'content-type': 'image/jpeg' } })
  assert.equal(r.statusCode, 401)
  assert.equal(r.json().sesion, true)
  /* Con un cuerpo MÁS GRANDE que el techo también es 401 y no 413: la sesión se mira antes
     de leer el cuerpo, así que a quien no entró no se le lee ni el tamaño. */
  const big = await app.inject({ method: 'POST', url: `/api/market/listings/${id}/photos`, payload: Buffer.alloc(900 * 1024, 1), headers: { 'content-type': 'image/jpeg' } })
  assert.equal(big.statusCode, 401)
  assert.equal(stored.size, 0)
})
/* Mirar sin sesión va por OTRAS dos rutas (`/api/market/public/…`, al final de este archivo):
   las de la cuenta siguen pidiéndola, y con ellas «las mías» y el WhatsApp de quien publica. */
test('sin sesión, las rutas de la cuenta siguen cerradas', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/market/listings' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/market/listings?mine=1' })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: '/api/market/listings', payload: CARD })).statusCode, 401)
})

// ------------------------------------------------------------ crear, fotos, publicar

test('nace como borrador: nadie la ve en el feed, y su dueño sí entre las suyas', async () => {
  const boss = await register(BOSS)
  const r = await create(boss)
  assert.equal(r.statusCode, 200, r.body)
  assert.deepEqual(await feed(boss), [])
  const mine = await feed(boss, '?mine=1')
  assert.equal(mine.length, 1)
  assert.equal(mine[0].status, 'draft')
  assert.equal(mine[0].cardKey, CARD.cardKey)
})

test('no se publica sin foto, ni sin WhatsApp y provincia (y eso último dice que es el perfil)', async () => {
  const boss = await register(BOSS)
  const id = (await create(boss)).json().id
  const noPhoto = await publish(boss, id)
  assert.equal(noPhoto.statusCode, 400)
  assert.match(noPhoto.json().error, /foto/)

  await upload(boss, id)
  const noProfile = await publish(boss, id)
  assert.equal(noProfile.statusCode, 400)
  assert.equal(noProfile.json().code, 'profile')

  await withProfile(boss)
  const ok = await publish(boss, id)
  assert.equal(ok.statusCode, 200, ok.body)
  assert.equal(ok.json().status, 'approved', 'la de un admin sale aprobada')
})

test('publicada, aparece en el feed con su foto y lo justo del vendedor', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const id = await live(boss)
  const [listing] = await feed(await register(JEFA))
  assert.equal(listing.id, id)
  assert.equal(listing.title, CARD.title)
  assert.equal(listing.price, 15000)
  assert.equal(listing.negotiable, true)
  assert.equal(listing.mine, false)
  assert.deepEqual(listing.seller, { id: await idOf(BOSS), name: 'Gabriel', province: 'Córdoba', whatsapp: '5493516710050' })
  assert.equal(listing.photos.length, 1)
  assert.match(listing.photos[0].url, /^https:\/\/fotos\.test\/p\/\d+\/[0-9a-f]{16}\.jpg$/)
  assert.ok(!('account' in listing.seller), 'el mail del vendedor no viaja en el feed')
})

test('lo que no es una foto no se guarda, diga lo que diga su Content-Type', async () => {
  const boss = await register(BOSS)
  const id = (await create(boss)).json().id
  const r = await upload(boss, id, NOT_AN_IMAGE, 'image/jpeg')
  assert.equal(r.statusCode, 400)
  assert.match(r.json().error, /no es una foto/)
  assert.equal(stored.size, 0)
  // y un cuerpo que ni llegó como imagen
  const json = await app.inject({ method: 'POST', url: `/api/market/listings/${id}/photos`, payload: { foto: 'x' }, headers: auth(boss) })
  assert.equal(json.statusCode, 400)
})

test(`una publicación lleva hasta ${MAX_PHOTOS} fotos, y la que sobra no queda guardada`, async () => {
  const boss = await register(BOSS)
  const id = (await create(boss)).json().id
  for (let i = 0; i < MAX_PHOTOS; i++) assert.equal((await upload(boss, id)).statusCode, 200)
  const extra = await upload(boss, id)
  assert.equal(extra.statusCode, 400)
  assert.equal(stored.size, MAX_PHOTOS)
  assert.equal((await feed(boss, '?mine=1'))[0].photos.length, MAX_PHOTOS)
})

test('una foto se puede sacar del borrador, y se va también del almacén', async () => {
  const boss = await register(BOSS)
  const id = (await create(boss)).json().id
  const photo = (await upload(boss, id)).json().photo
  assert.equal(stored.size, 1)
  const r = await app.inject({ method: 'DELETE', url: `/api/market/listings/${id}/photos/${photo.id}`, headers: auth(boss) })
  assert.equal(r.statusCode, 200)
  assert.equal(stored.size, 0)
})

test('a una publicación que ya salió no se le cambian las fotos', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const id = await live(boss)
  assert.equal((await upload(boss, id)).statusCode, 400)
  const photoId = (await feed(boss))[0].photos[0].id
  const r = await app.inject({ method: 'DELETE', url: `/api/market/listings/${id}/photos/${photoId}`, headers: auth(boss) })
  assert.equal(r.statusCode, 400)
  assert.equal(stored.size, 1)
})

// ------------------------------------------------------------ de quién es cada una

test('LA OTRA IMPORTANTE: nadie toca la publicación de otro, aunque también pueda usar el mercado', async () => {
  const boss = await register(BOSS)
  const jefa = await register(JEFA)
  await withProfile(boss); await withProfile(jefa)
  const draft = (await create(boss)).json().id
  assert.equal((await upload(jefa, draft)).statusCode, 404, 'no le sube fotos')
  assert.equal((await publish(jefa, draft)).statusCode, 404, 'no se la publica')
  const id = await live(boss)
  const pause = await app.inject({ method: 'POST', url: `/api/market/listings/${id}/status`, payload: { status: 'paused' }, headers: auth(jefa) })
  assert.equal(pause.statusCode, 404, 'no se la pausa')
  assert.equal(stored.size, 1)
  assert.deepEqual((await feed(jefa, '?mine=1')), [], '«las mías» no trae las de otro')
})

// ------------------------------------------------------------ el feed y sus filtros

test('los filtros del feed: por colección y por tipo', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  await live(boss, CARD)
  await live(boss, LOT)
  await live(boss, { kind: 'sealed', title: 'Caja cerrada de Leyenda', price: 90000, collection: 'leyenda' })
  assert.equal((await feed(boss)).length, 3)
  assert.deepEqual((await feed(boss, '?collection=leyenda')).map((l) => l.kind).sort(), ['card', 'sealed'])
  assert.deepEqual((await feed(boss, '?kind=lot')).map((l) => l.title), [LOT.title])
  assert.equal((await feed(boss, '?collection=leyenda&kind=sealed')).length, 1)
  assert.equal((await feed(boss, '?kind=cualquiera')).length, 3, 'un filtro que no existe no filtra')
})

test('pausada sale del feed; retomada vuelve; vencida tampoco se muestra; y una vendida no se retoma', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const id = await live(boss)
  const move = (status) => app.inject({ method: 'POST', url: `/api/market/listings/${id}/status`, payload: { status }, headers: auth(boss) })
  assert.equal((await move('paused')).statusCode, 200)
  assert.equal((await feed(boss)).length, 0)
  assert.equal((await move('approved')).statusCode, 200)
  assert.equal((await feed(boss)).length, 1)

  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [id])
  assert.equal((await feed(boss)).length, 0, 'vencida no se muestra')
  assert.equal((await feed(boss, '?mine=1'))[0].expired, true, 'y su dueño ve que venció')

  assert.equal((await move('sold')).statusCode, 200)
  assert.equal((await move('approved')).statusCode, 400, 'una vendida no se retoma')
  assert.equal((await move('lo-que-sea')).statusCode, 400)
})

test('borrarla se lleva sus fotos del almacén', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const id = await live(boss)
  const r = await app.inject({ method: 'DELETE', url: `/api/market/listings/${id}`, headers: auth(boss) })
  assert.equal(r.statusCode, 200)
  assert.equal(stored.size, 0)
  assert.equal((await feed(boss, '?mine=1')).length, 0)
})

test(`hay un techo de ${MAX_OPEN_LISTINGS} publicaciones abiertas por cuenta`, async () => {
  const boss = await register(BOSS)
  const [[{ id: userId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [BOSS])
  const { data } = validateListing(LOT)
  for (let i = 0; i < MAX_OPEN_LISTINGS; i++) assert.ok((await createListing(pool, userId, data)).id)
  const r = await create(boss, LOT)
  assert.equal(r.statusCode, 400)
  assert.match(r.json().error, /abiertas a la vez/)
})

// ------------------------------------------------------------ la revisión a mano

test('la de quien NO es admin sale a revisión, no al feed, y la aprueba o la rechaza el admin', async () => {
  /* Con las funciones, para armar dos pendientes sin subir fotos de verdad. El camino por
     HTTP está en «LA IMPORTANTE», arriba. */
  const boss = await register(BOSS)
  const ana = await register(ANA)
  await withProfile(ana)
  const [[{ id: anaId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [ANA])
  const store = { put: async () => {}, remove: async () => {}, urlOf: (k) => k }
  const make = async () => {
    const { id } = await createListing(pool, anaId, validateListing(LOT).data)
    await pool.query('INSERT INTO listing_photo (listing_id, object_key, bytes) VALUES (?, ?, ?)', [id, `p/${id}/x.jpg`, 10])
    assert.equal((await publishListing(pool, anaId, id)).status, 'pending')
    return id
  }
  const first = await make()
  const second = await make()
  assert.equal((await feed(boss)).length, 0, 'en revisión no se ve')

  const pending = (await app.inject({ method: 'GET', url: '/api/admin/market/pending', headers: auth(boss) })).json().listings
  assert.deepEqual(pending.map((l) => l.id), [first, second], 'la que espera hace más, primero')
  assert.equal(pending[0].seller.account, ANA, 'al admin sí le viaja la cuenta: la necesita para moderar')
  assert.equal(pending[0].seller.whatsapp, '5493516710050', 'y el WhatsApp: revisa la publicación tal como va a salir')

  const ok = await app.inject({ method: 'POST', url: `/api/admin/market/listings/${first}/approve`, headers: auth(boss) })
  assert.equal(ok.statusCode, 200)
  assert.deepEqual(ok.json().listings.map((l) => l.id), [second])
  assert.deepEqual((await feed(boss)).map((l) => l.id), [first])

  const no = await app.inject({ method: 'POST', url: `/api/admin/market/listings/${second}/reject`, headers: auth(boss) })
  assert.equal(no.statusCode, 200)
  assert.equal((await feed(boss)).length, 1, 'la rechazada no aparece')
  const again = await app.inject({ method: 'POST', url: `/api/admin/market/listings/${first}/approve`, headers: auth(boss) })
  assert.equal(again.statusCode, 404, 'lo que ya no espera revisión no se modera dos veces')
  assert.equal(await moderateListing(pool, 'x', true), false)
  assert.equal((await listPendingListings(pool, store, 0)).length, 0)
  assert.equal((await listListings(pool, store, { viewerId: anaId, mine: true })).map((l) => l.status).sort().join(), 'approved,rejected')
})

test('el admin puede borrar la publicación de cualquiera: es su herramienta de moderación', async () => {
  const boss = await register(BOSS)
  const jefa = await register(JEFA)
  await withProfile(jefa)
  const id = await live(jefa)
  const r = await app.inject({ method: 'DELETE', url: `/api/market/listings/${id}`, headers: auth(boss) })
  assert.equal(r.statusCode, 200)
  assert.equal((await feed(boss)).length, 0)
  assert.equal(stored.size, 0)
})

// ------------------------------------------------------------ el almacén de verdad, sin red

test('el almacén firma cada pedido, y un rechazo de R2 es un error (salvo borrar lo que no está)', async () => {
  const calls = []
  let status = 200
  const store = createPhotoStore(
    { endpoint: 'https://cuenta.r2.test', bucket: 'fotos', key: 'CLAVE', secret: 'SECRETO', publicUrl: 'https://fotos.test' },
    { fetchImpl: async (url, init) => { calls.push({ url, ...init }); return { ok: status < 300, status } }, now: () => new Date('2026-12-02T17:00:00Z') }
  )
  await store.put('p/7/abc def.jpg', JPEG, 'image/jpeg')
  const put = calls[0]
  assert.equal(put.url, 'https://cuenta.r2.test/fotos/p/7/abc%20def.jpg')
  assert.equal(put.method, 'PUT')
  assert.equal(put.headers['x-amz-date'], '20261202T170000Z')
  assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=CLAVE\/20261202\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
  assert.equal(put.headers['content-type'], 'image/jpeg')
  assert.equal(store.urlOf('p/7/a.jpg'), 'https://fotos.test/p/7/a.jpg')

  status = 403
  await assert.rejects(store.put('p/7/b.jpg', JPEG, 'image/jpeg'), /rechazó la subida/)
  await assert.rejects(store.remove('p/7/b.jpg'), /rechazó el borrado/)
  status = 404
  await store.remove('p/7/b.jpg') // borrar lo que ya no está no es un error
  assert.equal(createPhotoStore(null), null, 'sin configuración no hay almacén')
})

/* EL TECHO DEL BUCKET (2026-12-02): las fotos no pueden pasar de lo que entra gratis. Se cuenta
   lo que hay GUARDADO, de todas las cuentas, y se mira antes de subir. El techo de verdad son
   8 GB; acá se inyecta uno chico para no tener que subirlos. */
const memoryStore = () => ({
  put: async (key, buffer, type) => { stored.set(key, { buffer, type }) },
  remove: async (key) => { stored.delete(key) },
  urlOf: (key) => `https://fotos.test/${key}`,
})

test('EL TECHO: con el espacio lleno la subida se rechaza, y la foto no llega al almacén', async () => {
  const token = await register(BOSS)
  const id = (await create(token)).json().id
  assert.equal((await upload(token, id)).statusCode, 200)
  const [[{ id: userId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [BOSS])
  assert.equal(await storageUsed(pool), JPEG.length)

  /* Por un byte no entra. */
  const full = await addPhoto(pool, memoryStore(), userId, id, JPEG, { storageLimit: JPEG.length * 2 - 1 })
  assert.equal(full.status, 507)
  assert.equal(full.code, 'storage')
  assert.match(full.error, /no se pueden subir más fotos/)
  assert.equal(stored.size, 1, 'la foto rechazada no puede haber llegado al almacén')
  assert.equal(await storageUsed(pool), JPEG.length, 'ni quedar anotada')

  /* Justo en el techo, sí: el techo es lo que ENTRA, no lo primero que queda afuera. */
  const fits = await addPhoto(pool, memoryStore(), userId, id, JPEG, { storageLimit: JPEG.length * 2 })
  assert.ok(fits.photo, JSON.stringify(fits))
  assert.equal(await storageUsed(pool), JPEG.length * 2)
})

test('el techo cuenta las fotos de TODAS las cuentas, y borrar una publicación devuelve su lugar', async () => {
  const boss = await register(BOSS)
  const jefa = await register(JEFA)
  const hers = (await create(jefa)).json().id
  assert.equal((await upload(jefa, hers)).statusCode, 200)
  assert.equal((await upload(jefa, hers)).statusCode, 200)
  const mine = (await create(boss)).json().id
  const [[{ id: bossId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [BOSS])
  /* Él no subió nada todavía, pero el lugar ya lo ocupó otra cuenta. */
  const limit = JPEG.length * 2 + 10
  assert.equal((await addPhoto(pool, memoryStore(), bossId, mine, JPEG, { storageLimit: limit })).code, 'storage')
  /* Ella borra la suya: se van las filas con sus bytes, y ahora entra. */
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/market/listings/${hers}`, headers: auth(jefa) })).statusCode, 200)
  assert.equal(await storageUsed(pool), 0)
  assert.ok((await addPhoto(pool, memoryStore(), bossId, mine, JPEG, { storageLimit: limit })).photo)
})

test('cuánto llevan ocupado las fotos viaja en la salud, sólo para el admin', async () => {
  const token = await register(BOSS)
  const id = (await create(token)).json().id
  await upload(token, id)
  await upload(token, id)
  const me = (await app.inject({ url: '/api/yo', headers: auth(token) })).json()
  assert.deepEqual(me.salud.fotos.valor, { bytes: JPEG.length * 2, tope: STORAGE_LIMIT_BYTES, subidas: 2, topeSubidas: UPLOADS_PER_DAY })
  /* Ocho gigas: por debajo de los diez que entran gratis, con margen. */
  assert.equal(STORAGE_LIMIT_BYTES, 8 * 1024 ** 3)
  const ana = await register(ANA)
  assert.equal((await app.inject({ url: '/api/yo', headers: auth(ana) })).json().salud, undefined)
})

/* LOS TOPES DE SUBIDAS POR DÍA (2026-12-02): lo que cuida las OPERACIONES del bucket. Un bot que
   sube y borra en loop no llena nada, pero cada subida se paga. Se cuenta el intento, y la foto
   borrada sigue contando. Los topes de verdad son 40 por cuenta y 3000 entre todas. */
test('EL TOPE POR CUENTA: pasado el cupo del día no sube más, aunque haya borrado las anteriores', async () => {
  const token = await register(BOSS)
  const [[{ id: userId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [BOSS])
  const id = (await create(token)).json().id
  const limits = { perAccount: 3, perDay: 100 }
  const first = await addPhoto(pool, memoryStore(), userId, id, JPEG, limits)
  assert.ok(first.photo)
  assert.ok((await addPhoto(pool, memoryStore(), userId, id, JPEG, limits)).photo)
  /* Borra una: devuelve el LUGAR, no el cupo. Si lo devolviera, subir y borrar no tendría techo. */
  const gone = await app.inject({ method: 'DELETE', url: `/api/market/listings/${id}/photos/${first.photo.id}`, headers: auth(token) })
  assert.equal(gone.statusCode, 200)
  assert.ok((await addPhoto(pool, memoryStore(), userId, id, JPEG, limits)).photo, 'la tercera del día entra')
  const over = await addPhoto(pool, memoryStore(), userId, id, JPEG, limits)
  assert.equal(over.status, 429)
  assert.equal(over.code, 'uploads')
  assert.equal(stored.size, 2, 'la que pasó el cupo no llegó al almacén')
  assert.equal(await uploadsToday(pool), 3, 'ni se anotó')

  /* Otra cuenta tiene su propio cupo. */
  const jefa = await register(JEFA)
  const [[{ id: jefaId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [JEFA])
  const hers = (await create(jefa)).json().id
  assert.ok((await addPhoto(pool, memoryStore(), jefaId, hers, JPEG, limits)).photo)
})

test('EL TOPE DEL DÍA: entre todas las cuentas tampoco se pasa, y ayer no cuenta', async () => {
  const boss = await register(BOSS)
  const jefa = await register(JEFA)
  const [[{ id: bossId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [BOSS])
  const [[{ id: jefaId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [JEFA])
  const mine = (await create(boss)).json().id
  const hers = (await create(jefa)).json().id
  const limits = { perAccount: 10, perDay: 3 }
  assert.ok((await addPhoto(pool, memoryStore(), bossId, mine, JPEG, limits)).photo)
  assert.ok((await addPhoto(pool, memoryStore(), bossId, mine, JPEG, limits)).photo)
  assert.ok((await addPhoto(pool, memoryStore(), jefaId, hers, JPEG, limits)).photo)
  /* A ella le quedaba cupo propio, pero el del día se terminó. */
  const over = await addPhoto(pool, memoryStore(), jefaId, hers, JPEG, limits)
  assert.equal(over.status, 429)
  assert.equal(over.code, 'uploads-day')
  /* Lo de ayer es de ayer. */
  await pool.query('UPDATE photo_upload SET day = day - INTERVAL 1 DAY')
  assert.equal(await uploadsToday(pool), 0)
  assert.ok((await addPhoto(pool, memoryStore(), jefaId, hers, JPEG, limits)).photo)
})

test('una foto que igual se iba a rechazar no le gasta el cupo a nadie, y por la ruta se cuenta', async () => {
  const token = await register(BOSS)
  const id = (await create(token)).json().id
  assert.equal((await upload(token, id, NOT_AN_IMAGE)).statusCode, 400)
  assert.equal(await uploadsToday(pool), 0)
  assert.equal((await upload(token, id)).statusCode, 200)
  assert.equal(await uploadsToday(pool), 1)
  /* Los topes de verdad: holgados para una persona, y el del día muy por debajo del millón
     de operaciones por mes que entra gratis (3000 × 31 = 93.000). */
  assert.equal(UPLOADS_PER_ACCOUNT_PER_DAY, 40)
  assert.equal(UPLOADS_PER_DAY, 3000)
})

/* LOS TOPES TIENEN QUE AGUANTAR UNA RÁFAGA (2026-12-02, de la revisión de costos). Estaban
   escritos como «leo cuánto va, y si hay lugar anoto una más»: treinta subidas mandadas A LA VEZ
   leían todas el mismo número y pasaban todas. O sea que el tope del día —lo que cuida las
   operaciones que se pagan— se salteaba con un script que no espera la respuesta. */
const countingStore = () => {
  const store = { puts: 0, ...memoryStore() }
  const put = store.put
  store.put = async (...args) => { store.puts++; return put(...args) }
  return store
}

test('UNA RÁFAGA NO SALTEA EL TOPE POR CUENTA: treinta subidas a la vez gastan su cupo, no treinta', async () => {
  const token = await register(BOSS)
  const userId = await idOf(BOSS)
  const drafts = []
  for (let i = 0; i < 10; i++) drafts.push((await create(token, { ...LOT, title: `Lote ${i}` })).json().id)
  const store = countingStore()
  const limits = { perAccount: 5, perDay: 1000 }
  /* Tres por borrador, para que el techo de cuatro fotos por publicación no sea el que frena. */
  const results = await Promise.all(drafts.flatMap((id) => [1, 2, 3].map(() => addPhoto(pool, store, userId, id, JPEG, limits))))
  assert.equal(store.puts, 5, 'al bucket llegan cinco, que es el cupo: cada una de más es una operación que se paga')
  assert.equal(results.filter((r) => r.photo).length, 5)
  assert.equal(results.filter((r) => r.code === 'uploads').length, 25)
  assert.equal(await uploadsToday(pool), 5, 'y las rechazadas no quedan anotadas')
})

test('UNA RÁFAGA TAMPOCO SALTEA EL TOPE DEL DÍA, aunque venga de varias cuentas', async () => {
  const store = countingStore()
  const limits = { perAccount: 100, perDay: 4 }
  const jobs = []
  for (const user of [BOSS, JEFA, ANA]) {
    const token = await register(user)
    const userId = await idOf(user)
    for (let i = 0; i < 2; i++) {
      const id = (await create(token, { ...LOT, title: `Lote ${i}` })).json().id
      for (let k = 0; k < 3; k++) jobs.push(() => addPhoto(pool, store, userId, id, JPEG, limits))
    }
  }
  const results = await Promise.all(jobs.map((job) => job()))
  assert.ok(store.puts <= 4, `al bucket llegaron ${store.puts}: el tope del día son 4`)
  assert.equal(results.filter((r) => r.photo).length, store.puts)
  assert.ok(results.filter((r) => !r.photo).every((r) => r.code === 'uploads-day'))
  /* Las que se rechazaron no quedan contadas: si quedaran, un script podría gastarle el cupo
     del día a todos con pedidos que ni llegan al bucket. */
  assert.equal(await uploadsToday(pool), store.puts)
  /* Y lo que la ráfaga haya dejado sin usar sigue disponible, de a una, hasta el tope justo. */
  const bossId = await idOf(BOSS)
  const again = (await app.inject({ method: 'POST', url: '/api/sesion', payload: { usuario: BOSS, clave: 'kamehameha' }, headers: freshIp() })).json().token
  /* Dos borradores nuevos: uno para lo que falte y otro para la que ya no entra, así el que
     frena es el tope del día y no el de cuatro fotos por publicación. */
  const spare = (await create(again, { ...LOT, title: 'Uno más' })).json().id
  const last = (await create(again, { ...LOT, title: 'El último' })).json().id
  for (let i = store.puts; i < 4; i++) assert.ok((await addPhoto(pool, store, bossId, spare, JPEG, limits)).photo, `la ${i + 1} del día entra`)
  assert.equal((await addPhoto(pool, store, bossId, last, JPEG, limits)).code, 'uploads-day')
  assert.equal(store.puts, 4)
  assert.equal(await uploadsToday(pool), 4)
})

/* UNA FOTO QUE SUBIÓ Y NO SE PUDO ANOTAR NO PUEDE QUEDAR EN EL BUCKET. Si la publicación se
   borra justo mientras la foto viaja, la fila no entra (ya no hay de qué colgarla) y el archivo
   quedaba arriba para siempre, sin fila: ocupando lugar que el techo de 8 GB no cuenta. */
test('si la publicación desaparece mientras la foto sube, la foto no queda suelta en el bucket', async () => {
  const token = await register(BOSS)
  const userId = await idOf(BOSS)
  const id = (await create(token)).json().id
  const store = countingStore()
  const put = store.put
  /* El bucket tarda, y en el medio la publicación se borra (otra pestaña, otro pedido). */
  store.put = async (...args) => { await put(...args); await pool.query('DELETE FROM listing WHERE id = ?', [id]) }
  const result = await addPhoto(pool, store, userId, id, JPEG)
  assert.equal(result.status, 404, JSON.stringify(result))
  assert.equal(stored.size, 0, 'el archivo se sacó del bucket')
  assert.equal(await storageUsed(pool), 0)
})

/* LO QUE SE VE AL COMPARTIR: público, sin sesión, y sólo de lo que ya está publicado. */
test('compartir: de una publicada viajan el título, el precio y la portada, y NADA del vendedor', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const id = await live(boss)
  const r = await app.inject({ method: 'GET', url: `/api/market/share/${id}` })
  assert.equal(r.statusCode, 200)
  const shared = r.json()
  assert.deepEqual(Object.keys(shared).sort(), ['cover', 'id', 'kind', 'negotiable', 'price', 'sold', 'title'])
  assert.equal(shared.sold, false)
  assert.equal(shared.title, CARD.title)
  assert.equal(shared.price, CARD.price)
  assert.equal(shared.negotiable, true)
  assert.match(shared.cover, /^https:\/\/fotos\.test\/p\/\d+\/[0-9a-f]{16}\.jpg$/)
  assert.ok(!/Gabriel|Rivarola|Córdoba|549351|ejemplo\.com/.test(r.body), 'ni el nombre, ni la provincia, ni el WhatsApp, ni la cuenta')
})

test('compartir: lo que no está a la vista contesta el 404 de siempre', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const missing = (await app.inject({ method: 'GET', url: '/api/no-existe' })).json()
  const draft = (await create(boss)).json().id
  const id = await live(boss)
  const share = (which) => app.inject({ method: 'GET', url: `/api/market/share/${which}` })
  const gone = async (which, why) => { const r = await share(which); assert.equal(r.statusCode, 404, why); assert.deepEqual(r.json(), missing, why) }
  await gone(draft, 'un borrador')
  await gone(999999, 'una que no existe')
  await gone('abc', 'algo que no es un número')
  const move = (status) => app.inject({ method: 'POST', url: `/api/market/listings/${id}/status`, payload: { status }, headers: auth(boss) })
  await move('paused')
  await gone(id, 'una pausada')
  await move('approved')
  assert.equal((await share(id)).statusCode, 200)
  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [id])
  await gone(id, 'una vencida')
  /* Y una en revisión, que es la de cualquiera que no sea admin. */
  const ana = await register(ANA)
  await withProfile(ana)
  const hers = (await create(ana)).json().id
  await upload(ana, hers)
  await publish(ana, hers)
  await gone(hers, 'una en revisión')
  assert.equal(await shareOf(pool, null, hers), null)
})

/* UNA SOLA, POR SU NÚMERO: a donde llega quien abre un enlace compartido. */
test('una publicación por su número: la ve quien la vería en las listas, y nadie más', async () => {
  const boss = await register(BOSS)
  const ana = await register(ANA)
  const lucas = await register('lucas@ejemplo.com')
  await withProfile(ana)
  const one = (token, id) => app.inject({ method: 'GET', url: `/api/market/listings/${id}`, headers: auth(token) })
  const missing = (await app.inject({ method: 'GET', url: '/api/no-existe', headers: auth(lucas) })).json()

  /* En revisión: la ve su dueña, y el admin —con la cuenta, que es lo que necesita—. */
  const id = (await create(ana)).json().id
  await upload(ana, id)
  await publish(ana, id)
  assert.equal((await one(ana, id)).json().listing.mine, true)
  const forAdmin = (await one(boss, id)).json().listing
  assert.equal(forAdmin.status, 'pending')
  assert.equal(forAdmin.seller.account, ANA)
  const hidden = await one(lucas, id)
  assert.equal(hidden.statusCode, 404, 'a un tercero, una en revisión no se le muestra')
  assert.deepEqual(hidden.json(), missing)

  /* Publicada: la ve cualquiera con sesión, sin la cuenta de quien publica. */
  await app.inject({ method: 'POST', url: `/api/admin/market/listings/${id}/approve`, headers: auth(boss) })
  const open = (await one(lucas, id)).json().listing
  assert.equal(open.title, CARD.title)
  assert.equal(open.mine, false)
  assert.equal(open.seller.account, undefined)
  assert.equal(open.seller.whatsapp, '5493516710050', 'con sesión, el WhatsApp llega: es lo que hace que entrar sirva')
  assert.equal(open.photos.length, 1)

  /* Vencida: otra vez sólo su dueña (y el admin). */
  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [id])
  assert.equal((await one(lucas, id)).statusCode, 404)
  assert.equal((await one(ana, id)).json().listing.expired, true)

  assert.equal((await one(lucas, 999999)).statusCode, 404)
  assert.equal((await one(lucas, 'abc')).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/listings/${id}` })).statusCode, 401, 'sin sesión, nada')
})

// ------------------------------------------------------------ mirar sin sesión

/* Angel: «me gustaría que el market se pueda ver sin iniciar sesión, no te deja hacer nada más
   que compartir». Público quiere decir que lo lee cualquiera, también un script: por eso lo que
   se prueba es QUÉ NO VIAJA —el WhatsApp, la cuenta, lo que no está publicado— y se busca en el
   cuerpo entero de la respuesta, no sólo en el campo donde uno lo esperaría. */
const PRIVATE = /549351|ejemplo\.com|Rivarola/
const publicFeed = async (query = '', headers = {}) => {
  const r = await app.inject({ method: 'GET', url: `/api/market/public/listings${query}`, headers })
  assert.equal(r.statusCode, 200, r.body)
  return r
}

test('SIN SESIÓN SE PUEDE MIRAR: el feed público trae lo publicado, sin el WhatsApp ni la cuenta de nadie', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const id = await live(boss)
  await create(boss, LOT) // un borrador
  const ana = await register(ANA)
  await withProfile(ana)
  const hers = (await create(ana, LOT)).json().id
  await upload(ana, hers)
  await publish(ana, hers) // en revisión

  const r = await publicFeed()
  const { listings } = r.json()
  assert.deepEqual(listings.map((l) => l.id), [id], 'ni el borrador ni la que espera revisión')
  const [listing] = listings
  assert.equal(listing.title, CARD.title)
  assert.equal(listing.description, CARD.description)
  assert.equal(listing.price, CARD.price)
  assert.equal(listing.mine, false)
  assert.match(listing.photos[0].url, /^https:\/\/fotos\.test\/p\/\d+\/[0-9a-f]{16}\.jpg$/)
  assert.deepEqual(listing.seller, { id: await idOf(BOSS), name: 'Gabriel', province: 'Córdoba' }, 'su número, el nombre de pila y la provincia, y nada más')
  assert.ok(!PRIVATE.test(r.body), 'ni el WhatsApp, ni la cuenta, ni el apellido, en ningún lugar de la respuesta')

  /* Mande lo que mande quien pregunta, la respuesta es la misma: con el token del dueño no
     vuelve el WhatsApp ni aparece como suya, y `?mine=1` no destapa su borrador. */
  const asOwner = await publicFeed('?mine=1', auth(boss))
  assert.deepEqual(asOwner.json(), r.json())
  /* Y con sesión, por la ruta de la cuenta, el WhatsApp sigue llegando: es lo que hace que entrar sirva. */
  assert.equal((await feed(ana))[0].seller.whatsapp, '5493516710050')
})

test('el feed público filtra igual que el de la cuenta: por colección y por tipo', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  await live(boss, CARD)
  await live(boss, LOT)
  const titles = async (query) => (await publicFeed(query)).json().listings.map((l) => l.title)
  assert.equal((await titles('')).length, 2)
  assert.deepEqual(await titles('?collection=leyenda'), [CARD.title])
  assert.deepEqual(await titles('?kind=lot'), [LOT.title])
  assert.deepEqual(await titles('?collection=leyenda&kind=lot'), [])
})

test('una publicación sin sesión: la publicada se ve sin el WhatsApp, y todo lo demás es el 404 de siempre', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  const missing = (await app.inject({ method: 'GET', url: '/api/no-existe' })).json()
  const one = (which, headers = {}) => app.inject({ method: 'GET', url: `/api/market/public/listings/${which}`, headers })
  const gone = async (which, why, headers) => {
    const r = await one(which, headers)
    assert.equal(r.statusCode, 404, why)
    assert.deepEqual(r.json(), missing, why)
  }
  const draft = (await create(boss)).json().id
  const id = await live(boss)

  const r = await one(id)
  assert.equal(r.statusCode, 200, r.body)
  const { listing } = r.json()
  assert.equal(listing.id, id)
  assert.equal(listing.mine, false)
  assert.deepEqual(listing.seller, { id: await idOf(BOSS), name: 'Gabriel', province: 'Córdoba' })
  assert.ok(!PRIVATE.test(r.body))
  /* Por esta puerta el dueño y el admin son uno más: ni su borrador, ni la cuenta de quien publica. */
  assert.deepEqual((await one(id, auth(boss))).json(), r.json())
  await gone(draft, 'un borrador, ni para su dueño', auth(boss))
  await gone(draft, 'un borrador')
  await gone(999999, 'una que no existe')
  await gone('abc', 'algo que no es un número')

  const move = (status) => app.inject({ method: 'POST', url: `/api/market/listings/${id}/status`, payload: { status }, headers: auth(boss) })
  await move('paused')
  await gone(id, 'una pausada')
  await move('approved')
  assert.equal((await one(id)).statusCode, 200)
  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [id])
  await gone(id, 'una vencida')
  assert.deepEqual((await publicFeed()).json().listings, [], 'y tampoco está en el feed')

  /* Una en revisión, que es la de cualquiera que no sea admin: ni por la ruta ni por la función. */
  const ana = await register(ANA)
  await withProfile(ana)
  const hers = (await create(ana)).json().id
  await upload(ana, hers)
  await publish(ana, hers)
  await gone(hers, 'una en revisión')
  await gone(hers, 'una en revisión, ni para el admin por esta puerta', auth(boss))
  assert.equal(await findPublicListing(pool, null, hers), null)
  assert.deepEqual(await listPublicListings(pool, null), [])
})

// ------------------------------------------------------------ lo vendido sigue a la vista

/* Angel (2026-12-10): «cuando marco algo como vendido no quiero que deje de mostrarse, sólo que
   se agregue un chip que diga vendido sobre la miniatura». Una vendida sigue donde estaba —el
   feed, el catálogo de su vendedor, su propia dirección, con sesión y sin ella— y viaja con su
   estado, que es lo que dibuja el cartel. Y no vence: el plazo de 30 días es de lo que está en
   venta. Lo que NO puede pasar de rebote: que con eso se destape una pausada, un borrador o el
   WhatsApp de alguien. */
test('VENDIDA SIGUE A LA VISTA: en el feed, en el catálogo, por su número y sin sesión, con su estado; y no vence', async () => {
  const boss = await register(BOSS)
  const ana = await register(ANA)
  await withProfile(boss)
  const id = await live(boss)
  const other = await live(boss, LOT)
  const move = (which, status) => app.inject({ method: 'POST', url: `/api/market/listings/${which}/status`, payload: { status }, headers: auth(boss) })
  const pairs = (listings) => listings.map((l) => [l.id, l.status]).sort((a, b) => a[0] - b[0])
  assert.equal((await move(id, 'sold')).statusCode, 200)

  /* En el feed de otra cuenta están las dos, y la vendida dice que lo está. */
  assert.deepEqual(pairs(await feed(ana)), [[id, 'sold'], [other, 'approved']])
  /* En el catálogo de su vendedor, y con los filtros de siempre. */
  assert.deepEqual(pairs(await feed(ana, `?seller=${await idOf(BOSS)}`)), [[id, 'sold'], [other, 'approved']])
  assert.deepEqual(pairs(await feed(ana, '?collection=leyenda')), [[id, 'sold']])
  /* Por su número, con sesión. */
  const one = await app.inject({ method: 'GET', url: `/api/market/listings/${id}`, headers: auth(ana) })
  assert.equal(one.statusCode, 200)
  assert.equal(one.json().listing.status, 'sold')
  /* Sin sesión: en el feed público y por su número, y sin el WhatsApp ni la cuenta de nadie. */
  const open = await publicFeed()
  assert.deepEqual(pairs(open.json().listings), [[id, 'sold'], [other, 'approved']])
  assert.ok(!PRIVATE.test(open.body))
  const single = await app.inject({ method: 'GET', url: `/api/market/public/listings/${id}` })
  assert.equal(single.statusCode, 200)
  assert.equal(single.json().listing.status, 'sold')
  assert.ok(!PRIVATE.test(single.body))
  /* La tarjeta de compartir sigue saliendo, y dice que se vendió. */
  const shared = await app.inject({ method: 'GET', url: `/api/market/share/${id}` })
  assert.equal(shared.statusCode, 200)
  assert.equal(shared.json().sold, true)
  assert.equal((await shareOf(pool, null, id)).sold, true)

  /* NO VENCE: pasado el plazo, la vendida sigue y la que estaba en venta se va. */
  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE')
  assert.deepEqual(pairs(await feed(ana)), [[id, 'sold']])
  assert.deepEqual(pairs((await publicFeed()).json().listings), [[id, 'sold']])
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/listings/${id}`, headers: auth(ana) })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/public/listings/${id}` })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/share/${id}` })).statusCode, 200)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/public/listings/${other}` })).statusCode, 404, 'la vencida que no se vendió sigue sin verse')
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/share/${other}` })).statusCode, 404)

  /* SÓLO LO VENDIDO: una pausada sigue sin verse, por ninguna de las puertas. */
  const paused = await live(boss, LOT)
  await move(paused, 'paused')
  assert.deepEqual(pairs(await feed(ana)), [[id, 'sold']])
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/listings/${paused}`, headers: auth(ana) })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/public/listings/${paused}` })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/share/${paused}` })).statusCode, 404)
  /* Una pausada que se da por vendida vuelve a la vista, con su cartel: vendida es vendida. */
  assert.equal((await move(paused, 'sold')).statusCode, 200)
  assert.deepEqual(pairs(await feed(ana)), [[id, 'sold'], [paused, 'sold']])
  /* Y no tiene vuelta: ni se retoma ni se pausa. Borrada, se va de todos lados. */
  assert.equal((await move(id, 'approved')).statusCode, 400)
  assert.equal((await move(id, 'paused')).statusCode, 400)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/market/listings/${id}`, headers: auth(boss) })).statusCode, 200)
  assert.deepEqual(pairs(await feed(ana)), [[paused, 'sold']])
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/public/listings/${id}` })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: `/api/market/share/${id}` })).statusCode, 404)
})

// ------------------------------------------------------------ el catálogo de un vendedor

/* Angel: «me gustaría que cada vendedor tenga su propio compartir catálogo». Es el feed con un
   filtro más. Lo que se prueba es lo que NO puede pasar: que traiga lo de otro, que destape lo
   que no está publicado, que un número mal escrito muestre el Mercado entero como si fuera de
   alguien, y que de una cuenta sin nada a la vista se pueda saber algo. */
test('EL CATÁLOGO DE UN VENDEDOR: lo suyo que está a la vista, y nada de nadie más', async () => {
  const boss = await register(BOSS)
  const jefa = await register(JEFA)
  await withProfile(boss)
  await app.inject({ method: 'PUT', url: '/api/profile', headers: auth(jefa),
    payload: { firstName: 'Lucía', middleName: '', lastName: 'Paz', whatsapp: '+54 9 11 5555-1234', province: 'Buenos Aires' } })
  const card = await live(boss, CARD)
  const lot = await live(boss, LOT)
  await create(boss, { ...LOT, title: 'Un borrador que nadie ve' })
  const hers = await live(jefa, { kind: 'sealed', title: 'Caja cerrada de Leyenda', price: 90000, collection: 'leyenda' })
  const [bossId, jefaId] = [await idOf(BOSS), await idOf(JEFA)]

  /* Sin sesión: lo publicado de ESA cuenta, con su número en cada publicación y sin el WhatsApp. */
  const r = await publicFeed(`?seller=${bossId}`)
  const { listings } = r.json()
  assert.deepEqual(listings.map((l) => l.id).sort(), [card, lot].sort(), 'sus dos publicadas: ni su borrador, ni la de la otra cuenta')
  for (const l of listings) assert.deepEqual(l.seller, { id: bossId, name: 'Gabriel', province: 'Córdoba' })
  assert.ok(!PRIVATE.test(r.body) && !/Lucía|Buenos Aires|Caja cerrada/.test(r.body))
  assert.deepEqual((await publicFeed(`?seller=${jefaId}`)).json().listings.map((l) => l.id), [hers])

  /* Con sesión es lo mismo, con el WhatsApp (que es lo que hace que entrar sirva). */
  const withSession = await feed(jefa, `?seller=${bossId}`)
  assert.deepEqual(withSession.map((l) => l.id).sort(), [card, lot].sort())
  assert.equal(withSession[0].seller.whatsapp, '5493516710050')
  assert.equal(withSession[0].mine, false)

  /* Se combina con los otros dos filtros. */
  assert.deepEqual((await publicFeed(`?seller=${bossId}&kind=lot`)).json().listings.map((l) => l.id), [lot])
  assert.deepEqual((await publicFeed(`?seller=${bossId}&collection=leyenda&kind=lot`)).json().listings, [])

  /* «Las mías» las dice el token: pedir las de otro con `mine` no las trae. */
  const mine = await feed(jefa, `?mine=1&seller=${bossId}`)
  assert.deepEqual(mine.map((l) => l.id), [hers])
})

test('el catálogo de quien no tiene nada a la vista viene vacío: no se puede saber ni cómo se llama', async () => {
  const boss = await register(BOSS)
  const ana = await register(ANA)
  await withProfile(boss)
  await withProfile(ana)
  await live(boss)
  /* Ana tiene un borrador y una en revisión: nada publicado. */
  await create(ana, LOT)
  const waiting = (await create(ana)).json().id
  await upload(ana, waiting)
  await publish(ana, waiting)
  const anaId = await idOf(ANA)
  for (const headers of [{}, auth(boss), auth(ana)]) {
    const r = await publicFeed(`?seller=${anaId}`, headers)
    assert.deepEqual(r.json(), { listings: [] })
  }
  assert.deepEqual(await feed(boss, `?seller=${anaId}`), [], 'tampoco con sesión, ni siendo admin')
  /* Una cuenta que no existe contesta igual que una sin publicaciones. */
  assert.deepEqual((await publicFeed('?seller=999999')).json(), { listings: [] })
  /* Vencida o pausada, deja de estar. */
  const bossId = await idOf(BOSS)
  assert.equal((await publicFeed(`?seller=${bossId}`)).json().listings.length, 1)
  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE WHERE usuario_id = ?', [bossId])
  assert.deepEqual((await publicFeed(`?seller=${bossId}`)).json().listings, [])
})

test('un vendedor mal escrito NO muestra el Mercado entero: viene vacío', async () => {
  const boss = await register(BOSS)
  await withProfile(boss)
  await live(boss)
  assert.equal((await publicFeed()).json().listings.length, 1, 'sin filtro, el feed de siempre')
  for (const bad of ['abc', '0', '-1', '1.5', '12abc', '1%20OR%201=1', '12345678901', '1&seller=2'])
    assert.deepEqual((await publicFeed(`?seller=${bad}`)).json().listings, [], bad)
  for (const bad of ['abc', '0', '1%20OR%201=1'])
    assert.deepEqual(await feed(boss, `?seller=${bad}`), [], `con sesión: ${bad}`)
  /* Vacío es no haberlo pedido: el feed entero. */
  assert.equal((await publicFeed('?seller=')).json().listings.length, 1)
  assert.deepEqual(await listPublicListings(pool, null, { seller: 'abc' }), [])
})

// ------------------------------------------------------------ lo que se vende y a alguien le falta

/* «Se vende una carta que te falta» (2026-12-14). El servidor NO sabe qué le falta a nadie —el
   catálogo vive en el front—: lo que manda en /api/yo es QUÉ CARTAS ESTÁN EN VENTA, y el front
   las cruza con la colección. Y guarda, por cuenta, hasta cuándo ya se le avisó. */
const yo = async (token) => (await app.inject({ method: 'GET', url: '/api/yo', headers: auth(token) })).json()
const markSeen = (token, at) => app.inject({ method: 'POST', url: '/api/market/seen', payload: { at }, headers: token ? auth(token) : {} })
/* El reloj es el de la BASE, que es la que compara: el de esta máquina puede estar corrido. */
const dbNow = async () => Number((await pool.query('SELECT UNIX_TIMESTAMP() t'))[0][0].t)

test('/api/yo trae las cartas en venta de los demás: ni las propias, ni lotes, ni vendidas, ni pausadas, ni en revisión', async () => {
  const boss = await register(BOSS)
  const jefa = await register(JEFA)
  const ana = await register(ANA)
  for (const token of [boss, jefa, ana]) await withProfile(token)
  const move = (token, id, status) => app.inject({ method: 'POST', url: `/api/market/listings/${id}/status`, payload: { status }, headers: auth(token) })
  const ofCromeros = (n, more = {}) => ({ ...CARD, cardKey: `exp-1:${n}`, collection: 'cromeros', ...more })

  const onSale = await live(boss, ofCromeros(5, { price: 3000 }))
  await live(boss, LOT)
  const sold = await live(boss, ofCromeros(6))
  assert.equal((await move(boss, sold, 'sold')).statusCode, 200)
  const paused = await live(boss, ofCromeros(7))
  assert.equal((await move(boss, paused, 'paused')).statusCode, 200)
  const fromJefa = await live(jefa)
  /* Ana no es admin: la suya queda esperando revisión, y todavía no está a la vista. */
  const waiting = (await create(ana, ofCromeros(8))).json().id
  await upload(ana, waiting)
  assert.equal((await publish(ana, waiting)).json().status, 'pending')

  const forAna = await yo(ana)
  assert.deepEqual(forAna.marketCards.map((c) => c.id), [fromJefa, onSale], 'lo más nuevo primero')
  const card = forAna.marketCards[1]
  assert.deepEqual(Object.keys(card).sort(), ['at', 'cardKey', 'id', 'price'], 'la carta, el precio y desde cuándo: nada de quién vende')
  assert.equal(card.cardKey, 'exp-1:5')
  assert.equal(card.price, 3000)
  assert.ok(Number.isInteger(card.at) && Math.abs((await dbNow()) - card.at) < 120, `desde cuándo está en venta, en segundos: ${card.at}`)
  assert.equal(forAna.marketSeen, 0, 'una cuenta nueva no vio ningún aviso')

  /* A cada una, sin las suyas. */
  assert.deepEqual((await yo(boss)).marketCards.map((c) => c.id), [fromJefa])
  assert.deepEqual((await yo(jefa)).marketCards.map((c) => c.id), [onSale])
  /* Vencida, deja de estar en venta. */
  await pool.query('UPDATE listing SET expires = NOW() - INTERVAL 1 MINUTE WHERE id = ?', [onSale])
  assert.deepEqual((await yo(ana)).marketCards.map((c) => c.id), [fromJefa])

  /* «DESDE CUÁNDO» ES DESDE QUE SALIÓ A LA VENTA —cuando se aprobó—, no desde que se creó: una
     publicación que esperó un día la revisión es NUEVA para quien la ve hoy, y con la fecha de
     creación no le saltaría el aviso a quien ya vio las de ayer. */
  await pool.query('UPDATE listing SET created = NOW() - INTERVAL 1 DAY, published = NOW() - INTERVAL 1 DAY WHERE id = ?', [waiting])
  assert.equal((await app.inject({ method: 'POST', url: `/api/admin/market/listings/${waiting}/approve`, payload: {}, headers: auth(boss) })).statusCode, 200)
  const approved = (await yo(boss)).marketCards[0]
  assert.equal(approved.id, waiting, 'recién aprobada, es la más nueva')
  assert.ok(Math.abs((await dbNow()) - approved.at) < 120, `cuenta desde la aprobación: ${approved.at}`)
})

test('lo que está en venta sale de la MISMA ventana que el feed: una carta más vieja que las 60 de la lista no cuenta', async () => {
  await register(BOSS)
  const ana = await register(ANA)
  const seller = await idOf(BOSS)
  /* 61 cartas en venta, cada una un minuto más vieja que la anterior. */
  for (let i = 0; i < 61; i++)
    await pool.query(
      `INSERT INTO listing (usuario_id, kind, title, price, collection, card_key, status, published, expires)
       VALUES (?, 'card', ?, ?, 'cromeros', ?, 'approved', NOW() - INTERVAL ? MINUTE, NOW() + INTERVAL 30 DAY)`,
      [seller, `Carta ${i + 1}`, 1000 + i, `exp-1:${i + 1}`, i])
  const shown = (await feed(ana)).map((l) => l.id)
  assert.equal(shown.length, 60)
  assert.deepEqual((await yo(ana)).marketCards.map((c) => c.id), shown, 'las mismas, en el mismo orden')
})

test('«ya me avisaron» es un instante por cuenta: sube y no baja, no acepta el futuro, y pide sesión', async () => {
  const ana = await register(ANA)
  const boss = await register(BOSS)
  const now = await dbNow()
  assert.equal((await markSeen(null, now)).statusCode, 401)
  for (const bad of ['ayer', -5, 0, 1.5, null, undefined])
    assert.equal((await markSeen(ana, bad)).statusCode, 400, `no es un instante: ${String(bad)}`)
  assert.equal((await yo(ana)).marketSeen, 0)

  assert.equal((await markSeen(ana, now - 500)).statusCode, 204)
  assert.equal((await yo(ana)).marketSeen, now - 500)
  assert.equal((await markSeen(ana, now - 900)).statusCode, 204)
  assert.equal((await yo(ana)).marketSeen, now - 500, 'uno más viejo no lo baja')
  /* Mandando un número enorme nadie se da por avisado de lo que todavía no se publicó. */
  assert.equal((await markSeen(ana, now + 10 * 365 * 86400)).statusCode, 204)
  const capped = (await yo(ana)).marketSeen
  assert.ok(capped >= now && capped <= now + 30, `uno futuro queda en «ahora»: ${capped} contra ${now}`)
  assert.equal((await yo(boss)).marketSeen, 0, 'es de cada cuenta')
})
