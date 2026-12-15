#!/usr/bin/env bash
# Arma el server desde cero: de un Ubuntu 24.04 pelado a la API contestando.
#
# Así se armó `cromeros-prod` el 2026-12-02. Existe para que rearmarlo —si el server se
# pierde— sea correr un archivo y restaurar una copia, y no reconstruir de memoria qué se
# instaló. Lo último que hace es dejar el 443 abierto sólo a Cloudflare. Se corre como root, desde un clon de este repo, parado en el commit a desplegar:
#
#   git clone https://github.com/AngelVillamilDevgine/card-collections-backend
#   cd card-collections-backend
#   DBZ_DOMINIO=api.cromeros.com.ar \
#   DBZ_ORIGENES=https://card-collections-frontend.pages.dev,https://cromeros.com.ar,https://www.cromeros.com.ar \
#   DBZ_ADMINS=angelvillamil1234@gmail.com \
#     bash infra/armar-server.sh
#
# Y después, los datos (el script deja la base VACÍA: la API le crea el esquema sola):
#
#   zcat dbz_cromeros-<fecha>.sql.gz | docker exec -i -e MYSQL_PWD="$(cat /root/.dbz-mysql-root)" mysql-db mysql -uroot
#   docker service update --force dbz-api_api
#
# SE PUEDE CORRER DOS VECES. Cada bloque mira si lo suyo ya está y, si está, no lo toca:
# sobre un server andando sólo reinstala los scripts y las unidades de systemd de este repo.
# No reinicia nada.
#
# Lo que NO hace, porque no es de la máquina: el registro `api` en Cloudflare (un A a la IP
# del server, con la nube naranja; la zona en modo Full).
#
# Y DOS ARCHIVOS QUE HAY QUE PONER A MANO ANTES, los dos 0600 y con la misma forma
# (R2_ENDPOINT, R2_BUCKET, R2_KEY y R2_SECRET, uno por renglón). Son credenciales de
# Cloudflare: se generan en su panel (R2 > API tokens), un token por bucket.
#   /etc/dbz-r2.env        el bucket de las copias. Sin él el respaldo anda igual, pero no
#                          sube nada y el panel lo marca en rojo.
#   /etc/dbz-r2-fotos.env  el bucket PÚBLICO de las fotos del Mercado. Sin él la API anda
#                          igual, pero no se pueden subir fotos.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

[ "$(id -u)" = 0 ] || { echo 'Correlo como root.' >&2; exit 1; }
REPO=$(cd "$(dirname "$0")/.." && pwd)
[ -f "$REPO/Dockerfile" ] || { echo "No encuentro el repo en $REPO" >&2; exit 1; }
decir() { echo "== $* =="; }

# --- 1. La máquina ---------------------------------------------------------------------

decir 'swap'
# Con 2 GB de RAM, el build de un deploy convive con MySQL y con dos copias de la API
# (start-first). El swap es el colchón para que ese pico no termine matando a la base.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
echo 'vm.swappiness=10' > /etc/sysctl.d/60-dbz-swap.conf
sysctl -q -p /etc/sysctl.d/60-dbz-swap.conf

decir 'ssh sólo con llave'
# El archivo va con 10- adelante: sshd se queda con el PRIMER valor que lee y lee los
# archivos en orden alfabético, así que esto le gana al `PermitRootLogin yes` que trae la
# imagen de DonWeb en custom.conf. Sin llave cargada no se toca: sería dejarse afuera.
if [ -s /root/.ssh/authorized_keys ] && [ ! -f /etc/ssh/sshd_config.d/10-dbz.conf ]; then
  cat > /etc/ssh/sshd_config.d/10-dbz.conf <<'CONF'
# Sólo con llave. La contraseña de root sigue sirviendo para la consola web del proveedor.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
CONF
  sshd -t
  systemctl reload ssh
fi
# El postfix que trae la imagen escucha el 25 en todas las interfaces. Acá nadie recibe correo.
if command -v postconf >/dev/null && [ "$(postconf -h inet_interfaces)" != 'loopback-only' ]; then
  postconf -e 'inet_interfaces = loopback-only'
  systemctl restart postfix
fi

decir 'docker'
if ! command -v docker >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg python3 git >/dev/null
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  # Techo de logs para TODOS los contenedores. Sin esto el driver json-file crece sin
  # límite: en el VPS anterior no había daemon.json y un log ajeno llegó a 130 MB.
  mkdir -p /etc/docker
  cat > /etc/docker/daemon.json <<'JSON'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
JSON
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin >/dev/null
fi
systemctl enable --now docker >/dev/null 2>&1

# --- 2. La plataforma ------------------------------------------------------------------

decir 'swarm y red'
if [ "$(docker info --format '{{.Swarm.LocalNodeState}}')" != active ]; then
  # Un solo nodo: el plano de control escucha sólo adentro, no en la IP pública.
  docker swarm init --advertise-addr 127.0.0.1 --listen-addr 127.0.0.1:2377 >/dev/null
fi
docker network inspect proxy >/dev/null 2>&1 || docker network create --driver overlay --attachable proxy >/dev/null

decir 'traefik'
docker service inspect edge_traefik >/dev/null 2>&1 || docker stack deploy -c "$REPO/infra/edge.stack.yml" --detach=true edge >/dev/null

decir 'mysql'
ROOTPW_FILE=/root/.dbz-mysql-root
if [ ! -s "$ROOTPW_FILE" ]; then
  (umask 077; openssl rand -base64 30 | tr -d '/+=' | head -c 32 > "$ROOTPW_FILE")
fi
if ! docker ps -a --format '{{.Names}}' | grep -qx mysql-db; then
  # La misma rama que prueba el CI (mysql:9), pero con la versión exacta: el tag 9 se
  # mueve, y recrear el contenedor dentro de un año no puede traer otra cosa en silencio.
  docker pull -q mysql:9 >/dev/null
  VERSION=$(docker image inspect mysql:9 --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^MYSQL_VERSION=\([0-9.]*\).*/\1/p')
  docker pull -q "mysql:$VERSION" >/dev/null
  # Publicado SÓLO adentro: 127.0.0.1 para un túnel SSH (HeidiSQL) y 172.17.0.1 para la
  # API, que llega por host.docker.internal. Nada en la IP pública.
  # MYSQL_ROOT_HOST=172.%: además de root@localhost crea root@'172.%' —que es como llega
  # el túnel— y NO root@'%'.
  # El contenedor se llama mysql-db porque así lo buscan los scripts de respaldo.
  MYSQL_ROOT_PASSWORD=$(cat "$ROOTPW_FILE") docker run -d --name mysql-db --restart always \
    -p 127.0.0.1:3306:3306 -p 172.17.0.1:3306:3306 \
    -v mysql-data:/var/lib/mysql \
    -e MYSQL_ROOT_PASSWORD -e 'MYSQL_ROOT_HOST=172.%' "mysql:$VERSION" >/dev/null
fi
ROOT() { docker exec -i -e MYSQL_PWD="$(cat "$ROOTPW_FILE")" mysql-db mysql -uroot "$@"; }
# Por TCP y no por el socket: el arranque de la imagen levanta primero un servidor
# temporal sin red, y por el socket ése ya contesta.
for _ in $(seq 1 90); do
  if ROOT -h127.0.0.1 -N -e 'SELECT 1' </dev/null >/dev/null 2>&1; then break; fi
  sleep 2
done
ROOT -N </dev/null -e 'SELECT CONCAT("MySQL ", VERSION())'

decir 'base, usuario y secret'
if ! docker secret inspect dbz_mysql_url >/dev/null 2>&1; then
  # La clave la genera la máquina: nadie la tipea. Queda en el secret (para la API) y en
  # /etc/dbz-respaldo.cnf (para el respaldo, la prueba de restauración y el despliegue).
  CLAVE="$(openssl rand -base64 24 | tr -d '/+=' | head -c 28)"
  # DOS cuentas y ninguna con '%'. Hacen falta las dos porque se entra por dos caminos:
  #   172.%      la API, que llega por host.docker.internal
  #   localhost  el respaldo y el despliegue, que entran con `docker exec` por el socket
  # El último GRANT es el de la prueba de restauración semanal: una base de descarte.
  ROOT <<SQL
CREATE DATABASE IF NOT EXISTS \`dbz_cromeros\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'dbz'@'172.%' IDENTIFIED BY '$CLAVE';
ALTER USER 'dbz'@'172.%' IDENTIFIED BY '$CLAVE';
CREATE USER IF NOT EXISTS 'dbz'@'localhost' IDENTIFIED BY '$CLAVE';
ALTER USER 'dbz'@'localhost' IDENTIFIED BY '$CLAVE';
GRANT ALL PRIVILEGES ON \`dbz_cromeros\`.* TO 'dbz'@'172.%';
GRANT ALL PRIVILEGES ON \`dbz_cromeros\`.* TO 'dbz'@'localhost';
GRANT ALL PRIVILEGES ON \`dbz\\_restore\\_prueba\`.* TO 'dbz'@'localhost';
FLUSH PRIVILEGES;
SQL
  printf 'mysql://%s:%s@host.docker.internal:3306/%s' dbz "$CLAVE" dbz_cromeros | docker secret create dbz_mysql_url - >/dev/null
  (umask 077; printf '[client]\nuser=dbz\npassword=%s\n' "$CLAVE" > /etc/dbz-respaldo.cnf)
  chmod 600 /etc/dbz-respaldo.cnf
  unset CLAVE
fi
# SE PRUEBAN LOS DOS CAMINOS. Probar uno solo ya costó el respaldo diario una vez.
PW=$(sed -n 's/^password=//p' /etc/dbz-respaldo.cnf)
POR_SOCKET=$(docker exec -i -e MYSQL_PWD="$PW" mysql-db mysql -N -B -udbz -e 'SELECT CURRENT_USER()' </dev/null 2>/dev/null || true)
POR_TCP=$(docker exec -i -e MYSQL_PWD="$PW" mysql-db mysql -N -B -h 172.17.0.1 -udbz -e 'SELECT CURRENT_USER()' </dev/null 2>/dev/null || true)
unset PW
echo "  por el socket (respaldo y despliegue): $POR_SOCKET"
echo "  por la gateway (la API):               $POR_TCP"
case "$POR_SOCKET" in *@localhost) ;; *) echo '  ESO NO ES localhost: el respaldo no va a poder entrar' >&2; exit 1 ;; esac
case "$POR_TCP" in *@172.*) ;; *) echo '  ESO NO ES 172.%: la API no va a poder entrar' >&2; exit 1 ;; esac

# --- 3. Lo de este repo ----------------------------------------------------------------

decir 'scripts y timers'
install -m 755 "$REPO/infra/dbz-despliegue.sh" "$REPO/infra/dbz-cloudflare.sh" /usr/local/bin/
install -m 750 "$REPO/infra/dbz-respaldo.sh" "$REPO/infra/dbz-probar-restauracion.sh" /usr/local/bin/
install -m 644 "$REPO"/infra/dbz-*.service "$REPO"/infra/dbz-*.timer /etc/systemd/system/
mkdir -p /var/lib/dbz-despliegue /var/backups/dbz
chmod 700 /var/backups/dbz
systemctl daemon-reload

decir 'el Dockerfile aprobado'
# El despliegue automático sólo construye el Dockerfile cuya huella está acá (ver
# dbz-despliegue.sh). Al armar el server se aprueba el del commit en el que estás parado:
# quien corre este script es quien lo miró.
HUELLA=$(sha256sum "$REPO/Dockerfile" | cut -d' ' -f1)
if [ ! -s /etc/dbz-dockerfile.sha256 ]; then
  echo "$HUELLA" > /etc/dbz-dockerfile.sha256
elif [ "$(tr -d ' \n\r' < /etc/dbz-dockerfile.sha256)" != "$HUELLA" ]; then
  echo "  OJO: el Dockerfile de este clon NO es el aprobado en /etc/dbz-dockerfile.sha256. No lo cambio." >&2
fi

decir 'el secret de las fotos del Mercado'
# El stack lo declara, así que TIENE que existir o el deploy se planta. Sale de
# /etc/dbz-r2-fotos.env, que se pone a mano (como el de las copias: son credenciales de
# Cloudflare). Sin ese archivo se crea vacío: la API arranca igual y no deja subir fotos.
if ! docker secret inspect dbz_r2_fotos >/dev/null 2>&1; then
  if [ -s /etc/dbz-r2-fotos.env ]; then
    docker secret create dbz_r2_fotos /etc/dbz-r2-fotos.env >/dev/null
  else
    printf '# sin credenciales\n' | docker secret create dbz_r2_fotos - >/dev/null
    echo '  OJO: falta /etc/dbz-r2-fotos.env; el Mercado no va a poder subir fotos' >&2
  fi
fi

decir 'la API'
if ! docker service inspect dbz-api_api >/dev/null 2>&1; then
  : "${DBZ_DOMINIO:?falta DBZ_DOMINIO (ver la cabecera de este archivo)}"
  : "${DBZ_ORIGENES:?falta DBZ_ORIGENES (ver la cabecera de este archivo)}"
  : "${DBZ_ADMINS:?falta DBZ_ADMINS (ver la cabecera de este archivo)}"
  CORTO=$(git -C "$REPO" rev-parse HEAD | cut -c1-12)   # el mismo nombre que le pone el despliegue
  docker image inspect "dbz-cromeros-api:$CORTO" >/dev/null 2>&1 || docker build --pull -q -t "dbz-cromeros-api:$CORTO" "$REPO" >/dev/null
  # DBZ_GRUPO_URL es opcional: el enlace del grupo de WhatsApp, que no está en el repo. Sin
  # él la API anda igual y el panel no ofrece «Invitar»; se puede poner después (ver el stack).
  export DBZ_DOMINIO DBZ_ORIGENES DBZ_ADMINS DBZ_IMAGEN="dbz-cromeros-api:$CORTO" DBZ_GRUPO_URL="${DBZ_GRUPO_URL:-}"
  docker stack deploy -c "$REPO/infra/dbz-api.stack.yml" --resolve-image never --detach=true dbz-api >/dev/null
  for _ in $(seq 1 40); do
    C=$(docker ps -qf name=dbz-api_api | head -1)
    if [ -n "$C" ] && [ "$(docker inspect "$C" --format '{{.State.Health.Status}}')" = healthy ]; then break; fi
    sleep 3
  done
fi
# Los timers recién ahora: el de despliegue lee la imagen del servicio, que tiene que existir.
systemctl enable --now dbz-despliegue.timer dbz-respaldo.timer dbz-restauracion.timer >/dev/null 2>&1

decir 'el 443 sólo para Cloudflare'
# Va al final a propósito: si la lista de Cloudflare no baja, el server queda andando con
# el 443 abierto a cualquiera, que es mejor que quedarse sin server. Ver dbz-cloudflare.sh.
/usr/local/bin/dbz-cloudflare.sh actualizar || echo '  OJO: no se pudo aplicar la regla; el 443 queda abierto a cualquiera' >&2
systemctl enable dbz-cloudflare.service >/dev/null 2>&1
systemctl enable --now dbz-cloudflare-actualizar.timer >/dev/null 2>&1

decir 'cómo quedó'
docker service ls --format '  {{.Name}} {{.Replicas}} {{.Image}}'
docker ps --filter name=mysql-db --format '  {{.Names}} {{.Image}} · {{.Status}}'
systemctl list-timers 'dbz-*' --no-legend | awk '{print "  " $NF}'
sleep 16   # Traefik sondea el swarm cada 15 s
echo "  /api/salud por Traefik: $(curl -sk -m 10 --resolve "${DBZ_DOMINIO:-api.cromeros.com.ar}:443:127.0.0.1" "https://${DBZ_DOMINIO:-api.cromeros.com.ar}/api/salud" || echo 'no contesta')"
