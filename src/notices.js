/* LOS AVISOS: un cartel que Angel le muestra a todos al abrir la app, una sola vez.
 *
 * Lo pidió el 2026-12-02, para anunciar el Mercado: «hacé una lógica para que yo pueda hacer
 * avisos cuando quiera, con un bool de si lo vio o no, para no hacérselo comer a la gente
 * siempre, a menos que yo quiera».
 *
 * CÓMO ESTÁ HECHO, que es lo que hay que sostener:
 *
 *  · HAY UNO ACTIVO A LA VEZ. Publicar uno nuevo apaga el anterior. Dos carteles seguidos al
 *    abrir la app es exactamente «hacérselo comer».
 *  · «LO VIO» ES UN NÚMERO POR CUENTA, NO UNA TABLA: `usuario.notice_seen` guarda el id del
 *    último aviso que cerró. Le toca ver el activo si su id es mayor. Va en la cuenta y no
 *    en el aparato: el que lo cerró en el teléfono no lo vuelve a ver en la compu.
 *  · «MOSTRAR DE NUEVO A TODOS» ES PUBLICARLO OTRA VEZ: una fila nueva con el mismo texto y
 *    un id más alto. No hay que resetearle nada a nadie.
 *  · EL QUE SE REGISTRA DESPUÉS NO LO VE (`usuario.creado <= notice.created`). Los primeros
 *    minutos son donde se decide si alguien se queda, y un cartel sobre algo que pasó antes
 *    de que llegara es ruido justo ahí.
 *
 * El texto es texto: sin HTML ni enlaces. Lo escribe un admin, pero lo lee todo el mundo. */

export const NOTICE_TITLE_MAX = 80
export const NOTICE_BODY_MAX = 600

const clean = (value) => (typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '')

export function validateNotice(input) {
  const title = clean(input?.title).replace(/\s+/g, ' ')
  const body = clean(input?.body)
  if (!title) return { error: 'Al aviso le falta el título.' }
  if (!body) return { error: 'Al aviso le falta el texto.' }
  if (title.length > NOTICE_TITLE_MAX) return { error: `El título no puede pasar de ${NOTICE_TITLE_MAX} letras.` }
  if (body.length > NOTICE_BODY_MAX) return { error: `El texto no puede pasar de ${NOTICE_BODY_MAX} letras.` }
  return { data: { title, body } }
}

/* El aviso que a ESTA cuenta le falta ver, o null. Una sola consulta: el activo más nuevo,
   si es posterior a lo último que cerró y la cuenta ya existía cuando se publicó. */
export async function noticeFor(pool, userId) {
  const [rows] = await pool.query(
    `SELECT n.id, n.title, n.body
       FROM notice n JOIN usuario u ON u.id = ?
      WHERE n.active = 1 AND n.id > u.notice_seen AND u.creado <= n.created
      ORDER BY n.id DESC LIMIT 1`,
    [userId]
  )
  return rows[0] ?? null
}

/* Cerrarlo. `GREATEST` para que cerrar uno viejo no «des-vea» uno más nuevo, y `LEAST`
   contra el id más alto que existe para que nadie se marque como visto un aviso futuro
   mandando un número enorme. */
export async function markNoticeSeen(pool, userId, noticeId) {
  const id = Number(noticeId)
  if (!Number.isInteger(id) || id < 1) return false
  await pool.query(
    `UPDATE usuario
        SET notice_seen = GREATEST(notice_seen, LEAST(?, (SELECT COALESCE(MAX(id), 0) FROM notice)))
      WHERE id = ?`,
    [id, userId]
  )
  return true
}

/* Publicar: apaga los que haya y deja éste como el activo. En transacción, para que nunca
   queden dos activos ni haya un instante sin el que se está publicando. */
export async function publishNotice(pool, { title, body }) {
  const conn = await pool.getConnection()
  try {
    await conn.beginTransaction()
    await conn.query('UPDATE notice SET active = 0 WHERE active = 1')
    const [r] = await conn.query('INSERT INTO notice (title, body) VALUES (?, ?)', [title, body])
    await conn.commit()
    return r.insertId
  } catch (e) {
    await conn.rollback()
    throw e
  } finally {
    conn.release()
  }
}

/* Mostrar de nuevo a todos: el mismo texto, publicado otra vez. Devuelve el id nuevo, o
   null si ese aviso no existe. */
export async function repeatNotice(pool, noticeId) {
  const [rows] = await pool.query('SELECT title, body FROM notice WHERE id = ?', [Number(noticeId) || 0])
  if (!rows.length) return null
  return publishNotice(pool, rows[0])
}

export async function turnOffNotice(pool, noticeId) {
  const [r] = await pool.query('UPDATE notice SET active = 0 WHERE id = ?', [Number(noticeId) || 0])
  return r.affectedRows > 0
}

/* Para el panel: los últimos, con a cuántos les tocaba verlo y cuántos ya lo cerraron.
   «Les tocaba» son las cuentas que existían cuando se publicó, la misma regla de noticeFor. */
export async function listNotices(pool, limit = 10) {
  const [rows] = await pool.query(
    `SELECT n.id, n.title, n.body, n.active,
            DATE_FORMAT(n.created, '%Y-%m-%dT%H:%i:%sZ') created,
            (SELECT COUNT(*) FROM usuario u WHERE u.creado <= n.created) audience,
            (SELECT COUNT(*) FROM usuario u WHERE u.creado <= n.created AND u.notice_seen >= n.id) seen
       FROM notice n ORDER BY n.id DESC LIMIT ?`,
    [limit]
  )
  return rows.map((r) => ({ ...r, active: Number(r.active) === 1, audience: Number(r.audience), seen: Number(r.seen) }))
}
