// El Mercado: publicaciones con fotos.
//
// Lo que más importa: que nadie toque la publicación de otro (el id sale del token), que
// mientras está en construcción sólo entren los admins, que no se publique sin foto ni sin
// forma de contacto, que lo que no es una foto no se guarde como foto, y que al feed llegue
// sólo lo aprobado y vigente.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createDbPool, prepareSchema } from '../src/db.js'
import {
  validateListing, createListing, publishListing, moderateListing, listListings, listPendingListings,
  addPhoto, storageUsed, STORAGE_LIMIT_BYTES,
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

test('LA IMPORTANTE: mientras está en construcción, a quien no es admin TODO el mercado le da el 404 de siempre', async () => {
  const boss = await register(BOSS)
  const ana = await register(ANA)
  const id = await (async () => { await withProfile(boss); return live(boss) })()
  const missing = (await app.inject({ method: 'GET', url: '/api/no-existe', headers: auth(ana) })).json()
  for (const [method, url, payload] of [
    ['GET', '/api/market/listings'], ['POST', '/api/market/listings', CARD],
    ['POST', `/api/market/listings/${id}/publish`], ['POST', `/api/market/listings/${id}/status`, { status: 'paused' }],
    ['DELETE', `/api/market/listings/${id}`], ['DELETE', `/api/market/listings/${id}/photos/1`],
    ['GET', '/api/admin/market/pending'], ['POST', `/api/admin/market/listings/${id}/approve`], ['POST', `/api/admin/market/listings/${id}/reject`],
  ]) {
    const r = await app.inject({ method, url, payload, headers: auth(ana) })
    assert.equal(r.statusCode, 404, `${method} ${url}`)
    assert.deepEqual(r.json(), missing, `${method} ${url}: el mismo cuerpo que una dirección que no existe`)
  }
  assert.equal((await upload(ana, id)).statusCode, 404)
  assert.equal((await feed(boss)).length, 1, 'y no le tocó nada a la publicación')
})

test('sin sesión no hay mercado', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/market/listings' })).statusCode, 401)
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
  assert.deepEqual(listing.seller, { name: 'Gabriel', province: 'Córdoba', whatsapp: '5493516710050' })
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

test('pausada o vendida sale del feed; retomada vuelve; y vencida tampoco se muestra', async () => {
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
  /* Por HTTP no se puede llegar acá todavía —al mercado entran sólo admins—, así que se
     prueba con las funciones: es el camino que va a correr el día que se abra. */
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
  assert.deepEqual(me.salud.fotos.valor, { bytes: JPEG.length * 2, tope: STORAGE_LIMIT_BYTES })
  /* Ocho gigas: por debajo de los diez que entran gratis, con margen. */
  assert.equal(STORAGE_LIMIT_BYTES, 8 * 1024 ** 3)
  const ana = await register(ANA)
  assert.equal((await app.inject({ url: '/api/yo', headers: auth(ana) })).json().salud, undefined)
})
