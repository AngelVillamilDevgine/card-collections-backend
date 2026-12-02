/* LAS FOTOS DE LAS PUBLICACIONES DEL MERCADO viven en un bucket de R2 (Cloudflare), no en
 * el server: el disco es chico, y las fotos tienen que verse desde cualquier lado sin pasar
 * por la API.
 *
 * R2 habla el protocolo de S3. Esto firma a mano los dos pedidos que hacen falta —subir y
 * borrar— con la firma de AWS (SigV4), en vez de traer el SDK entero: son cuarenta líneas
 * de `crypto` contra una dependencia de varios megas en un contenedor de 256 MB. Es la misma
 * cuenta que ya hizo `dbz-respaldo.sh`, que sube la copia diaria con `curl --aws-sigv4`.
 *
 * Las fotos se LEEN por un dominio público del bucket (`DBZ_FOTOS_URL`), sin credenciales. */
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()

/* QUÉ IMAGEN ES, MIRANDO LOS BYTES y no lo que dice el cliente. El `Content-Type` lo manda
   quien sube: creerle sería guardar cualquier cosa con extensión de foto en un dominio
   nuestro. Lo que no empieza como un JPEG, un WebP o un PNG no entra. */
export function sniffImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return { type: 'image/jpeg', ext: 'jpg' }
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return { type: 'image/webp', ext: 'webp' }
  if (buffer[0] === 0x89 && buffer.toString('latin1', 1, 4) === 'PNG') return { type: 'image/png', ext: 'png' }
  return null
}

/* Las credenciales llegan como un secret del swarm con la forma del archivo que ya usa el
   respaldo (`R2_ENDPOINT=…`, una por renglón), y el dominio público como variable común.
   Si falta cualquiera de las dos cosas devuelve null: la API arranca igual, y subir una
   foto contesta que todavía no se puede. */
export function readPhotoConfig(env = process.env) {
  const file = env.DBZ_FOTOS_FILE
  const publicUrl = env.DBZ_FOTOS_URL
  if (!file || !publicUrl) return null
  let text
  try { text = readFileSync(file, 'utf8') } catch { return null }
  const values = Object.fromEntries(
    text.split('\n').map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  )
  if (!values.R2_ENDPOINT || !values.R2_BUCKET || !values.R2_KEY || !values.R2_SECRET) return null
  return {
    endpoint: values.R2_ENDPOINT.replace(/\/$/, ''), bucket: values.R2_BUCKET,
    key: values.R2_KEY, secret: values.R2_SECRET, publicUrl: publicUrl.replace(/\/$/, ''),
  }
}

/* `fetchImpl` y `now` se inyectan para poder probar la firma sin red y sin reloj. */
export function createPhotoStore(config, { fetchImpl = fetch, now = () => new Date() } = {}) {
  if (!config) return null
  const { endpoint, bucket, key, secret, publicUrl } = config
  const host = new URL(endpoint).host

  async function signed(method, objectKey, body, contentType) {
    const path = `/${bucket}/${objectKey.split('/').map(encodeURIComponent).join('/')}`
    const amzDate = now().toISOString().replace(/[:-]|\.\d{3}/g, '') // 20261202T170000Z
    const day = amzDate.slice(0, 8)
    const payloadHash = sha256(body ?? '')
    /* Se firman sólo estas tres cabeceras. El tipo y la caché viajan sin firmar, que S3
       permite: así cambiar una no obliga a tocar la firma. */
    const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate }
    const names = Object.keys(headers).sort()
    const canonical = [method, path, '', ...names.map((name) => `${name}:${headers[name]}`), '', names.join(';'), payloadHash].join('\n')
    const scope = `${day}/auto/s3/aws4_request`
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
    const signingKey = ['auto', 's3', 'aws4_request'].reduce((k, part) => hmac(k, part), hmac('AWS4' + secret, day))
    const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex')
    return fetchImpl(endpoint + path, {
      method,
      body,
      headers: {
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        /* Un año e inmutable: el nombre de cada foto es al azar y no se reusa nunca, así
           que el navegador y Cloudflare la pueden guardar para siempre. */
        ...(contentType ? { 'content-type': contentType, 'cache-control': 'public, max-age=31536000, immutable' } : {}),
        authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
      },
      signal: AbortSignal.timeout(20000),
    })
  }

  return {
    async put(objectKey, buffer, contentType) {
      const response = await signed('PUT', objectKey, buffer, contentType)
      if (!response.ok) throw new Error(`R2 rechazó la subida (${response.status})`)
    },
    /* Borrar algo que ya no está no es un error: lo que importa es que no quede. */
    async remove(objectKey) {
      const response = await signed('DELETE', objectKey)
      if (!response.ok && response.status !== 404) throw new Error(`R2 rechazó el borrado (${response.status})`)
    },
    urlOf: (objectKey) => `${publicUrl}/${objectKey}`,
  }
}
