#!/usr/bin/env node
/**
 * Arma el catálogo de productos SEPA (Precios Claros) para la app.
 *
 * Lee por la entrada estándar uno o más productos.csv del SEPA (separados por "|"),
 * se queda con un nombre, marca y contenido por código de barras, y escribe archivos
 * chicos agrupados por los primeros dígitos del código:
 *
 *   web/sepa/77900.json → { "7790060023684": ["Aceite de girasol cocinero", "Molinos Rio Dl.plata", "1,5 l"], ... }
 *
 * Uso (lo hace tools/sepa.sh):  unzip -p … productos.csv | node tools/sepa.js web/sepa
 */
'use strict';
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const SALIDA = process.argv[2] || path.join(__dirname, '..', 'web', 'sepa');
const LARGO_PREFIJO = 6;

const UNIDADES = {
  kg: 'kg', kgs: 'kg', kilo: 'kg', g: 'g', gr: 'g', grs: 'g', grm: 'g', gramos: 'g',
  l: 'l', lt: 'l', lts: 'l', litro: 'l', litros: 'l', ml: 'ml', cc: 'ml', cm3: 'ml', mililitros: 'ml',
};

/** ean → { descripciones: Map(texto → veces), marcas: Map, presentacion } */
const productos = new Map();
let columnas = null;
let filas = 0;

function contar(mapa, clave) {
  if (clave) mapa.set(clave, (mapa.get(clave) || 0) + 1);
}

function masFrecuente(mapa) {
  let mejor = '';
  let veces = 0;
  for (const [k, v] of mapa) if (v > veces) { mejor = k; veces = v; }
  return mejor;
}

function numero(n) {
  return String(Math.round(n * 1000) / 1000).replace('.', ',');
}

function presentacion(cantidad, unidad) {
  let u = UNIDADES[String(unidad || '').trim().toLowerCase()];
  let n = Number(String(cantidad || '').replace(',', '.'));
  if (!u || !(n > 0)) return '';
  if (u === 'g' && n >= 1000) { n /= 1000; u = 'kg'; }
  if (u === 'ml' && n >= 1000) { n /= 1000; u = 'l'; }
  return numero(n) + ' ' + u;
}

/** "ACEITE DE GIRASOL COCINERO 1.5 LT" → "Aceite de girasol cocinero" (sin contenido ni marca). */
function limpiarNombre(desc, marca) {
  let s = ' ' + desc.replace(/\s+/g, ' ').trim() + ' ';
  // Contenido: "1.5 LT", "500GR", "x 900 ml", "1 KG.", "bsa-75-gr."
  s = s.replace(/([\s\-(]|\sx)\s*\d+(?:[.,]\d+)?\s*-?\s*(kgs?|kilos?|grs?|grm|gramos|g|lts?|litros?|l|ml|cc|cm3)\b\.?/gi, ' ');
  if (marca && marca.length > 2) {
    const m = marca.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sinMarca = s.replace(new RegExp('[\\s,]' + m + '(?=[\\s,.]|$)', 'i'), ' ');
    if (sinMarca.trim().length >= 3) s = sinMarca;
  }
  s = s.replace(/\s+/g, ' ')
    .replace(/\s*,(\s*,)+/g, ',')
    .replace(/\s+,/g, ',')
    .replace(/^[\s,.;\-]+|[\s,.;\-]+$/g, '')
    .toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const MARCAS_VACIAS = /^(s\/?d|sin marca|varios|gen[eé]rico|elaboraci[oó]n propia|n\/?a|-|\.)$/i;

function tipoTitulo(s) {
  if (MARCAS_VACIAS.test(s.trim())) return '';
  return s.toLowerCase().replace(/(^|[\s.\-/])(\p{L})/gu, (m, sep, l) => sep + l.toUpperCase());
}

function procesar(linea) {
  if (linea.charCodeAt(0) === 0xfeff) linea = linea.slice(1);
  const partes = linea.split('|');
  if (partes[0] === 'id_comercio') {
    columnas = Object.fromEntries(partes.map((c, i) => [c.trim(), i]));
    return;
  }
  if (!columnas || partes.length < 9) return; // pie del archivo u otras líneas
  if (partes[columnas.productos_ean] !== '1') return; // id_producto no es un código de barras
  const ean = partes[columnas.id_producto].replace(/\D/g, '').replace(/^0+/, '');
  if (ean.length < 7 || ean.length > 14) return;
  filas++;
  let p = productos.get(ean);
  if (!p) {
    p = { descripciones: new Map(), marcas: new Map(), presentacion: '' };
    productos.set(ean, p);
  }
  contar(p.descripciones, partes[columnas.productos_descripcion].trim());
  contar(p.marcas, partes[columnas.productos_marca].trim());
  if (!p.presentacion) {
    p.presentacion = presentacion(
      partes[columnas.productos_cantidad_presentacion],
      partes[columnas.productos_unidad_medida_presentacion]);
  }
}

async function main() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const linea of rl) procesar(linea);

  const grupos = new Map();
  for (const [ean, p] of productos) {
    const desc = masFrecuente(p.descripciones);
    const marca = masFrecuente(p.marcas);
    if (!desc) continue;
    const fila = [limpiarNombre(desc, marca), tipoTitulo(marca)];
    if (p.presentacion) fila.push(p.presentacion);
    const pref = ean.slice(0, LARGO_PREFIJO);
    if (!grupos.has(pref)) grupos.set(pref, {});
    grupos.get(pref)[ean] = fila;
  }

  fs.rmSync(SALIDA, { recursive: true, force: true });
  fs.mkdirSync(SALIDA, { recursive: true });
  let bytes = 0;
  for (const [pref, datos] of grupos) {
    const json = JSON.stringify(datos);
    bytes += json.length;
    fs.writeFileSync(path.join(SALIDA, pref + '.json'), json);
  }
  fs.writeFileSync(path.join(SALIDA, 'info.json'), JSON.stringify({
    generado: new Date().toISOString(), productos: productos.size, archivos: grupos.size, prefijo: LARGO_PREFIJO,
  }));
  console.error(`SEPA: ${filas} filas, ${productos.size} productos, ${grupos.size} archivos, ${(bytes / 1e6).toFixed(1)} MB`);
}

main().catch((e) => { console.error(e); process.exit(1); });
