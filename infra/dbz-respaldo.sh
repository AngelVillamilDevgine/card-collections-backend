#!/usr/bin/env bash
# Copia diaria de la base de las cartas.
#
# SÓLO de `dbz_cromeros`, entera. Nació en un VPS compartido, donde importaba no tocar
# las bases de los otros proyectos; en el server propio (desde el 2026-12-02) es la única
# base que hay, y el script sigue igual.
#
# CUÁNTAS TABLAS TIENE LA BASE NO SE ESCRIBE ACÁ: se le pregunta a la base. Acá decía
# «las cuatro tablas (usuario, carta, sesion, visita)» y el esquema crea CINCO desde el
# 2026-09-20 — le agregaron `salud` el mismo día que nació este respaldo, y el número
# nunca se subió. Una lista escrita a mano se queda corta sola, y cuando se queda corta
# baja el listón del control sin que nadie se entere.
#
# La corre dbz-respaldo.timer, una vez por día. Log: journalctl -u dbz-respaldo
#
# Hasta el 2026-09-20 no había ninguna copia de nada: ni timer, ni cron, ni un .sql en
# el disco. Un `docker volume rm` de más, un DELETE mal hecho o perder el VPS se llevaba
# las cuentas y las colecciones de todos, sin vuelta.
#
# Para restaurar, ver el final de este archivo.
set -euo pipefail

BASE=dbz_cromeros
DESTINO=/var/backups/dbz
DIAS=30                          # cuántos días de copias se guardan
MINIMO=5000                      # bytes; el volcado real ronda los 325 KB (2026-12)
CREDENCIALES=/etc/dbz-respaldo.cnf

decir() { echo "[respaldo] $*"; }

# Las credenciales NO están en este script. Viven en un archivo sólo-root, y son las del
# usuario `dbz`, que sólo tiene permisos sobre esta base — no las de root del MySQL: un
# respaldo no tiene por qué poder más que leer lo que copia.
if [ ! -r "$CREDENCIALES" ]; then
  decir "falta $CREDENCIALES; no puedo entrar a la base"
  exit 1
fi

# El MySQL es un contenedor suelto, no un servicio del swarm.
MYSQL=$(docker ps --filter name=mysql --format '{{.Names}}' | head -1)
if [ -z "$MYSQL" ]; then
  decir "no encontré el contenedor de MySQL andando"
  exit 1
fi

mkdir -p "$DESTINO"
chmod 700 "$DESTINO"

ARCHIVO="$DESTINO/$BASE-$(date +%F).sql.gz"
PARCIAL="$ARCHIVO.parcial"
ERRORES=$(mktemp)
trap 'rm -f "$ERRORES" "$PARCIAL"' EXIT INT TERM

# --defaults-extra-file por stdin: así la clave no aparece nunca en la línea de comandos,
#   que cualquiera puede ver con `ps`.
# --single-transaction: consistente sin trabar las tablas, que la app está usando en vivo.
# --no-tablespaces: si no, pediría el privilegio PROCESS, que el usuario `dbz` no tiene
#   ni tiene por qué tener.
# --set-gtid-purged=OFF y --skip-masking-policies: las dos son del MySQL 9.7 del server
#   propio (2026-12-02). El 9.7 trae los GTID encendidos, y con eso mysqldump quiere hacer
#   un FLUSH TABLES que pide RELOAD —«Access denied; you need RELOAD or FLUSH_TABLES»— y
#   además mete en el volcado un SET GLOBAL GTID_PURGED que el usuario `dbz` no puede
#   ejecutar al restaurar. Y por defecto intenta volcar «masking policies» leyendo una
#   tabla de `mysql` que `dbz` no ve. Ninguna de las dos cosas le sirve a una copia lógica
#   de una sola base; apagarlas es mejor que darle permisos globales al respaldo.
if ! docker exec -i "$MYSQL" mysqldump \
       --defaults-extra-file=/dev/stdin \
       --single-transaction --no-tablespaces --routines --triggers \
       --set-gtid-purged=OFF --skip-masking-policies \
       --databases "$BASE" < "$CREDENCIALES" 2>"$ERRORES" | gzip -9 > "$PARCIAL"; then
  decir "mysqldump falló:"
  tail -5 "$ERRORES"
  exit 1
fi

# Que el volcado SIRVA, no sólo que exista. Un archivo vacío o cortado a la mitad es peor
# que no tener nada: parece que hay copia, y no hay. Por eso se escribe como .parcial y
# recién se le pone el nombre bueno si pasa el control.
#
# Y el control compara NOMBRES, no una cantidad. Contando «hay al menos N tablas», el día
# que el esquema sume una, el número viejo sigue dando verdadero con una tabla de menos
# adentro. Preguntando cuáles hay y mirando que estén todas, eso no puede pasar: una tabla
# nueva entra sola al control.
TAMANO=$(stat -c%s "$PARCIAL")
ESPERADAS=$(docker exec -i "$MYSQL" mysql --defaults-extra-file=/dev/stdin \
              -N -B -e "SHOW TABLES FROM \`$BASE\`" < "$CREDENCIALES" 2>/dev/null | sort)
EN_LA_COPIA=$(zcat "$PARCIAL" | sed -n 's/^CREATE TABLE `\([^`]*\)`.*/\1/p' | sort)
FALTAN=$(comm -23 <(echo "$ESPERADAS") <(echo "$EN_LA_COPIA") | tr '\n' ' ')
CUANTAS=$(echo "$EN_LA_COPIA" | grep -c . || true)

if [ -z "$ESPERADAS" ]; then
  decir "no pude preguntarle a la base qué tablas tiene; no guardo una copia que no puedo controlar."
  exit 1
fi
if [ "$TAMANO" -lt "$MINIMO" ] || [ -n "${FALTAN// /}" ]; then
  decir "el volcado no sirve: $TAMANO bytes, $CUANTAS tablas${FALTAN:+, FALTAN: $FALTAN}. No lo guardo."
  exit 1
fi

mv "$PARCIAL" "$ARCHIVO"
chmod 600 "$ARCHIVO"
decir "guardado $(basename "$ARCHIVO") · $TAMANO bytes · $CUANTAS tablas, todas las que tiene la base"

# Se borran las viejas, y sólo las de este proyecto: el patrón del nombre las acota.
BORRADAS=$(find "$DESTINO" -maxdepth 1 -name "$BASE-*.sql.gz" -mtime +"$DIAS" -print -delete | wc -l)
if [ "$BORRADAS" -gt 0 ]; then
  decir "borré $BORRADAS copias de más de $DIAS días"
fi

QUEDAN=$(find "$DESTINO" -maxdepth 1 -name "$BASE-*.sql.gz" | wc -l)
decir "quedan $QUEDAN copias, $(du -sh "$DESTINO" | cut -f1) en total"

# Se deja anotado EN LA BASE que la copia salió bien, para que el panel de números lo
# muestre. Es el único canal que llega a los dos lados: el correo del servidor no sale
# (rebota antes de llegar a Gmail). Si esto deja de correr, la fecha se pone vieja sola
# y eso mismo es el aviso.
# La clave va por MYSQL_PWD y no por --defaults-extra-file: ese lee TODA la entrada
# estándar como configuración, así que el SQL que viene después se le mezclaría. Y
# `-e MYSQL_PWD` sin valor la toma del entorno, así que tampoco aparece en `ps`.
USUARIO_BASE=$(sed -n 's/^user=//p' "$CREDENCIALES")
export MYSQL_PWD=$(sed -n 's/^password=//p' "$CREDENCIALES")
docker exec -i -e MYSQL_PWD "$MYSQL" mysql -u"$USUARIO_BASE" "$BASE" <<SQL 2>/dev/null   || decir "no pude anotar la salud (la copia igual está)"
INSERT INTO salud (clave, valor) VALUES ('respaldo', '{"bytes":$TAMANO,"copias":$QUEDAN}')
  ON DUPLICATE KEY UPDATE valor = VALUES(valor), actualizado = CURRENT_TIMESTAMP;
SQL

# ----------------------------------------------------------------------------------
# LA COPIA DE AFUERA
#
# Todo lo de arriba deja la copia en el MISMO disco que la base: cubre un DELETE mal hecho
# o un bug, y no cubre perder el server. Desde el 2026-12-02 la copia del día se sube
# además a un bucket de R2 (Cloudflare), con las credenciales de /etc/dbz-r2.env. Si ese
# archivo no está, este paso no existe: el script sirve igual en una máquina sin bucket.
#
# Va con curl y su firma de AWS (--aws-sigv4), sin instalar nada: R2 habla el protocolo
# de S3. Probado el 2026-12-02 contra el bucket de verdad: subir, bajar y comparar el
# SHA-256.
#
# SE COMPRUEBA LO QUE QUEDÓ ARRIBA, no que el PUT haya contestado 200: se le pregunta al
# bucket el ETag del objeto —que en una subida de una sola pieza es el MD5 del contenido—
# y se compara con el del archivo local. Es el mismo principio del .parcial: una copia a
# medias es peor que no tener ninguna, porque parece que hay copia y no hay.
#
# Y SÓLO SE ANOTA EN `salud` CUANDO COINCIDE. Si la subida falla, la fecha de
# `respaldo_afuera` envejece sola y el panel se pone rojo, sin que nada tenga que avisar.
# El script sale con error para que también se vea en `systemctl status dbz-respaldo`,
# pero recién al final: la copia local ya quedó hecha y anotada.
#
# No se borra nada del bucket: son unos 325 KB por día, 120 MB por año, y el plan gratis
# da 10 GB. Si alguna vez hay que podar, es una regla de ciclo de vida en el panel de R2.
R2_CONF=/etc/dbz-r2.env
FALLO_AFUERA=0
if [ -r "$R2_CONF" ]; then
  # shellcheck disable=SC1090
  . "$R2_CONF"
  OBJETO=$(basename "$ARCHIVO")
  r2() { curl -sS -m 120 --aws-sigv4 'aws:amz:auto:s3' --user "$R2_KEY:$R2_SECRET" "$@"; }
  CODIGO=$(r2 -o /dev/null -w '%{http_code}' -T "$ARCHIVO" "$R2_ENDPOINT/$R2_BUCKET/$OBJETO" 2>"$ERRORES" || true)
  ARRIBA=$(r2 -I "$R2_ENDPOINT/$R2_BUCKET/$OBJETO" 2>/dev/null | tr -d '\r"' | sed -n 's/^[Ee][Tt]ag: *//p' || true)
  LOCAL=$(md5sum < "$ARCHIVO" | cut -d' ' -f1)
  if [ "$CODIGO" = 200 ] && [ "$ARRIBA" = "$LOCAL" ]; then
    decir "copia de afuera: $OBJETO subido a R2 y comprobado contra el local"
    docker exec -i -e MYSQL_PWD "$MYSQL" mysql -u"$USUARIO_BASE" "$BASE" <<SQL 2>/dev/null   || decir "no pude anotar la salud de la copia de afuera (la copia igual está)"
INSERT INTO salud (clave, valor) VALUES ('respaldo_afuera', '{"bytes":$TAMANO,"objeto":"$OBJETO"}')
  ON DUPLICATE KEY UPDATE valor = VALUES(valor), actualizado = CURRENT_TIMESTAMP;
SQL
  else
    decir "LA COPIA DE AFUERA FALLÓ (http ${CODIGO:-sin respuesta}; md5 local $LOCAL, en el bucket '${ARRIBA:-nada}'). La copia local está bien."
    tail -3 "$ERRORES"
    FALLO_AFUERA=1
  fi
fi
unset MYSQL_PWD
exit "$FALLO_AFUERA"

# ----------------------------------------------------------------------------------
# RESTAURAR
#
# El volcado trae su propio CREATE DATABASE y sus DROP TABLE: reemplaza la base ENTERA.
# Por eso el paso 2 no es opcional.
#
#   0. Si el server se perdió, las copias están en R2: en el panel de Cloudflare, R2 >
#      cromeros-respaldos, se bajan con un click. Con el server andando y /etc/dbz-r2.env:
#        . /etc/dbz-r2.env; curl --aws-sigv4 'aws:amz:auto:s3' --user "$R2_KEY:$R2_SECRET" \
#          -o copia.sql.gz "$R2_ENDPOINT/$R2_BUCKET/dbz_cromeros-<fecha>.sql.gz"
#
#   1. Ver qué copias hay:
#        ls -lh /var/backups/dbz
#
#   2. Probarla en una base aparte, SIN tocar la de verdad:
#        zcat /var/backups/dbz/dbz_cromeros-<fecha>.sql.gz \
#          | sed 's/`dbz_cromeros`/`dbz_restore_prueba`/g' \
#          | docker exec -i mysql-db mysql --defaults-extra-file=/etc/dbz-respaldo.cnf
#      ...y contar que esté todo:
#        docker exec -i mysql-db mysql --defaults-extra-file=/etc/dbz-respaldo.cnf \
#          -e 'SELECT COUNT(*) FROM dbz_restore_prueba.usuario'
#
#      (es lo que hace solo, una vez por semana, dbz-probar-restauracion.sh: el usuario
#       `dbz` tiene permiso sobre esa base de descarte y sobre ninguna otra)
#
#   3. Recién si eso dio bien, encima de la de verdad. La clave de root del MySQL del
#      server propio está en /root/.dbz-mysql-root:
#        zcat /var/backups/dbz/dbz_cromeros-<fecha>.sql.gz \
#          | docker exec -i -e MYSQL_PWD="$(cat /root/.dbz-mysql-root)" mysql-db mysql -uroot
#
#   4. Reiniciar la API para que suelte las conexiones viejas:
#        docker service update --force dbz-api_api
