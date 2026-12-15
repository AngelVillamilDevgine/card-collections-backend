/* EL GRUPO DE WHATSAPP (2026-12-15).
 *
 * Angel armó un grupo para los que usan la app y quiere invitar, de a uno y por WhatsApp, a
 * quienes dejaron su número en «Mi perfil», sin escribirle dos veces a nadie: «necesito darle
 * un seguimiento a los usuarios que han colocado sus datos para saber si están en el grupo».
 *
 * Son dos datos por cuenta, y los dos los anota el admin desde el panel:
 *   - `group_invited`: cuándo se le mandó la invitación (NULL = nunca). Volver a invitar deja
 *     la fecha de la última vez.
 *   - `group_member`: 1 si ya está en el grupo.
 * Van separados porque dicen cosas distintas: quien entró conserva cuándo se lo invitó, y hay
 * gente que está en el grupo sin que nadie la haya invitado desde acá.
 *
 * EL ENLACE DEL GRUPO NO ESTÁ EN EL CÓDIGO: sale de `DBZ_GRUPO_URL`, del entorno del servicio.
 * Los dos repos son públicos, y un enlace de invitación escrito en un repo público es una
 * puerta abierta al grupo para cualquiera que lo encuentre. Viaja sólo en el resumen del admin;
 * el texto de la invitación lo arma el front. Sin la variable todo lo demás anda igual y el
 * panel no ofrece «Invitar». */

const GROUP_LINK = /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{8,64}$/

/* Del entorno sólo se acepta un enlace de invitación de WhatsApp: lo que venga termina en un
   mensaje que el admin le manda a otra persona. Cualquier otra cosa es «no hay enlace». */
export function readGroupLink(env = process.env) {
  const value = typeof env.DBZ_GRUPO_URL === 'string' ? env.DBZ_GRUPO_URL.trim() : ''
  return GROUP_LINK.test(value) ? value : null
}

/* Las dos columnas tal como las lee quien liste cuentas (con `usuario` como `u`). La fecha es
   el DÍA DE ACÁ: el MySQL corre en UTC y sin convertir, una invitación de las diez de la noche
   figuraría como del día siguiente. Es el mismo desplazamiento fijo de stats.js. */
export const GROUP_COLUMNS =
  "DATE_FORMAT(CONVERT_TZ(u.group_invited, '+00:00', '-03:00'), '%Y-%m-%d') group_invited, u.group_member"

export const toGroup = (row) => ({
  invited: row?.group_invited ?? null,
  member: Number(row?.group_member) === 1,
})

/* Lo que llega: la cuenta y al menos una de las dos marcas, cada una un sí o un no de verdad.
   Lo que no viene no se toca, y por eso un `null` o un 1 no valen: adivinar qué quiso decir
   es cambiarle la marca a alguien sin que nadie lo haya pedido. */
export function validateGroupChange(body) {
  const { usuario: username, invited, member } = body ?? {}
  if (typeof username !== 'string' || !username) return { error: 'Falta la cuenta.' }
  for (const value of [invited, member])
    if (value !== undefined && typeof value !== 'boolean')
      return { error: 'Cada marca del grupo es un sí o un no.' }
  if (invited === undefined && member === undefined)
    return { error: 'Falta qué cambiar: si se la invitó o si ya está en el grupo.' }
  return { username, change: { invited, member } }
}

/* Devuelve cómo quedó, o `null` si esa cuenta no existe. */
export async function setGroupState(pool, username, { invited, member }) {
  const [found] = await pool.query('SELECT id FROM usuario WHERE usuario = ?', [username])
  if (!found.length) return null
  const sets = []
  const params = []
  if (invited !== undefined) sets.push(invited ? 'group_invited = NOW()' : 'group_invited = NULL')
  if (member !== undefined) { sets.push('group_member = ?'); params.push(member ? 1 : 0) }
  /* Lo único que se interpola son esos nombres fijos; el valor va bindeado. */
  await pool.query(`UPDATE usuario SET ${sets.join(', ')} WHERE id = ?`, [...params, found[0].id])
  const [[row]] = await pool.query(`SELECT u.usuario, ${GROUP_COLUMNS} FROM usuario u WHERE u.id = ?`, [found[0].id])
  return { usuario: row.usuario, group: toGroup(row) }
}
