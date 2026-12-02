// Los avisos: un cartel que el admin le muestra a todos, una sola vez por cuenta.
//
// Lo que más importa: que cerrarlo sea de la cuenta y no vuelva a salir, que publicar otro
// lo reemplace, que «mostrar de nuevo» vuelva a mostrárselo a quien ya lo había cerrado, que
// quien se registra después no lo vea, y que publicarlos sea SÓLO del admin.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createDbPool, prepareSchema } from '../src/db.js'
import { validateNotice, NOTICE_TITLE_MAX, NOTICE_BODY_MAX } from '../src/notices.js'
import { clearVisitMarks } from '../src/stats.js'

const TEST_DB_URL = process.env.DBZ_MYSQL_URL_TEST ?? 'mysql://root:prueba@127.0.0.1:3307/dbz_prueba'
const ADMIN = 'boss@ejemplo.com'
const ANA = 'ana@ejemplo.com'
const BETO = 'beto@ejemplo.com'

let pool
let app
let clientSeq = 0

before(async () => {
  process.env.DBZ_ADMINS = ADMIN // antes de importar el servidor: se lee al cargarlo
  const { createApp } = await import('../src/servidor.js')
  pool = createDbPool(TEST_DB_URL)
  await prepareSchema(pool)
  app = createApp(pool)
  await app.ready()
})

after(async () => {
  delete process.env.DBZ_ADMINS
  await app?.close()
  await pool?.end()
})

beforeEach(async () => {
  await pool.query('DELETE FROM usuario')
  await pool.query('DELETE FROM notice')
  clearVisitMarks()
})

const freshIp = () => ({ 'cf-connecting-ip': `10.9.0.${++clientSeq}` })
const auth = (t) => ({ authorization: `Bearer ${t}` })
const register = async (user) => {
  const r = await app.inject({ method: 'POST', url: '/api/registro', payload: { usuario: user, clave: 'kamehameha' }, headers: freshIp() })
  assert.equal(r.statusCode, 200, r.body)
  return r.json().token
}
const me = async (token) => (await app.inject({ method: 'GET', url: '/api/yo', headers: auth(token) })).json()
const publish = (token, payload) => app.inject({ method: 'POST', url: '/api/admin/notices', payload, headers: auth(token) })
const NOTICE = { title: 'Se viene el Mercado', body: 'Estamos armando un lugar para publicar cartas.' }
/* El aviso se le muestra a quien ya tenía cuenta CUANDO se publicó. Los DATETIME tienen un
   segundo de resolución, así que en un test «antes» hay que decirlo a mano. */
const madeBefore = (user) => pool.query('UPDATE usuario SET creado = creado - INTERVAL 1 HOUR WHERE usuario = ?', [user])

// ------------------------------------------------------------ la validación

test('un aviso necesita título y texto, y los dos tienen techo', () => {
  assert.match(validateNotice({ body: 'x' }).error, /título/)
  assert.match(validateNotice({ title: 'x' }).error, /texto/)
  assert.match(validateNotice({ title: '   ', body: 'x' }).error, /título/)
  assert.match(validateNotice({ title: 'a'.repeat(NOTICE_TITLE_MAX + 1), body: 'x' }).error, /título/)
  assert.match(validateNotice({ title: 'x', body: 'a'.repeat(NOTICE_BODY_MAX + 1) }).error, /texto/)
  assert.equal(validateNotice({ title: 'a'.repeat(NOTICE_TITLE_MAX), body: 'a'.repeat(NOTICE_BODY_MAX) }).error, undefined)
  assert.match(validateNotice(null).error, /título/)
})

test('recorta lo de afuera y conserva los renglones del texto', () => {
  const { data } = validateNotice({ title: '  Se   viene  ', body: '  uno\r\ndos  ' })
  assert.deepEqual(data, { title: 'Se viene', body: 'uno\ndos' })
})

// ------------------------------------------------------------ verlo y cerrarlo

test('sin ningún aviso publicado, /api/yo no trae ninguno', async () => {
  assert.ok(!('notice' in await me(await register(ANA))))
})

test('el aviso le llega a quien ya tenía cuenta, y al cerrarlo no vuelve a salir', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await madeBefore(ANA)
  assert.equal((await publish(admin, NOTICE)).statusCode, 200)

  const first = await me(ana)
  assert.equal(first.notice.title, NOTICE.title)
  assert.equal(first.notice.body, NOTICE.body)

  const seen = await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: first.notice.id }, headers: auth(ana) })
  assert.equal(seen.statusCode, 204)
  assert.ok(!('notice' in await me(ana)), 'ya lo cerró: no puede volver a salir')
})

test('cerrarlo es de la cuenta: otra sesión de la misma persona tampoco lo ve', async () => {
  const admin = await register(ADMIN)
  const phone = await register(ANA)
  await madeBefore(ANA)
  await publish(admin, NOTICE)
  const login = await app.inject({ method: 'POST', url: '/api/sesion', payload: { usuario: ANA, clave: 'kamehameha' }, headers: freshIp() })
  const laptop = login.json().token

  const { notice } = await me(phone)
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: notice.id }, headers: auth(phone) })
  assert.ok(!('notice' in await me(laptop)))
})

test('que lo cierre uno no se lo cierra a otro', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  const beto = await register(BETO)
  await madeBefore(ANA); await madeBefore(BETO)
  await publish(admin, NOTICE)
  const { notice } = await me(ana)
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: notice.id }, headers: auth(ana) })
  assert.equal((await me(beto)).notice.id, notice.id)
})

test('el que se registra DESPUÉS de publicado no lo ve', async () => {
  const admin = await register(ADMIN)
  await publish(admin, NOTICE)
  await pool.query('UPDATE notice SET created = created - INTERVAL 1 HOUR')
  assert.ok(!('notice' in await me(await register(ANA))))
})

test('publicar otro reemplaza al anterior: hay uno activo a la vez', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await madeBefore(ANA)
  await publish(admin, NOTICE)
  const r = await publish(admin, { title: 'Ya abrió', body: 'El Mercado ya se puede usar.' })
  assert.deepEqual(r.json().notices.map((n) => n.active), [true, false])
  assert.equal((await me(ana)).notice.title, 'Ya abrió')
})

test('«mostrar de nuevo» se lo vuelve a mostrar a quien ya lo había cerrado', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await madeBefore(ANA)
  await publish(admin, NOTICE)
  const { notice } = await me(ana)
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: notice.id }, headers: auth(ana) })

  const again = await app.inject({ method: 'POST', url: `/api/admin/notices/${notice.id}/repeat`, headers: auth(admin) })
  assert.equal(again.statusCode, 200)
  const back = (await me(ana)).notice
  assert.equal(back.title, NOTICE.title)
  assert.ok(back.id > notice.id, 'es una publicación nueva, con otro id')
})

test('apagarlo hace que no le salga a nadie más', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await madeBefore(ANA)
  await publish(admin, NOTICE)
  const { notice } = await me(ana)
  const off = await app.inject({ method: 'POST', url: `/api/admin/notices/${notice.id}/off`, headers: auth(admin) })
  assert.equal(off.statusCode, 200)
  assert.ok(!('notice' in await me(ana)))
})

test('cerrar un aviso viejo no «des-ve» uno más nuevo, y un id inventado no tapa los que vengan', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await madeBefore(ANA)
  await publish(admin, NOTICE)
  const first = (await me(ana)).notice
  await publish(admin, { title: 'Segundo', body: 'Otro.' })
  const second = (await me(ana)).notice
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: second.id }, headers: auth(ana) })
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: first.id }, headers: auth(ana) })
  assert.ok(!('notice' in await me(ana)), 'cerrar el viejo después no reabre el nuevo')

  // Un id enorme se recorta al más alto que existe: el próximo aviso le tiene que salir igual.
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: 999999999 }, headers: auth(ana) })
  await publish(admin, { title: 'Tercero', body: 'Uno más.' })
  assert.equal((await me(ana)).notice.title, 'Tercero')
})

test('cerrar sin decir cuál, o con cualquier cosa, es un 400', async () => {
  const ana = await register(ANA)
  for (const payload of [{}, { id: 'x' }, { id: 0 }, { id: -3 }, { id: 1.5 }]) {
    const r = await app.inject({ method: 'POST', url: '/api/notice/seen', payload, headers: auth(ana) })
    assert.equal(r.statusCode, 400, JSON.stringify(payload))
  }
})

// ------------------------------------------------------------ sólo el admin

test('publicar, repetir, apagar y listar son SÓLO del admin: a otro, el 404 de siempre', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await publish(admin, NOTICE)
  const missing = (await app.inject({ method: 'GET', url: '/api/no-existe', headers: auth(ana) })).json()
  for (const [method, url, payload] of [
    ['GET', '/api/admin/notices'], ['POST', '/api/admin/notices', NOTICE],
    ['POST', '/api/admin/notices/1/repeat'], ['POST', '/api/admin/notices/1/off'],
  ]) {
    const r = await app.inject({ method, url, payload, headers: auth(ana) })
    assert.equal(r.statusCode, 404, `${method} ${url}`)
    assert.deepEqual(r.json(), missing, 'el mismo cuerpo que una dirección que no existe')
  }
  const [[{ n }]] = await pool.query('SELECT COUNT(*) n FROM notice')
  assert.equal(n, 1, 'no se publicó ni se tocó nada')
})

test('un aviso mal armado no se publica', async () => {
  const admin = await register(ADMIN)
  const r = await publish(admin, { title: '', body: 'x' })
  assert.equal(r.statusCode, 400)
  assert.match(r.json().error, /título/)
})

test('el panel dice a cuántos les tocaba verlo y cuántos ya lo cerraron', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  await register(BETO)
  await madeBefore(ADMIN); await madeBefore(ANA); await madeBefore(BETO)
  await publish(admin, NOTICE)
  const { notice } = await me(ana)
  await app.inject({ method: 'POST', url: '/api/notice/seen', payload: { id: notice.id }, headers: auth(ana) })
  const list = (await app.inject({ method: 'GET', url: '/api/admin/notices', headers: auth(admin) })).json().notices
  assert.equal(list[0].audience, 3)
  assert.equal(list[0].seen, 1)
})

// ------------------------------------------------------------ el mercado, en construcción

/* Mientras estuvo en construcción esto era «sólo al admin». Desde el 2026-12-02 el Mercado
   está abierto, en beta: el botón se le enciende a todos. */
test('el mercado se le enciende a cualquier cuenta: está abierto, en beta', async () => {
  assert.equal((await me(await register(ADMIN))).market, true)
  assert.equal((await me(await register(ANA))).market, true)
})

test('si los avisos fallan, la app entra igual', async () => {
  const ana = await register(ANA)
  await pool.query('RENAME TABLE notice TO notice_rota')
  try {
    const r = await app.inject({ method: 'GET', url: '/api/yo', headers: auth(ana) })
    assert.equal(r.statusCode, 200)
    assert.equal(r.json().usuario, ANA)
  } finally {
    await pool.query('RENAME TABLE notice_rota TO notice')
  }
})
