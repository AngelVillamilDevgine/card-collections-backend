# API de la colección Dragon Ball Z (Cromeros)

Guarda la colección de cartas de cada usuario. El front vive en
[card-collections-frontend](https://github.com/AngelVillamilDevgine/card-collections-frontend)
y se despliega en Cloudflare Pages; esto corre en un server propio, como servicio de un
swarm de un solo nodo.

## Correrlo local

```sh
docker run -d --name dbz-mysql -e MYSQL_ROOT_PASSWORD=prueba \
  -e MYSQL_DATABASE=dbz_cromeros -p 3307:3306 mysql:9

cp .env.example .env
npm install
npm start
npm test        # necesita el MySQL: el SQL es la mitad de lo que hay que probar
```

El front en desarrollo levanta con `npm run dev` en su carpeta y su proxy manda `/api` acá.

## Qué contesta

Todo lo de la colección pide `Authorization: Bearer <token>`. El `usuario_id` sale del
token, nunca de la URL: no hay forma de pedir la colección de otro.

| | | |
|---|---|---|
| `POST` | `/api/registro` | `{usuario, clave}` → `{token, usuario}` |
| `POST` | `/api/sesion` | entrar. Mismo cuerpo, misma respuesta |
| `DELETE` | `/api/sesion` | salir: borra la sesión del servidor |
| `PUT` | `/api/clave` | cambiar la clave; cierra las otras sesiones de la cuenta |
| `GET` | `/api/yo` | la cuenta del token: `{usuario, id, admin, mustChange, market}`, más `notice` si hay un aviso que no vio (y la salud, si es admin). `id` es el número de la cuenta: el de su catálogo del Mercado (`/p?v=<id>`) |
| `GET` `PUT` | `/api/profile` | el perfil: nombre, WhatsApp y provincia |
| `POST` | `/api/notice/seen` | `{id}` — deja anotado que esa cuenta ya vio el aviso |
| `GET` | `/api/coleccion` | `{estados, cantidades}` |
| `PUT` | `/api/cartas/:clave` | `{cantidad, estado}` — una carta sola |
| `POST` | `/api/cartas/lote` | varias cartas de una; es lo que usa la «Carga masiva» |
| `PUT` | `/api/coleccion` | reemplaza todo. La usa «Restaurar una copia» |
| `GET` | `/api/admin/resumen` | los números del panel. A quien no es admin, 404 |
| `POST` | `/api/admin/reset-password` | clave provisoria para una cuenta. Sólo admin |
| `POST` | `/api/admin/group` | el grupo de WhatsApp: `{usuario, invited, member}` anota que a esa cuenta ya se la invitó (con la fecha) o que ya está en el grupo. Sólo llegan las marcas que cambian; contesta cómo quedó. Sólo admin |
| `GET` `POST` | `/api/admin/notices` | los avisos para todos: listar y publicar. `POST …/:id/repeat` lo muestra de nuevo y `POST …/:id/off` lo apaga. Sólo admin |
| `GET` `POST` | `/api/market/listings` | el feed del Mercado (`?collection=&kind=&expansion=&mine=1`, y `?seller=<número>` para el catálogo de un vendedor) y crear un borrador |
| `GET` | `/api/market/listings/:id` | una sola, por su número: a donde llega quien abre un enlace compartido |
| `PUT` | `/api/market/listings/:id` | **editarla**: los mismos campos que al crearla, y contesta cómo quedó. Sólo su dueño, y sólo mientras está viva (borrador, en revisión, publicada o pausada) |
| `GET` | `/api/market/public/listings` | **sin sesión**: el feed de lo que está a la vista —lo publicado y vigente, y lo vendido— (`?collection=&kind=&expansion=&seller=`). Del vendedor, su número, el nombre de pila y la provincia; **el WhatsApp no viaja** |
| `GET` | `/api/market/public/listings/:id` | **sin sesión**: una que está a la vista, por su número, con lo mismo. Lo que no, 404 |
| `GET` | `/api/market/share/:id` | **sin sesión**: título, precio, portada y si ya se vendió (`sold`) de una que está a la vista, para armar la vista previa al compartirla. Nada del vendedor |
| `POST` | `/api/market/listings/:id/photos` | una foto, como la imagen pelada (`Content-Type: image/jpeg`). Hasta 4; también a una que ya salió, mientras se pueda editar |
| `POST` | `/api/market/listings/:id/publish` | de borrador a revisión; la de un admin sale aprobada |
| `POST` | `/api/market/listings/:id/status` | `{status}` — pausar, volver a publicar o dar por vendida (que es final: una vendida sólo se borra) |
| `DELETE` | `/api/market/listings/:id` | borrarla, con sus fotos (y `…/photos/:photoId`, una sola foto: a una que ya salió del borrador no se le saca la última) |
| `GET` | `/api/admin/market/pending` | lo que espera revisión. `POST /api/admin/market/listings/:id/approve` o `…/reject` decide. Sólo admin |
| `POST` | `/api/pulse` | contadores anónimos de la puerta de entrada; contesta 204 siempre |
| `POST` | `/api/uses` | la tanda de toques de los botones: `{"zona.boton": veces}`. Con sesión; contesta 204 siempre y no cuenta como visita del día |
| `GET` | `/api/admin/uses` | cuánto se usa cada botón, por período: `[nombre, veces, personas]`, sin los toques de los admins. Sólo admin |
| `GET` | `/api/salud` | sin token; toca la base. La mira el deploy |

`PUT /api/cartas/:clave` es el camino de todos los días: un toque manda una carta y no
la colección entera. Cantidad `0` borra la carta y su condición, igual que en la app.

**El Mercado está abierto a todas las cuentas, en beta.** Quién entra lo decide
`canUseMarket`, en `src/servidor.js`, que es también lo que manda `market` en `/api/yo`
(mientras estuvo en construcción era sólo el admin). Una publicación nace como borrador, se
le suben las fotos de a una y recién ahí se publica: la de un admin sale aprobada y la de
cualquier otro queda en revisión hasta que un admin la aprueba — cuántas esperan viaja en su
`/api/yo` (`marketPending`). Las reglas están en `src/market.js`.

**Mirar no pide cuenta; contactar, sí.** Las dos rutas de `/api/market/public/` devuelven lo
publicado a cualquiera —es lo que ve quien abre un enlace compartido sin haber entrado— y
nunca el WhatsApp del vendedor: una dirección pública que devuelve teléfonos es una lista
para quien quiera juntarlos. Ese dato sale sólo por las rutas con sesión. Pasan por
`canUseMarket` como las demás: si el Mercado se cierra, se cierran con él.

**Lo vendido sigue a la vista.** «A la vista» es UNA regla (`ON_VIEW`, en `src/market.js`):
lo aprobado, **más lo vendido**. Una publicación dada por vendida sigue saliendo en
el feed, en el catálogo de su vendedor, por su número y sin sesión, con `status: 'sold'` —el
front le pone el cartel «Vendido»—: se va cuando su dueño la borra. Una pausada o una que
espera revisión siguen sin verse. La tarjeta de compartir lo dice en `sold`.

**Una publicación se edita, y editar no saltea la revisión** (2026-12-15). `PUT
/api/market/listings/:id` (`updateListing`, en `src/market.js`) cambia lo que se cargó al
crearla; el tipo —carta, lote o sellado— no se cambia. Se puede mientras está viva: una
vendida o una que no se aprobó ya no se editan. **A una cuenta común, cambiar lo que se
revisó —el título, la descripción, la colección, la carta o su estado— o agregar una foto
devuelve la publicación a revisión** si estaba publicada o pausada, y deja de verse hasta que
un admin la apruebe de nuevo. Cambiar el precio o «negociable», o sacar una foto, no. La de un
admin no vuelve a revisión nunca, y una que ya esperaba revisión o un borrador se quedan como
estaban. Editar no toca la fecha de publicación (`published`): no la sube en el feed ni vuelve
a avisarle a nadie; la que pasó por revisión otra vez sí sale con la fecha del día en que se
aprueba. Y una publicación que ya salió del borrador no puede quedarse sin fotos: sacar la
última contesta 400.

**Nada vence** (2026-12-14). Una publicación sigue a la vista hasta que su dueño la pausa, la
vende o la borra. Hasta ese día se dejaba de mostrar a los 30 días, hasta que la renovaran. La
columna `listing.expires` sigue en la tabla, pero nadie la lee ni la escribe; y el campo
`expired` sigue viajando, siempre en falso, por las pestañas abiertas de antes del cambio.

**El feed va de a páginas.** Las dos listas (`/api/market/listings` y
`/api/market/public/listings`) aceptan `limit` (hasta `PAGE_MAX`, 300) y `offset`, y
contestan `{ listings, more }`: `more` dice si queda otra página. Sin `limit` salen las 60
más nuevas, que es lo que pide un front de antes. Con **`ids=1,2,3`** (hasta `IDS_MAX`, 60)
devuelven ESAS publicaciones, sólo si están a la vista —pedir el número de una pausada o de un
borrador no la destapa, ni con `mine`— y sin ningún número válido la lista viene vacía, no el
feed entero. Es lo que usa la pestaña «Me faltan». Y lo que `/api/yo` manda como
`marketCards` son todas las cartas en venta de otros (hasta `WANTED_LIMIT`, 500), no las de
la primera página.

**Por expansión** (2026-12-15): `?expansion=<id>` trae las CARTAS de esa expansión, en
cualquiera de las dos listas y con los demás filtros encima. El servidor no conoce los
catálogos: lo que sabe es la forma de la clave de una carta,
`<expansión>[-<variante>]:<número>`, así que busca las claves que empiezan con ese id seguido
de los dos puntos o de un guion y una variante (de una a tres letras). Un lote o algo sellado
no tiene clave: no es de ninguna expansión. Un id mal escrito —lo que no tiene la forma de un
id— trae la lista vacía, nunca el feed entero. Que ningún id de expansión se confunda con otro
lo ata un test del front, que es el que conoce los catálogos.

**El catálogo de un vendedor es el feed con un filtro más**, `?seller=<número>`: lo que esa
cuenta tiene a la vista. Cada publicación lleva ese número en `seller.id`. No hay una ruta de
«perfil»: el nombre y la provincia viajan pegados a cada publicación a la vista, así que de
una cuenta sin nada publicado no se puede saber nada —la lista viene vacía, igual que para
una que no existe—. Un `seller` que no es un número también trae la lista vacía, no el feed
entero.

**El grupo de WhatsApp** (`src/group.js`): cada cuenta de la lista del panel trae
`group: { invited, member }` —el día en que se la invitó, o `null`, y si ya está adentro— y
el resumen trae `groupLink`, el enlace de invitación. Ese enlace **no está en el repo**, que es
público: sale de `DBZ_GRUPO_URL`, y sólo se acepta si tiene la forma de un enlace de
`chat.whatsapp.com`. Sin la variable viaja `null` y el panel no ofrece invitar; el seguimiento
anda igual.

Las fotos van a un bucket
de R2 (`src/photos.js`): las credenciales entran por `DBZ_FOTOS_FILE` —un archivo con
`R2_ENDPOINT`, `R2_BUCKET`, `R2_KEY` y `R2_SECRET`, que en el servidor es el secret
`dbz_r2_fotos`— y `DBZ_FOTOS_URL` es el dominio público por el que se leen. Sin esas dos
variables todo lo demás anda igual, y subir una foto contesta 503.

**Lo que frena a un bot**, además de los límites de registro (tres cuentas por conexión por
día): **30 publicaciones nuevas por hora por cuenta** (`LISTINGS_PER_HOUR`: contesta 429 con
`code: 'rate'`; cuenta las creadas en los últimos 60 minutos, estén como estén, y no hay tope
de cuántas se tienen a la vez — fueron 20 abiertas hasta el 2026-12-14), 4 fotos de hasta
800 KB por publicación, **300
subidas por cuenta por día y 3000 entre todas** (contesta 429; se cuentan en `photo_upload`
y una foto borrada sigue contando, porque la operación en el bucket ya se gastó), y la sesión
se mira ANTES de leer el cuerpo de una foto. Son constantes en `src/market.js`. Los dos topes
**aguantan una ráfaga**: el turno se anota con una sola sentencia (`UPDATE … AND n < tope`) y
recién después se mira el total, así que mandar cien subidas a la vez no los saltea. Y una
foto que subió pero no se pudo anotar —la publicación se borró mientras viajaba— se saca del
bucket: no puede quedar ocupando lugar por fuera del techo.
**Las fotos tienen un techo.** Cuando lo guardado llega a 8 GB (`STORAGE_LIMIT_BYTES`, en
`src/market.js`) subir una foto contesta 507: es para no pasarse de los 10 GB que entran gratis
en el bucket. No se le pregunta al bucket cuánto tiene —el protocolo no tiene esa consulta, y
listarlo cuesta operaciones—: se suman los bytes que la base anotó de cada foto. Cuánto va
viaja en la salud del admin (`salud.fotos`), y el panel avisa al 80%.

## Cómo se guarda

MySQL 9.7, en la misma máquina que la API. La tabla `carta` tiene `(usuario_id, clave)`
como clave primaria, así que dos personas pueden tener la misma carta sin pisarse. No
tener una carta no es una fila con un cero: es no tener fila.

La colación es `utf8mb4_unicode_ci`, que no distingue mayúsculas: "Angel" y "angel" son
el mismo usuario, y el `UNIQUE` lo impide sin normalizar nada a mano.

Las claves se guardan con scrypt. Las sesiones son un token opaco al azar, del que se
guarda el sha256: si alguien se lleva la base, no se lleva sesiones vivas. Se revoca
borrando una fila, sin esperar a que venza nada.

El esquema se crea y se migra solo al arrancar (`prepareSchema`, en `src/db.js`). **Una
columna nueva va en el `CREATE TABLE` y además en una migración**: `CREATE TABLE IF NOT
EXISTS` no toca una tabla que ya existe, así que sólo en el `CREATE` anda en los tests
(base nueva) y no aparece nunca en producción.

## Traer una colección de antes

```sh
node bin/import-collection.js angel ../datos/coleccion.json
```

Entiende las formas viejas del archivo. Si el usuario ya tiene cartas avisa y no hace
nada; para pisarlas, `DBZ_PISAR=1`.

## Dónde corre

Desde el 2026-12-02, en un Cloud Server propio (DonWeb, 2 vCPU, 2 GB, Ubuntu 24.04) que
existe sólo para esto. Antes corría en un VPS compartido con otros proyectos, y varias
decisiones de `infra/` vienen de ahí: se dejaron donde no molestan y los comentarios lo
dicen.

| | |
|---|---|
| Traefik v2.11 | `infra/edge.stack.yml`. Publica **sólo el 443** |
| La API | `infra/dbz-api.stack.yml`, servicio `dbz-api_api`. No publica ningún puerto |
| MySQL 9.7 | contenedor suelto `mysql-db`, publicado sólo en `127.0.0.1` y `172.17.0.1` |
| Timers | `dbz-despliegue` (cada 5 min), `dbz-respaldo` (diario), `dbz-restauracion` (semanal), `dbz-cloudflare-actualizar` (semanal) |

Desde afuera contestan el SSH y el 443, y el 443 sólo a Cloudflare.

## Cómo llega un pedido

El navegador le pega **directo** a `https://api.cromeros.com.ar`. No hay intermediarios.

```
navegador  ──HTTPS──>  api.cromeros.com.ar
                              │   Cloudflare (DNS proxeado, modo Full)
                              ▼
                       Traefik en el 443 del server
                              │   red `proxy` del swarm
                              ▼
                       la API  ──>  MySQL, en la misma máquina
```

El front vive en `https://cromeros.com.ar` (Cloudflare Pages) y la API en un subdominio,
así que **sí hay CORS**: el dominio del front tiene que estar en `DBZ_ORIGENES` o el
navegador corta todo, y el error aparece del lado del front como si fuera un bug de ahí.

El certificado del origen lo pone Traefik con su autofirmado, y Cloudflare lo acepta
porque la zona está en modo **Full** — cifra, pero no valida el origen. Para *Full
(strict)* hay que cargarle a Traefik un certificado de origen de Cloudflare; el Traefik
es nuestro, así que se puede, y está pendiente.

El freno a la fuerza bruta confía en la cabecera `CF-Connecting-IP`, que Cloudflare no
deja falsificar. Para que tampoco se pueda falsificar pegándole directo a la IP del server,
**al 443 sólo entran los rangos de Cloudflare** (`infra/dbz-cloudflare.sh`, desde el
2026-12-02): es una tabla propia de nftables que tira lo demás antes de que llegue a
Traefik. La lista se refresca sola una vez por semana y se controla antes de aplicarla.
La marcha atrás es `dbz-cloudflare.sh quitar`.

Consecuencia para probar: `curl --resolve api.cromeros.com.ar:443:<IP del server>` desde
afuera ya no contesta. Se prueba por Cloudflare, o desde el propio server contra `127.0.0.1`.

## Despliegue

**Push a `main` y listo.** No hay nada más que hacer:

1. GitHub Actions corre los tests contra `mysql:9`, la misma rama que el servidor.
2. En el servidor, `dbz-despliegue.timer` mira **cada cinco minutos** el último commit de
   `main`. Si el check **Tests** de ese commit terminó bien, baja ese commit, construye
   la imagen `dbz-cromeros-api:<commit>` y le cambia la imagen al servicio.
3. Si los tests fallaron, no lo toca.

No hay secrets en GitHub, ni Docker Hub, ni claves SSH. El repo es público, así que el
servidor lee el último commit, el resultado de los tests y el código sin credenciales.
Una consulta por vuelta son **12 por hora**; sin token GitHub deja 60 por IP.

El swarm actualiza con `start-first`: la versión nueva levanta y tiene que ponerse
*healthy* antes de que la anterior se apague. Si no lo logra, `failure_action: rollback`
la devuelve sola y el commit queda anotado como descartado, para no reintentarlo en cada
vuelta. El healthcheck pega contra `/api/salud`, que toca la base: un proceso vivo que no
llega al MySQL no cuenta como sano.

Al apagarse, la versión vieja **sigue atendiendo 18 segundos**: Traefik descubre el cambio
sondeando el swarm cada 15, y sin ese drenaje cada deploy cortaba pedidos. Medido el
2026-12-02: un deploy tarda unos 130 segundos y de 506 pedidos hechos durante el cambio
no falló ninguno.

**El Dockerfile lo aprueba el servidor.** Es el único archivo de este repo que se ejecuta
con privilegios en la máquina —como root, y desde una red que alcanza la base—, así que
no se toma del commit a ciegas: el servidor guarda la huella del que aprobó en
`/etc/dbz-dockerfile.sha256` y, si la del commit no es esa, **no construye y avisa**.
Cambiar el Dockerfile es entonces dos pasos, a propósito:

```
    # 1. pushear el cambio como siempre
    # 2. en el servidor, después de mirarlo:
    sha256sum Dockerfile | cut -d' ' -f1 > /etc/dbz-dockerfile.sha256
```

Mientras tanto el deploy queda parado y el panel de números lo muestra.

Después de cada deploy se borran las imágenes viejas —quedan la actual y las dos más
nuevas, para poder volver—. La caché de build se poda **por antigüedad** (lo de más de
una semana) y **sólo cuando quedan menos de 6 GB libres**. Y con menos de 3 GB libres no
se construye: un build que llena el disco deja al MySQL sin poder escribir.

**Editar `infra/dbz-api.stack.yml` no cambia nada por sí solo**: el despliegue sólo le
cambia la imagen al servicio. Un cambio del stack se aplica a mano, con `docker stack
deploy` o `docker service update`.

### Mirar qué pasó

```sh
journalctl -u dbz-despliegue -n 50      # qué hizo en las últimas vueltas
systemctl list-timers dbz-despliegue    # cuándo mira la próxima vez
systemctl start dbz-despliegue          # mirar ya, sin esperar
```

Un commit descartado no se reintenta hasta el día siguiente. Para forzar otro intento:
`rm /var/lib/dbz-despliegue/descartado-<commit>`.

**El servidor busca el check por nombre.** Si se le cambia el `name: Tests` al job de
`.github/workflows/tests.yml`, deja de desplegar sin avisar.

### Armar el servidor desde cero

`infra/armar-server.sh` lleva un Ubuntu 24.04 pelado hasta la API contestando: swap,
Docker, SSH sólo con llave, swarm, Traefik, MySQL, la base con sus dos usuarios, el
secret, los scripts, los tres timers y el stack. Los comandos y las variables están en su
cabecera. Se puede correr dos veces: cada bloque mira si lo suyo ya está.

Deja la base vacía. Los datos se traen de una copia:

```sh
zcat dbz_cromeros-<fecha>.sql.gz | docker exec -i -e MYSQL_PWD="$(cat /root/.dbz-mysql-root)" mysql-db mysql -uroot
docker service update --force dbz-api_api
```

Y fuera de la máquina queda una sola cosa: el registro `api` en Cloudflare, un A a la IP
del server con la nube naranja.

Tres cosas que el script decide y conviene saber:

- **El usuario `dbz` son dos cuentas, `dbz@'172.%'` y `dbz@'localhost'`**, porque se entra
  por dos caminos: la API llega por `host.docker.internal` y el respaldo por el socket del
  contenedor. Sin la segunda, el respaldo diario deja de correr. Su clave la genera la
  máquina y queda en el secret `dbz_mysql_url` y en `/etc/dbz-respaldo.cnf` (0600).
- **No existe `root@'%'`.** Están `root@localhost` y `root@'172.%'`; la segunda es para
  entrar con un cliente por túnel SSH, que llega como `172.17.0.1`. La clave está en
  `/root/.dbz-mysql-root`.
- **La versión de MySQL queda fija** en la que `mysql:9` tenía ese día: el tag se mueve,
  y recrear el contenedor más adelante no puede traer otra en silencio.

### Respaldos

Una copia por día de `dbz_cromeros`.

| | |
|---|---|
| Qué | `infra/dbz-respaldo.sh`, que corre `dbz-respaldo.timer` una vez por día |
| Dónde | `/var/backups/dbz/dbz_cromeros-<fecha>.sql.gz`, sólo root (700 la carpeta, 600 los archivos) |
| Cuánto | unos 325 KB por copia (2026-12). Se guardan 30 días: 10 MB en total |
| Con qué credenciales | el usuario `dbz`, desde `/etc/dbz-respaldo.cnf` (sólo root). **No** las de root del MySQL |
| Afuera | la copia del día se sube además a un bucket de R2 (Cloudflare), si existe `/etc/dbz-r2.env` |
| Log | `journalctl -u dbz-respaldo` |

El volcado se escribe como `.parcial` y recién se le pone el nombre bueno si pasa un
control: que pese más de 5 KB y que traiga **todas** las tablas. **Un archivo vacío o a
medias es peor que no tener nada**, porque parece que hay copia y no hay. Cuáles son
«todas» **se le pregunta a la base**, no está escrito en el script.

Lleva dos opciones que pide MySQL 9.7, `--set-gtid-purged=OFF` y
`--skip-masking-policies`: esa versión trae los GTID encendidos y sin ellas el volcado
falla por permisos o no se puede restaurar con el usuario `dbz`.

**Probar la restauración es parte del trabajo, y corre sola una vez por semana.**
`infra/dbz-probar-restauracion.sh` restaura la copia más nueva en una base aparte
(`dbz_restore_prueba`), comprueba que estén **todas** las tablas y que ninguna vino
vacía, y la borra. No toca `dbz_cromeros`. Usa las mismas credenciales que el respaldo;
si no hay archivo de credenciales, pide la de root por teclado.

Afirma sólo lo comprobable: que el volcado se restaura sin errores, que están todas las
tablas, y que ninguna quedó vacía si la de verdad no lo está — que es como se ve un
volcado cortado a la mitad. No exige que la copia sea igual a la base: es de la madrugada
y desde entonces la app se usó, así que la deriva de filas se muestra como información.

**Cómo avisan.** El respaldo, la copia de afuera, la prueba de restauración y el despliegue
anotan su última corrida buena en la tabla `salud`, y el panel de números la muestra. Si algo deja de
correr, la fecha se pone vieja sola: ése es el aviso.

Los pasos para restaurar de verdad están al final de `infra/dbz-respaldo.sh`.

**La copia de afuera.** Las copias de `/var/backups/dbz` viven en el mismo disco que la
base: protegen de un `DELETE` mal hecho o de un bug, pero no de perder el server. Por eso,
desde el 2026-12-02, el respaldo sube además la copia del día a un bucket de R2:

- Las credenciales van en `/etc/dbz-r2.env` (0600), con `R2_ENDPOINT`, `R2_BUCKET`,
  `R2_KEY` y `R2_SECRET`: un token de Cloudflare con permiso sobre ese bucket y nada más.
  **`armar-server.sh` no crea ese archivo**; sin él, el respaldo no sube nada y no falla.
- Sube con `curl --aws-sigv4`, sin instalar nada: R2 habla el protocolo de S3.
- **Comprueba lo que quedó arriba**: le pide al bucket el ETag del objeto, que es el MD5
  del contenido, y lo compara con el del archivo local. Sólo si coincide lo anota en
  `salud` como `respaldo_afuera`. Si la subida falla, esa fecha envejece y el panel se
  pone rojo; el script además sale con error.
- No borra nada del bucket: son unos 120 MB por año.

Si el server se pierde, las copias se bajan desde el panel de Cloudflare (R2, el bucket).

Del lado del usuario está "Bajar una copia", que se lleva su colección en un `.json`.

### Lo que había antes, para no reinventarlo

- **Hasta el 2026-12-02** esto corría en un VPS compartido con proyectos de otros clientes:
  un Traefik ajeno que no se podía tocar, un MySQL común con el 3306 abierto a internet y
  un disco al 91%. De ahí vienen el cuidado con la cuota de GitHub, el usuario de base
  acotado y los techos de disco y de logs.
- **Hasta el 2026-09-18**, sin dominio propio, el front pedía `/api` a sí mismo y una
  Function de Pages lo reenviaba al servidor **por HTTP sin cifrar** con una cabecera
  secreta. Nada de eso existe ya. De entonces: **Cloudflare Workers no hace `fetch` a una
  IP pelada** (devuelve un 403 con `error code: 1003` que no explica nada) y sólo sale
  por ciertos puertos (80, 443, 8080, 8880, 2052…).
