// EL GRUPO DE WHATSAPP (group.js): a quién ya se invitó y quién ya está adentro.
//
// Lo que más importa: que sea SÓLO del admin, que lo que no viene en el pedido no se toque
// (marcar «está en el grupo» no puede borrar la invitación, ni al revés), que la fecha sea
// la de acá, y que el enlace del grupo salga del entorno y no viaje a nadie más.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createDbPool, prepareSchema } from '../src/db.js'
import { clearVisitMarks, todayInArgentina } from '../src/stats.js'
import { readGroupLink } from '../src/group.js'

const TEST_DB_URL = process.env.DBZ_MYSQL_URL_TEST ?? 'mysql://root:prueba@127.0.0.1:3307/dbz_prueba'
const ADMIN = 'jefa@ejemplo.com'
const ANA = 'ana@ejemplo.com'
const BETO = 'beto@ejemplo.com'
/* Un enlace con la forma de uno de verdad, inventado. */
const LINK = 'https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv'

let pool
let app
let createApp
let clientSeq = 0

before(async () => {
  process.env.DBZ_ADMINS = ADMIN // antes de importar el servidor: se lee al cargarlo
  ;({ createApp } = await import('../src/servidor.js'))
  pool = createDbPool(TEST_DB_URL)
  await prepareSchema(pool)
  app = createApp(pool, pool, { groupLink: LINK })
  await app.ready()
})

after(async () => {
  delete process.env.DBZ_ADMINS
  await app?.close()
  await pool?.end()
})

beforeEach(async () => {
  await pool.query('DELETE FROM usuario')
  clearVisitMarks()
})

const freshIp = () => ({ 'cf-connecting-ip': `10.12.0.${++clientSeq}` })
const auth = (t) => ({ authorization: `Bearer ${t}` })
const register = async (user, on = app) => {
  const r = await on.inject({ method: 'POST', url: '/api/registro', payload: { usuario: user, clave: 'kamehameha' }, headers: freshIp() })
  assert.equal(r.statusCode, 200, r.body)
  return r.json().token
}
const mark = (token, payload) => app.inject({ method: 'POST', url: '/api/admin/group', payload, headers: token ? auth(token) : {} })
const summaryOf = async (token, on = app) => {
  const r = await on.inject({ method: 'GET', url: '/api/admin/resumen', headers: auth(token) })
  assert.equal(r.statusCode, 200, r.body)
  return r.json()
}
const groupOf = async (token, user) => (await summaryOf(token)).gente.find((g) => g.usuario === user).group
/* `member` a secas es palabra reservada en MySQL (MEMBER OF): el alias va con comillas. */
const stored = async (user) => (await pool.query(
  'SELECT group_invited IS NOT NULL `invited`, group_member `member` FROM usuario WHERE usuario = ?', [user]))[0][0]

test('el seguimiento del grupo es sólo del admin: a otro, el mismo 404 de una dirección que no existe', async () => {
  const ana = await register(ANA)
  await register(BETO)
  const r = await mark(ana, { usuario: BETO, invited: true, member: true })
  const missing = await app.inject({ method: 'POST', url: '/api/no-existe', payload: {}, headers: auth(ana) })
  assert.equal(r.statusCode, 404)
  assert.deepEqual(r.json(), missing.json(), 'con otro cuerpo se sabría que la ruta existe')
  assert.equal((await mark(null, { usuario: BETO, invited: true })).statusCode, 401, 'sin sesión, ni se mira')
  assert.deepEqual({ ...(await stored(BETO)) }, { invited: 0, member: 0 }, 'y no anotó nada')
})

test('invitar deja la fecha de hoy en esa cuenta, y la lista de cuentas la trae', async () => {
  const admin = await register(ADMIN)
  await register(ANA)
  await register(BETO)
  const r = await mark(admin, { usuario: ANA, invited: true })
  assert.equal(r.statusCode, 200, r.body)
  assert.deepEqual(r.json(), { usuario: ANA, group: { invited: todayInArgentina(), member: false } })
  assert.deepEqual(await groupOf(admin, ANA), { invited: todayInArgentina(), member: false })
  assert.deepEqual(await groupOf(admin, BETO), { invited: null, member: false }, 'a los demás no los toca')
  assert.deepEqual(await groupOf(admin, ADMIN), { invited: null, member: false })
})

test('la fecha de la invitación es el día de ACÁ, no el del servidor, que corre en UTC', async () => {
  const admin = await register(ADMIN)
  await register(ANA)
  /* La 1:30 UTC del 15 son las 22:30 del 14 en Argentina. */
  await pool.query("UPDATE usuario SET group_invited = '2026-12-15 01:30:00' WHERE usuario = ?", [ANA])
  assert.equal((await groupOf(admin, ANA)).invited, '2026-12-14')
  /* Y volver a invitar a alguien deja la fecha de HOY: es la de la última vez que se le escribió. */
  const again = await mark(admin, { usuario: ANA, invited: true })
  assert.equal(again.json().group.invited, todayInArgentina())
})

test('lo que no viene en el pedido no se toca, y cada marca se saca sola', async () => {
  const admin = await register(ADMIN)
  await register(ANA)
  await register(BETO)
  const today = todayInArgentina()
  await mark(admin, { usuario: ANA, invited: true })
  let r = await mark(admin, { usuario: ANA, member: true })
  assert.deepEqual(r.json().group, { invited: today, member: true }, 'marcar que entró no borra cuándo se la invitó')
  r = await mark(admin, { usuario: ANA, invited: false })
  assert.deepEqual(r.json().group, { invited: null, member: true }, 'sacar la invitación no la saca del grupo')
  r = await mark(admin, { usuario: ANA, member: false })
  assert.deepEqual(r.json().group, { invited: null, member: false })
  r = await mark(admin, { usuario: BETO, invited: true, member: true })
  assert.deepEqual(r.json().group, { invited: today, member: true }, 'las dos juntas también valen')
  assert.deepEqual(await groupOf(admin, ANA), { invited: null, member: false })
  assert.deepEqual(await groupOf(admin, BETO), { invited: today, member: true })
  /* El nombre de la cuenta no distingue mayúsculas (la colación), y se contesta el guardado. */
  r = await mark(admin, { usuario: ANA.toUpperCase(), member: true })
  assert.deepEqual(r.json(), { usuario: ANA, group: { invited: null, member: true } })
})

test('un pedido mal armado contesta por qué y no cambia nada', async () => {
  const admin = await register(ADMIN)
  await register(ANA)
  await mark(admin, { usuario: ANA, invited: true })
  for (const [bad, status] of [
    [{ invited: true }, 400],
    [{ usuario: 7, invited: true }, 400],
    [{ usuario: '', member: true }, 400],
    [{ usuario: ANA }, 400],
    [{ usuario: ANA, invited: 'sí' }, 400],
    [{ usuario: ANA, member: 1 }, 400],
    [{ usuario: ANA, invited: null, member: null }, 400],
    [{ usuario: ANA, invited: false, member: 'no' }, 400],
    [{ usuario: 'nadie@ejemplo.com', member: true }, 404],
    [null, 400],
  ]) {
    const r = await mark(admin, bad)
    assert.equal(r.statusCode, status, `${JSON.stringify(bad)} → ${r.body}`)
    assert.equal(typeof r.json().error, 'string')
  }
  assert.deepEqual(await groupOf(admin, ANA), { invited: todayInArgentina(), member: false })
})

test('el enlace del grupo viaja en el resumen del admin y en ningún otro lado', async () => {
  const admin = await register(ADMIN)
  const ana = await register(ANA)
  assert.equal((await summaryOf(admin)).groupLink, LINK)
  for (const token of [admin, ana]) {
    const me = await app.inject({ method: 'GET', url: '/api/yo', headers: auth(token) })
    assert.ok(!me.body.includes('chat.whatsapp.com'), '/api/yo no lo lleva')
  }
  /* Sin enlace configurado el panel anda igual: viaja `null`, que es lo que le dice al front
     que no ofrezca «Invitar». */
  const bare = createApp(pool, pool, { groupLink: null })
  await bare.ready()
  try {
    assert.equal((await summaryOf(admin, bare)).groupLink, null)
  } finally {
    await bare.close()
  }
})

test('readGroupLink: del entorno sólo se acepta un enlace de invitación de WhatsApp', () => {
  assert.equal(readGroupLink({ DBZ_GRUPO_URL: LINK }), LINK)
  assert.equal(readGroupLink({ DBZ_GRUPO_URL: `  ${LINK}\n` }), LINK, 'con espacios alrededor vale igual')
  for (const bad of [undefined, '', '   ', 'chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv', `http://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv`,
    'https://chat.whatsapp.com/', 'https://chat.whatsapp.com.malo.com/AbCdEfGhIjKlMnOpQrStUv', 'https://wa.me/5493510000000',
    `${LINK}?x=<script>`, `${LINK} y algo más`, `javascript:alert(1)//https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQrStUv`])
    assert.equal(readGroupLink({ DBZ_GRUPO_URL: bad }), null, `${JSON.stringify(bad)} no es un enlace del grupo`)
  assert.equal(readGroupLink({}), null)
})

test('una base de antes gana las dos columnas al arrancar, sin tocar las cuentas que había', async () => {
  await register(ANA)
  await pool.query('ALTER TABLE usuario DROP COLUMN group_invited, DROP COLUMN group_member')
  await prepareSchema(pool)
  const [columns] = await pool.query(
    `SELECT COLUMN_NAME name, IS_NULLABLE nullable, COLUMN_DEFAULT def FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME IN ('group_invited', 'group_member')
      ORDER BY COLUMN_NAME`)
  assert.deepEqual(columns.map((c) => ({ ...c })), [
    { name: 'group_invited', nullable: 'YES', def: null },
    { name: 'group_member', nullable: 'NO', def: '0' },
  ])
  assert.deepEqual({ ...(await stored(ANA)) }, { invited: 0, member: 0 })
  /* Y correrla de nuevo no rompe nada: arranca en cada deploy. */
  await prepareSchema(pool)
  /* Si un arranque se cortó entre las dos, el siguiente completa la que falta, sea cual sea. */
  const names = async () => (await pool.query(
    `SELECT COLUMN_NAME name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuario' AND COLUMN_NAME LIKE 'group\\_%' ORDER BY COLUMN_NAME`))[0].map((c) => c.name)
  for (const missing of ['group_invited', 'group_member']) {
    await pool.query(`ALTER TABLE usuario DROP COLUMN ${missing}`)
    await prepareSchema(pool)
    assert.deepEqual(await names(), ['group_invited', 'group_member'], `faltaba ${missing}`)
  }
  assert.deepEqual({ ...(await stored(ANA)) }, { invited: 0, member: 0 })
})
