// Cuánto se usa cada botón: el front junta los toques y los manda de a tandas.
//
// Lo que más importa: que las veces se sumen y las PERSONAS se cuenten una sola vez, que la
// cuenta salga del token y no del cuerpo, que un cuerpo raro no anote nada (ni llene la tabla),
// que contar un toque no sea «usar la app», y que leerlo sea SÓLO del admin y no cuente sus
// propios toques.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createDbPool, prepareSchema } from '../src/db.js'
import { parseUses, pruneUses, MAX_USE_KEYS, MAX_USE_COUNT, MAX_KEYS_PER_DAY, USE_KEEP_DAYS } from '../src/uses.js'
import { clearVisitMarks, todayInArgentina } from '../src/stats.js'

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
  await pool.query('DELETE FROM button_use')
  clearVisitMarks()
})

const freshIp = () => ({ 'cf-connecting-ip': `10.11.0.${++clientSeq}` })
const auth = (t) => ({ authorization: `Bearer ${t}` })
const register = async (user) => {
  const r = await app.inject({ method: 'POST', url: '/api/registro', payload: { usuario: user, clave: 'kamehameha' }, headers: freshIp() })
  assert.equal(r.statusCode, 200, r.body)
  return r.json().token
}
const send = (token, payload) => app.inject({ method: 'POST', url: '/api/uses', payload, headers: token ? auth(token) : {} })
const rows = async () => (await pool.query(
  `SELECT b.k, b.n, u.usuario, DATE_FORMAT(b.day, '%Y-%m-%d') day FROM button_use b JOIN usuario u ON u.id = b.usuario_id ORDER BY b.k, u.usuario, b.day`))[0]
const summary = async (token) => (await app.inject({ method: 'GET', url: '/api/admin/uses', headers: auth(token) }))
const byKey = (period) => Object.fromEntries(period.usos.map(([k, n, people]) => [k, { n, people }]))
/* Mover a otro día lo que una cuenta anotó hoy: la ruta siempre anota en el día de hoy. */
const moveDay = (user, days) => pool.query(
  'UPDATE button_use b JOIN usuario u ON u.id = b.usuario_id SET b.day = b.day - INTERVAL ? DAY WHERE u.usuario = ?', [days, user])

// ------------------------------------------------------------ la forma de lo que llega

test('parseUses acepta un mapa de «zona.botón» a veces, y nada más', () => {
  assert.deepEqual(parseUses({ 'home.export': 2, 'market.listing.share': 1 }), [['home.export', 2], ['market.listing.share', 1]])
  assert.deepEqual(parseUses({ 'album.serie-dorada': 3 }), [['album.serie-dorada', 3]], 'los guiones valen: hay ids de colección que los llevan')
  for (const bad of [null, undefined, 'home.export', 7, [], [['home.export', 1]], true])
    assert.deepEqual(parseUses(bad), [], `${JSON.stringify(bad)} no es una tanda`)
  /* Un nombre mal formado se saltea y los demás valen. */
  const mixed = parseUses({
    'home.export': 1, export: 1, 'Home.Export': 1, 'home..export': 1, '.export': 1, 'home.': 1, 'home export.x': 1,
    'a.b.c.d.e': 1, [`home.${'x'.repeat(40)}`]: 1, "home.x'; DROP TABLE usuario; --": 1, 'home.ñandú': 1, '1home.x': 1,
  })
  assert.deepEqual(mixed, [['home.export', 1]])
  /* Las veces: un entero de 1 para arriba; lo demás se saltea, y lo exagerado se recorta. */
  assert.deepEqual(parseUses({ 'a.b': 0, 'a.c': -3, 'a.d': 1.5, 'a.e': '2', 'a.f': null, 'a.g': Infinity, 'a.h': NaN, 'a.i': 4 }), [['a.i', 4]])
  assert.deepEqual(parseUses({ 'a.b': MAX_USE_COUNT + 1000 }), [['a.b', MAX_USE_COUNT]])
  /* Una tanda con más botones de los que tiene la app no es del front: no se anota nada. */
  const tooMany = Object.fromEntries(Array.from({ length: MAX_USE_KEYS + 1 }, (_, i) => [`zona.boton-${i}`, 1]))
  assert.deepEqual(parseUses(tooMany), [])
  const justRight = Object.fromEntries(Array.from({ length: MAX_USE_KEYS }, (_, i) => [`zona.boton-${i}`, 1]))
  assert.equal(parseUses(justRight).length, MAX_USE_KEYS)
})

// ------------------------------------------------------------ anotar

test('sin sesión no se anota nada', async () => {
  const r = await send(null, { 'home.export': 1 })
  assert.equal(r.statusCode, 401)
  assert.deepEqual(await rows(), [])
})

test('las veces se suman entre tandas, y cada cuenta lleva las suyas', async () => {
  const ana = await register(ANA)
  const beto = await register(BETO)
  assert.equal((await send(ana, { 'home.export': 2, 'home.add-number': 1 })).statusCode, 204)
  assert.equal((await send(ana, { 'home.export': 3 })).statusCode, 204)
  assert.equal((await send(beto, { 'home.export': 1 })).statusCode, 204)
  const today = todayInArgentina()
  assert.deepEqual((await rows()).map((r) => ({ ...r })), [
    { k: 'home.add-number', n: 1, usuario: ANA, day: today },
    { k: 'home.export', n: 5, usuario: ANA, day: today },
    { k: 'home.export', n: 1, usuario: BETO, day: today },
  ])
})

test('LA IMPORTANTE: la cuenta sale del token, no de lo que diga el cuerpo', async () => {
  const ana = await register(ANA)
  await register(BETO)
  const [[{ id: betoId }]] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [BETO])
  await send(ana, { 'home.export': 1, usuario: BETO, usuario_id: betoId, 'usuario.id': betoId })
  const found = await rows()
  assert.ok(found.length >= 1)
  assert.ok(found.every((r) => r.usuario === ANA), 'se anotó algo a nombre de otra cuenta')
})

test('un cuerpo que no es una tanda contesta 204 igual y no anota nada', async () => {
  const ana = await register(ANA)
  for (const payload of [[], [['home.export', 1]], { export: 1 }, { 'home.export': 'muchas' }, { 'home.export': -1 }]) {
    const r = await send(ana, payload)
    assert.equal(r.statusCode, 204, `${JSON.stringify(payload)}: un contador no es un oráculo de qué nombres valen`)
  }
  assert.deepEqual(await rows(), [])
  /* Y una tanda con un nombre malo anota los buenos. */
  await send(ana, { 'home.export': 1, 'NO VALE': 5 })
  assert.deepEqual((await rows()).map((r) => r.k), ['home.export'])
})

test('una cuenta no puede llenar la tabla: tiene un tope de botones distintos por día', async () => {
  const ana = await register(ANA)
  const names = Array.from({ length: MAX_KEYS_PER_DAY + 40 }, (_, i) => `zona.boton-${i}`)
  for (let i = 0; i < names.length; i += MAX_USE_KEYS)
    await send(ana, Object.fromEntries(names.slice(i, i + MAX_USE_KEYS).map((k) => [k, 1])))
  const [[{ distinct }]] = await pool.query('SELECT COUNT(*) `distinct` FROM button_use')
  assert.equal(distinct, MAX_KEYS_PER_DAY, 'se pasó del tope de botones distintos por día')
  /* Los que ya tenía siguen sumando: el tope es de nombres NUEVOS. */
  await send(ana, { 'zona.boton-0': 7, 'zona.otro-mas': 1 })
  const [[first]] = await pool.query("SELECT n FROM button_use WHERE k = 'zona.boton-0'")
  assert.equal(first.n, 8)
  const [[{ other }]] = await pool.query("SELECT COUNT(*) other FROM button_use WHERE k = 'zona.otro-mas'")
  assert.equal(other, 0)
  /* Y el tope es por cuenta: otra cuenta anota lo suyo. */
  const beto = await register(BETO)
  await send(beto, { 'zona.otro-mas': 1 })
  const [[{ betos }]] = await pool.query("SELECT COUNT(*) betos FROM button_use WHERE k = 'zona.otro-mas'")
  assert.equal(betos, 1)
})

test('contar un toque no es «usar la app»: no anota la visita del día', async () => {
  const ana = await register(ANA)
  /* Registrarse ya anota la visita de hoy: se la saca, con su marca en memoria, para arrancar
     de un día sin visita, que es el caso de quien abre la app con la sesión de ayer. */
  await new Promise((resolve) => setTimeout(resolve, 150)) // la visita se anota sin esperarla
  await pool.query('DELETE FROM visita')
  clearVisitMarks()
  await send(ana, { 'home.export': 1 })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const [[{ before }]] =await pool.query('SELECT COUNT(*) `before` FROM visita v JOIN usuario u ON u.id = v.usuario_id WHERE u.usuario = ?', [ANA])
  assert.equal(before, 0, 'mandar una tanda de toques anotó una visita')
  /* El control: un pedido de verdad sí la anota (si no, lo de arriba no prueba nada). */
  await app.inject({ method: 'GET', url: '/api/yo', headers: auth(ana) })
  await new Promise((resolve) => setTimeout(resolve, 150))
  const [[{ after }]] = await pool.query('SELECT COUNT(*) `after` FROM visita v JOIN usuario u ON u.id = v.usuario_id WHERE u.usuario = ?', [ANA])
  assert.equal(after, 1)
})

test('borrar una cuenta se lleva sus toques', async () => {
  const ana = await register(ANA)
  await send(ana, { 'home.export': 1 })
  await pool.query('DELETE FROM usuario WHERE usuario = ?', [ANA])
  assert.deepEqual(await rows(), [])
})

// ------------------------------------------------------------ leerlo

test('leerlo es sólo del admin, con el mismo 404 que una dirección que no existe', async () => {
  const ana = await register(ANA)
  const denied = await summary(ana)
  const missing = await app.inject({ method: 'GET', url: '/api/no-existe', headers: auth(ana) })
  assert.equal(denied.statusCode, 404)
  assert.equal(denied.body, missing.body)
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/uses' })).statusCode, 401)
})

test('el resumen suma las veces y cuenta las personas una sola vez, por período', async () => {
  const boss = await register(ADMIN)
  const ana = await register(ANA)
  const beto = await register(BETO)
  /* Hace tres días: fuera de «hoy» y adentro de «7 días». */
  await send(ana, { 'home.export': 10 })
  await moveDay(ANA, 3)
  /* Hoy. */
  await send(ana, { 'home.export': 2, 'home.add-number': 1 })
  await send(beto, { 'home.export': 1 })
  const r = await summary(boss)
  assert.equal(r.statusCode, 200, r.body)
  const body = r.json()
  assert.deepEqual(Object.keys(body.periodos).sort(), ['hoy', 'mes', 'mesPasado', 'semana'])
  assert.deepEqual(byKey(body.periodos.hoy), { 'home.export': { n: 3, people: 2 }, 'home.add-number': { n: 1, people: 1 } })
  /* En la semana Ana usó «exportar» dos días: son 13 veces y sigue siendo UNA persona. */
  assert.deepEqual(byKey(body.periodos.semana), { 'home.export': { n: 13, people: 2 }, 'home.add-number': { n: 1, people: 1 } })
  /* Del más usado al menos usado. */
  assert.deepEqual(body.periodos.semana.usos.map(([k]) => k), ['home.export', 'home.add-number'])
  assert.equal(body.periodos.hoy.desde, todayInArgentina())
  assert.equal(body.periodos.hoy.hasta, todayInArgentina())
  /* Desde cuándo se cuenta: el primer día que hay algo anotado. */
  const [[{ first }]] = await pool.query("SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') first FROM button_use")
  assert.equal(body.desde, first)
})

test('los toques del admin no cuentan: el resumen es de lo que usan los demás', async () => {
  const boss = await register(ADMIN)
  const ana = await register(ANA)
  await send(boss, { 'panel.users': 40, 'home.export': 9 })
  await send(ana, { 'home.export': 1 })
  const body = (await summary(boss)).json()
  assert.deepEqual(byKey(body.periodos.hoy), { 'home.export': { n: 1, people: 1 } })
  /* Pero se guardan: si mañana deja de ser admin, o se decide mostrarlos, están. */
  assert.equal((await rows()).filter((r) => r.usuario === ADMIN).length, 2)
})

test('sin nada anotado el resumen viene vacío y sin fecha de arranque', async () => {
  const boss = await register(ADMIN)
  const body = (await summary(boss)).json()
  assert.equal(body.desde, null)
  for (const period of Object.values(body.periodos)) assert.deepEqual(period.usos, [])
})

// ------------------------------------------------------------ que no crezca para siempre

test('lo más viejo que lo que el panel puede mostrar se poda', async () => {
  const ana = await register(ANA)
  await send(ana, { 'home.export': 1, 'home.add-number': 1 })
  await pool.query("UPDATE button_use SET day = day - INTERVAL ? DAY WHERE k = 'home.export'", [USE_KEEP_DAYS + 1])
  await pool.query("UPDATE button_use SET day = day - INTERVAL ? DAY WHERE k = 'home.add-number'", [USE_KEEP_DAYS - 1])
  await pruneUses(pool, todayInArgentina())
  assert.deepEqual((await rows()).map((r) => r.k), ['home.add-number'])
  /* El panel mira hasta el mes pasado entero: 62 días como mucho. */
  assert.ok(USE_KEEP_DAYS >= 62, 'se poda algo que el panel todavía puede pedir')
})
