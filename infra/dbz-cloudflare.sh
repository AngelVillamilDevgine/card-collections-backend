#!/usr/bin/env bash
# EL 443 SÓLO PARA CLOUDFLARE.
#
# Todo el tráfico de verdad llega por Cloudflare, que es quien pone la cabecera
# CF-Connecting-IP en la que confía el freno a la fuerza bruta. Cloudflare no deja que un
# cliente la falsifique… pero quien le pegue DIRECTO a la IP del server por el 443 no pasa
# por Cloudflare: se la inventa en cada pedido y estrena contador cada vez. Esto lo cierra
# en la red: lo que no venga de un rango de Cloudflare no llega ni a Traefik.
#
#   dbz-cloudflare.sh actualizar   baja la lista oficial, la controla y la aplica
#   dbz-cloudflare.sh cargar       aplica la última lista buena (lo que corre al arrancar)
#   dbz-cloudflare.sh quitar       LA MARCHA ATRÁS: saca la regla y el 443 queda abierto
#
# CÓMO ESTÁ HECHO, y por qué así:
#
#  · Es una tabla PROPIA de nftables (`inet dbz_cloudflare`), enganchada en prerouting con
#    prioridad raw: ve el paquete antes que Docker, con su IP de origen de verdad, y lo
#    tira antes de que ocupe una entrada de conntrack. No toca ninguna regla de Docker
#    —sus tablas dicen «managed by iptables-nft, do not touch»— y Docker no toca la nuestra.
#  · NO se usa `nftables.service`: su /etc/nftables.conf empieza con `flush ruleset`, que
#    borraría las reglas de Docker. Por eso la carga un servicio nuestro.
#  · Sólo mira lo que ENTRA por la interfaz pública al 443. El SSH, lo que sale del server
#    y lo que va por adentro (127.0.0.1, las redes de Docker) no pasan por acá.
#
# LA LISTA SE CONTROLA ANTES DE APLICARLA, porque el modo de falla de esto es el peor: una
# lista vacía o rota deja el 443 cerrado para Cloudflare, o sea la app caída. Si lo que se
# bajó no tiene la forma esperada —pocas líneas, algo que no es un rango, o le faltan dos
# rangos que Cloudflare tiene desde siempre— no se aplica y queda la anterior.
#
# Se instala en /usr/local/bin/. Log: journalctl -u dbz-cloudflare-actualizar
set -euo pipefail

ARCHIVO=/etc/dbz-cloudflare.nft
decir() { echo "[cloudflare] $*"; }

case "${1:-}" in
  cargar)
    if [ -s "$ARCHIVO" ]; then
      nft -f "$ARCHIVO"
      decir "regla cargada desde $ARCHIVO"
    else
      decir "no hay lista guardada todavía: el 443 queda abierto hasta el primer «actualizar»"
    fi
    ;;

  quitar)
    nft delete table inet dbz_cloudflare 2>/dev/null || true
    decir "regla quitada: el 443 vuelve a estar abierto a cualquiera"
    ;;

  actualizar)
    IFAZ=$(ip route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)
    V4=$(curl -fsS -m 20 https://www.cloudflare.com/ips-v4 | tr -d '\r' | grep -v '^$' || true)
    V6=$(curl -fsS -m 20 https://www.cloudflare.com/ips-v6 | tr -d '\r' | grep -v '^$' || true)

    LINEAS4=$(echo "$V4" | grep -c . || true)
    BUENAS4=$(echo "$V4" | grep -cE '^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$' || true)
    LINEAS6=$(echo "$V6" | grep -c . || true)
    BUENAS6=$(echo "$V6" | grep -cE '^[0-9a-fA-F:]+/[0-9]{1,3}$' || true)
    if [ -z "$IFAZ" ] \
       || [ "$BUENAS4" -lt 10 ] || [ "$BUENAS4" -gt 200 ] || [ "$BUENAS4" -ne "$LINEAS4" ] \
       || [ "$BUENAS6" -lt 4 ] || [ "$BUENAS6" -gt 200 ] || [ "$BUENAS6" -ne "$LINEAS6" ] \
       || ! echo "$V4" | grep -qx '173.245.48.0/20' || ! echo "$V4" | grep -qx '104.16.0.0/13'; then
      decir "lo que bajé NO parece la lista de Cloudflare ($LINEAS4 líneas de IPv4, $LINEAS6 de IPv6): no la aplico"
      decir "queda como estaba; si no había regla cargada, sigue sin haberla"
      exit 1
    fi

    TMP=$(mktemp)
    trap 'rm -f "$TMP"' EXIT
    # Las tres primeras líneas hacen que cargar el archivo REEMPLACE la tabla entera en una
    # sola transacción, exista o no: nunca hay un instante sin regla ni con dos.
    cat > "$TMP" <<NFT
table inet dbz_cloudflare
delete table inet dbz_cloudflare
table inet dbz_cloudflare {
  set v4 { type ipv4_addr; flags interval; elements = { $(echo "$V4" | paste -sd, -) } }
  set v6 { type ipv6_addr; flags interval; elements = { $(echo "$V6" | paste -sd, -) } }
  chain entrada {
    type filter hook prerouting priority raw; policy accept;
    iifname "$IFAZ" tcp dport 443 ip saddr != @v4 counter drop
    iifname "$IFAZ" tcp dport 443 ip6 saddr != @v6 counter drop
    iifname "$IFAZ" tcp dport 443 counter comment "lo que entra de Cloudflare"
  }
}
NFT
    nft -c -f "$TMP"                 # sólo comprueba: si no parsea, no se toca nada
    install -m 644 "$TMP" "$ARCHIVO"
    nft -f "$ARCHIVO"
    decir "el 443 queda abierto sólo a Cloudflare: $BUENAS4 rangos de IPv4 y $BUENAS6 de IPv6, por $IFAZ"
    ;;

  *)
    echo "uso: $0 actualizar | cargar | quitar" >&2
    exit 2
    ;;
esac
