/* CUÁNTO SE USA CADA BOTÓN (2026-12-10).
 *
 * Angel: «¿vos podés poner en cada botón un contador de cuántas veces se usa, para saber cuáles
 * son los más usados y cuáles los menos usados? De manera global, con un patrón de diseño que
 * favorezca el código». El front tiene UN oyente de clicks para toda la app: cada botón declara
 * su nombre con un atributo (`data-use="home.export"`), los toques se juntan en memoria y viajan
 * de a tandas a `POST /api/uses`. Acá se guardan y se resumen.
 *
 * SE GUARDA POR DÍA, BOTÓN Y CUENTA, y no un contador suelto por botón, por dos cosas que el
 * número de veces solo no dice:
 *   · CUÁNTAS PERSONAS lo usan. Un botón con 200 toques de una sola cuenta no es un botón
 *     popular. Es la misma corrección que ya hizo Angel con «Clicks a anotarse»: «si alguien
 *     recarga cuenta dos veces».
 *   · poder dejar AFUERA los toques del admin, que es quien prueba todo y quien mira el panel.
 *
 * EL NOMBRE SE VALIDA POR SU FORMA, NO CONTRA UNA LISTA. La lista de botones vive en el front y
 * crece con cada pantalla: una lista blanca acá obligaría a desplegar el backend antes de cada
 * botón nuevo, y lo que llegara en el medio se perdería sin avisar. Es el mismo criterio que la
 * clave de una carta. Lo que la lista blanca cuidaba en `pulse` —que cualquiera cree filas a
 * voluntad— acá lo cuidan otras tres cosas: la ruta pide SESIÓN (`pulse` no), cada tanda tiene
 * un tope de nombres, y cada cuenta tiene un tope de nombres distintos por día.
 *
 * Lo que una cuenta con ganas todavía puede hacer es inflar las VECES de un botón que existe.
 * Es un contador informativo, y por eso el panel muestra también las personas, que no se
 * inflan desde una sola cuenta. */
import { periodRanges } from './stats.js'

/* Una tanda con más nombres que éstos no la armó el front: en los segundos que junta una tanda
   nadie toca sesenta botones distintos. No se anota nada de ella. */
export const MAX_USE_KEYS = 60
/* Las veces de un botón en una tanda se recortan acá: un número más grande no es una persona
   tocando. */
export const MAX_USE_COUNT = 500
/* Cuántos botones DISTINTOS puede anotar una cuenta en un día. La app tiene bastante menos; es
   el techo de filas que puede crear una cuenta (por los días que se guardan). */
export const MAX_KEYS_PER_DAY = 300
/* El panel mira hasta el mes pasado entero, o sea 62 días como mucho. Lo anterior se poda. */
export const USE_KEEP_DAYS = 100

/* «zona.botón», hasta cuatro tramos, en minúscula: `home.export`, `market.listing.share`,
   `album.serie-dorada`. Tiene que entrar en la columna (40). */
const USE_KEY = /^[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*){1,3}$/
const USE_KEY_MAX = 40

/* Lo que vale de una tanda, como pares [nombre, veces]. Lo que no vale se saltea sin decir
   nada: la ruta contesta lo mismo llegue lo que llegue, que un contador no es un oráculo de
   qué nombres existen. */
export function parseUses(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return []
  const entries = Object.entries(body)
  if (entries.length > MAX_USE_KEYS) return []
  const uses = []
  for (const [key, times] of entries) {
    if (key.length > USE_KEY_MAX || !USE_KEY.test(key)) continue
    if (!Number.isInteger(times) || times < 1) continue
    uses.push([key, Math.min(times, MAX_USE_COUNT)])
  }
  return uses
}

let prunedOn = null // el día de la última poda de este proceso

export async function recordUses(pool, userId, day, uses) {
  if (!uses.length) return
  /* El tope de nombres distintos por día: los que la cuenta ya anotó hoy siguen sumando, y de
     los nuevos entran los que quepan. Leer y después escribir deja pasar alguno de más si
     llegan dos tandas juntas: acá cuida filas y no plata, y se acepta. */
  const [seen] = await pool.query('SELECT k FROM button_use WHERE day = ? AND usuario_id = ?', [day, userId])
  const known = new Set(seen.map((row) => row.k))
  let room = MAX_KEYS_PER_DAY - known.size
  const rows = []
  for (const [key, times] of uses) {
    if (!known.has(key)) {
      if (room <= 0) continue
      room--
    }
    rows.push([day, key, userId, times])
  }
  if (!rows.length) return
  await pool.query(
    `INSERT INTO button_use (day, k, usuario_id, n) VALUES ?
     ON DUPLICATE KEY UPDATE n = LEAST(n + VALUES(n), 4000000000)`,
    [rows]
  )
  /* La poda va con el primer toque de cada día y no en un cron: no hay nada más que instalar,
     y si un día no hay toques tampoco hay nada que podar. No se la espera. */
  if (prunedOn !== day) {
    prunedOn = day
    pruneUses(pool, day).catch(() => { prunedOn = null })
  }
}

export const pruneUses = (pool, today) =>
  pool.query('DELETE FROM button_use WHERE day < DATE_SUB(?, INTERVAL ? DAY)', [today, USE_KEEP_DAYS])

/* El resumen para el panel: por cada período del filtro, cada botón con sus veces y sus
   personas, del más usado al menos usado. LOS QUE NADIE TOCÓ NO ESTÁN ACÁ: la lista de botones
   la tiene el front, que es quien los muestra en cero.
   `skipUsers` son las cuentas que no cuentan (los admins). Sus filas se guardan igual: sólo se
   dejan afuera al leer, así que cambiar de criterio no pierde nada. */
export async function usesSummary(pool, today, skipUsers = []) {
  const skip = skipUsers.length ? 'AND u.usuario NOT IN (?)' : ''
  const periodos = {}
  for (const [name, range] of Object.entries(periodRanges(today))) {
    const [rows] = await pool.query(
      `SELECT b.k, SUM(b.n) total, COUNT(DISTINCT b.usuario_id) people
         FROM button_use b JOIN usuario u ON u.id = b.usuario_id
        WHERE b.day BETWEEN ? AND ? ${skip}
        GROUP BY b.k ORDER BY total DESC, b.k LIMIT 400`,
      skipUsers.length ? [range.from, range.to, skipUsers] : [range.from, range.to]
    )
    periodos[name] = {
      desde: range.from,
      hasta: range.to,
      usos: rows.map((row) => [row.k, Number(row.total), Number(row.people)]), // SUM() llega como texto
    }
  }
  /* Desde cuándo se cuenta: antes de ese día no hay nada anotado, y un cero de antes no quiere
     decir «nadie lo usó». */
  const [[{ since }]] = await pool.query("SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') since FROM button_use")
  return { desde: since ?? null, periodos }
}
