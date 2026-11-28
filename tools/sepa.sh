#!/usr/bin/env bash
# Descarga el último archivo del SEPA (Precios Claros) y arma el catálogo en web/sepa/.
#
#   tools/sepa.sh                 → descarga y procesa
#   tools/sepa.sh archivo.zip     → procesa un archivo ya descargado
#
# Necesita: curl, unzip y node.
set -euo pipefail

RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
SALIDA="${SALIDA:-$RAIZ/web/sepa}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

BASE="https://datos.produccion.gob.ar/dataset/6f47ec76-d1ce-4e34-a7e1-621fe9b1d0b5/resource"
# Un archivo por día de la semana; se prueba en orden hasta que alguno descargue.
URLS=(
  "$BASE/b3c3da5d-213d-41e7-8d74-f23fda0a3c30/download/sepa_sabado.zip"
  "$BASE/91bc072a-4726-44a1-85ec-4a8467aad27e/download/sepa_viernes.zip"
  "$BASE/d076720f-a7f0-4af8-b1d6-1b99d5a90c14/download/sepa_jueves.zip"
)

if [[ $# -ge 1 ]]; then
  ZIP="$1"
else
  ZIP="$TMP/sepa.zip"
  for url in "${URLS[@]}"; do
    echo "Descargando $url" >&2
    codigo=$(curl -sSL --retry 3 --max-time 900 -o "$ZIP" -w '%{http_code}' "$url" || true)
    echo "  respuesta HTTP: $codigo" >&2
    if [[ "$codigo" == "200" ]] && unzip -tq "$ZIP" >/dev/null 2>&1; then
      break
    fi
    rm -f "$ZIP"
  done
  [[ -f "$ZIP" ]] || { echo "No se pudo descargar el SEPA" >&2; exit 1; }
fi

mkdir -p "$TMP/cadenas"
unzip -q -o "$ZIP" '*.zip' -d "$TMP/cadenas"

# Cada cadena trae su propio ZIP con productos.csv; se encadenan todos hacia el script.
find "$TMP/cadenas" -name '*.zip' -size +1k -print0 |
  while IFS= read -r -d '' z; do
    unzip -p "$z" productos.csv 2>/dev/null || true
    echo
  done |
  node "$RAIZ/tools/sepa.js" "$SALIDA"
