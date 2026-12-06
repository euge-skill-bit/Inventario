#!/usr/bin/env node
/**
 * Servidor de prueba local: sirve la app web y simula Google Sheets + Apps Script
 * ejecutando el mismo apps-script/Code.gs con una planilla en memoria.
 *
 *   node dev/servidor.js      → http://localhost:8080
 *   Conexión en Ajustes: URL http://localhost:8080/api  ·  Clave: prueba
 *
 * Los datos se guardan en dev/datos-prueba.json (borralo para empezar de cero).
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const PUERTO = Number(process.env.PORT) || 8080;
const RAIZ = path.join(__dirname, '..');
const WEB = path.join(RAIZ, 'web');
const DATOS = path.join(__dirname, 'datos-prueba.json');
const DEMORA_MS = 300; // simula la demora de Apps Script

// Productos de ejemplo para simular Open Food Facts.
const OFF_FALSO = {
  '7790070410122': { product_name: 'Yerba mate', brands: 'Marca Ejemplo', quantity: '1 kg' },
  '7790580123456': { product_name: 'Leche entera', brands: 'Láctea Ejemplo', quantity: '1 l' },
  '7791234567890': { product_name: 'Arroz largo fino', brands: 'Granos Ejemplo', quantity: '500 g' },
  // Sin dato de contenido: el peso sale del nombre.
  '7790001112223': { product_name: 'Aceite de girasol 900 ml', brands: 'Aceitera Ejemplo' },
};

// ───────────── Planilla simulada ─────────────

class Hoja {
  constructor(nombre, filas = []) { this.nombre = nombre; this.filas = filas; }
  getName() { return this.nombre; }
  getLastRow() {
    for (let i = this.filas.length - 1; i >= 0; i--) {
      if ((this.filas[i] || []).some((v) => v !== '' && v != null)) return i + 1;
    }
    return 0;
  }
  getMaxRows() { return 1000; }
  getLastColumn() { return Math.max(0, ...this.filas.map((f) => (f || []).length)); }
  setFrozenRows() {}
  deleteRow(r) { this.filas.splice(r - 1, 1); }
  getRange(r, c, nr = 1, nc = 1) {
    const h = this;
    return {
      getValues: () => Array.from({ length: nr }, (_, i) =>
        Array.from({ length: nc }, (_, j) => ((h.filas[r - 1 + i] || [])[c - 1 + j] ?? ''))),
      setValues(v) {
        v.forEach((fila, i) => fila.forEach((val, j) => {
          while (h.filas.length < r + i) h.filas.push([]);
          h.filas[r - 1 + i][c - 1 + j] = val;
        }));
        return this;
      },
      setFontWeight() { return this; },
      setNumberFormat() { return this; },
      clearContent() {
        for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (h.filas[r - 1 + i]) h.filas[r - 1 + i][c - 1 + j] = '';
        return this;
      },
    };
  }
}

const guardado = fs.existsSync(DATOS) ? JSON.parse(fs.readFileSync(DATOS, 'utf8')) : {};
const hojas = new Map(Object.entries(guardado.hojas || {}).map(([n, f]) => [n, new Hoja(n, f)]));
const props = new Map(Object.entries(guardado.props || { CLAVE: 'prueba', EMAILS: 'prueba@example.com' }));

function persistir() {
  const datos = { props: Object.fromEntries(props), hojas: {} };
  for (const [n, h] of hojas) datos.hojas[n] = h.filas;
  fs.writeFileSync(DATOS, JSON.stringify(datos, null, 1));
}

const planilla = {
  getId: () => 'planilla-prueba',
  getUrl: () => 'https://docs.google.com/spreadsheets/d/planilla-prueba',
  getSheetByName: (n) => hojas.get(n) || null,
  insertSheet: (n) => { const h = new Hoja(n); hojas.set(n, h); return h; },
  getSheets: () => [...hojas.values()],
  deleteSheet: (h) => hojas.delete(h.nombre),
};

const contexto = vm.createContext({
  console,
  process: { env: { SUELTO: process.env.SUELTO } },
  // Con SUELTO=1 se simula un script que no está pegado a una planilla.
  SpreadsheetApp: {
    getActive: () => (process.env.SUELTO ? null : planilla),
    create: () => planilla,
    openById: () => planilla,
  },
  PropertiesService: {
    getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }),
  },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  ContentService: {
    MimeType: { JSON: 'application/json' },
    createTextOutput: (t) => ({ texto: t, setMimeType() { return this; } }),
  },
  Utilities: {
    getUuid: () => crypto.randomUUID(),
    formatDate: (d, zona, formato) => {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).formatToParts(d).map((x) => [x.type, x.value]));
      const fecha = `${p.year}-${p.month}-${p.day}`;
      return formato && formato.includes('HH') ? `${fecha} ${p.hour}:${p.minute}:${p.second}` : fecha;
    },
  },
  UrlFetchApp: {
    fetch: (url) => {
      const ean = (url.match(/product\/(\d+)/) || [])[1];
      const p = OFF_FALSO[ean];
      return {
        getResponseCode: () => (p ? 200 : 404),
        getContentText: () => JSON.stringify(p ? { status: 1, product: p } : { status: 0 }),
      };
    },
  },
  Session: { getEffectiveUser: () => ({ getEmail: () => 'prueba@example.com' }) },
  ScriptApp: {
    WeekDay: { MONDAY: 'MONDAY' },
    getProjectTriggers: () => [],
    deleteTrigger() {},
    newTrigger: () => {
      const t = { timeBased: () => t, onWeekDay: () => t, atHour: () => t, create: () => t };
      return t;
    },
  },
  MailApp: { sendEmail: (m) => console.log('[mail simulado]', m.to, '-', m.subject) },
  Logger: { log: (...a) => console.log('[Logger]', ...a) },
});

const codigo = fs.readFileSync(path.join(RAIZ, 'apps-script', 'Code.gs'), 'utf8');
vm.runInContext(codigo + '\n;this.__gs = { doPost, doGet, setup, avisarVencimientos };', contexto, { filename: 'Code.gs' });
const gs = contexto.__gs;
if (!hojas.size) { gs.setup(); persistir(); }

// ───────────── Servidor HTTP ─────────────

const TIPOS = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
};

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api') {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(gs.doGet().texto);
    }
    let cuerpo = '';
    req.on('data', (c) => { cuerpo += c; });
    req.on('end', () => setTimeout(() => {
      const salida = gs.doPost({ postData: { contents: cuerpo } });
      persistir();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end(salida.texto);
    }, DEMORA_MS));
    return;
  }

  let archivo = path.normalize(path.join(WEB, decodeURIComponent(url.pathname)));
  if (!archivo.startsWith(WEB)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(archivo) && fs.statSync(archivo).isDirectory()) archivo = path.join(archivo, 'index.html');
  fs.readFile(archivo, (err, datos) => {
    if (err) { res.writeHead(404); return res.end('No encontrado'); }
    res.writeHead(200, { 'Content-Type': TIPOS[path.extname(archivo)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(datos);
  });
}).listen(PUERTO, () => {
  console.log(`App de prueba: http://localhost:${PUERTO}`);
  console.log(`En Ajustes → URL: http://localhost:${PUERTO}/api  ·  Clave: ${props.get('CLAVE')}`);
});
