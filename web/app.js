/* Provista — app web */
'use strict';

const VERSION = '0.8.3';
const UBICACIONES = ['Alacena', 'Heladera', 'Freezer', 'Otro'];
const DIAS_PRONTO = 7;
const LS_CONFIG = 'inv.config';
const LS_CACHE = 'inv.cache';

const $ = (sel, raiz = document) => raiz.querySelector(sel);
const $$ = (sel, raiz = document) => [...raiz.querySelectorAll(sel)];

const app = {
  inventario: [],
  compras: [],
  recetasFlia: [],
  umbral: 1,
  minimos: {},
  rubros: {},
  categorias: [],
  noComprar: [],
  filtro: 'todos',
  busqueda: '',
  vista: 'almacen',
  pendientes: 0,
  ultimaCarga: 0,
};

let config = leerLS(LS_CONFIG, {});
/** Id del lote abierto en el formulario para editar ('' cuando es una carga nueva). */
let itemEditando = '';

// ───────────────────────── Almacenamiento local ─────────────────────────

function leerLS(k, def) {
  try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; }
}
function guardarLS(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ }
}

// ───────────────────────── API y modo sin conexión ─────────────────────────
//
// Si no hay internet, los cambios se guardan en una cola en el celular, se ven al instante
// y se envían en orden cuando vuelve la conexión.

const LS_COLA = 'inv.cola';
const ESCRITURAS = new Set(['agregar', 'actualizar', 'sumar', 'consumir', 'eliminar', 'minimo',
  'compraAgregar', 'compraMarcar', 'compraEliminar', 'comprasLimpiar', 'compraCategoria', 'compraImportar', 'categoriasGuardar', 'recetaGuardar', 'recetaEliminar', 'recetaFavorita', 'noComprar']);
const OPS_RECETA = new Set(['recetaGuardar', 'recetaEliminar', 'recetaFavorita']);
// Estas se muestran antes de que responda la planilla, para que se sientan instantáneas.
const OPTIMISTAS = new Set(['sumar', 'compraMarcar', 'recetaFavorita']);

class ErrorRed extends Error {}

let cola = leerLS(LS_COLA, []);
let enLinea = true;
let enviandoCola = false;
let opEnviando = null;
// Cada pedido lleva un número. Si mientras esperaba la respuesta se hizo otro cambio (por ejemplo,
// tildar varias cosas seguidas en el súper), esa respuesta ya está vieja y no se muestra: si no,
// lo recién tildado "saltaba" de nuevo a la lista hasta que llegaba la respuesta siguiente.
let ultimoPedido = 0;
let ultimoCambio = 0;

/** Llamada directa a la planilla. Tira ErrorRed si no hay conexión. */
async function llamar(accion, datos, opId) {
  let r;
  try {
    r = await fetch(config.url, {
      method: 'POST',
      // text/plain evita el "preflight" CORS, que Apps Script no soporta.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ accion, datos, opId, clave: config.clave, usuario: config.nombre || '' }),
    });
  } catch (e) {
    throw new ErrorRed('Sin conexión con la planilla');
  }
  if (r.status >= 500) throw new ErrorRed('La planilla no responde (' + r.status + ')');
  if (!r.ok) throw new Error('El servidor respondió ' + r.status);
  let cuerpo;
  try { cuerpo = await r.text(); } catch (e) {
    throw new ErrorRed('Se cortó la conexión con la planilla');
  }
  let j;
  try { j = JSON.parse(cuerpo); } catch (e) {
    throw new Error('Respuesta inesperada. Revisá que la dirección termine en /exec');
  }
  if (!j.ok) throw new Error(j.error || 'Error desconocido');
  return j;
}

async function api(accion, datos = {}) {
  if (!config.url || !config.clave) {
    irA('ajustes');
    throw new Error('Primero configurá la conexión');
  }
  const escritura = ESCRITURAS.has(accion);
  // El identificador se crea antes del primer envío: si hay que reintentar, va el mismo.
  const op = escritura ? prepararCambio(accion, datos) : { accion, datos };
  datos = op.datos;
  // Con cambios pendientes, lo nuevo va detrás en la cola para respetar el orden.
  if (escritura && cola.length) {
    encolar(op, false);
    enviarCola();
    return { ok: true, offline: true };
  }
  if (accion === 'estado' && cola.length) {
    await enviarCola();
    return { ok: true };
  }
  const optimista = OPTIMISTAS.has(accion);
  if (optimista) aplicarLocal(accion, datos);
  const numero = ++ultimoPedido;
  if (escritura) ultimoCambio = numero;
  ocupado(1);
  try {
    const j = await llamar(accion, datos, op.opId);
    marcarRed(true);
    const vieja = numero < ultimoCambio;
    if (j.inventario && !vieja) aplicarEstado(j);
    if (j.recetas && !vieja) aplicarRecetas(j.recetas);
    return j;
  } catch (e) {
    if (e instanceof ErrorRed) {
      marcarRed(false);
      if (escritura) {
        op.intentado = true;
        encolar(op, optimista);
        return { ok: true, offline: true, mensaje: 'Sin conexión: quedó guardado en el celular y se envía al volver internet' };
      }
    } else if (escritura && numero === ultimoCambio) {
      // La planilla rechazó el último cambio: se vuelve a lo que de verdad hay guardado.
      setTimeout(refrescar, 0);
    }
    throw e;
  } finally {
    ocupado(-1);
  }
}

/**
 * Ejecuta una acción mostrando el resultado o el error. Devuelve true si salió bien.
 * Con `silencioso` no muestra el mensaje de éxito (lo reemplaza otro aviso, como "Deshacer").
 */
async function hacer(accion, datos, mensajeOk, silencioso = false) {
  try {
    const j = await api(accion, datos);
    if (!silencioso && (j.mensaje || (mensajeOk && !j.offline))) toast(j.mensaje || mensajeOk);
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

/** Estado que manda la planilla, más los cambios que todavía están en la cola. */
function aplicarEstado(j) {
  app.inventario = j.inventario || [];
  app.compras = j.compras || [];
  app.umbral = j.umbral ?? 1;
  app.minimos = j.minimos || {};
  app.rubros = j.rubros || {};
  app.categorias = j.categorias || [];
  app.noComprar = j.noComprar || [];
  app.versionApi = j.version || 1;
  app.ultimaCarga = Date.now();
  for (const op of cola) aplicarLocal(op.accion, op.datos);
  // Comprados que se están por borrar (todavía se puede deshacer): no se muestran.
  if (borradoPendiente) app.compras = app.compras.filter((c) => !borradoPendiente.ids.has(c.id));
  guardarCache();
  render();
}

function guardarCache() {
  guardarLS(LS_CACHE, { inventario: app.inventario, compras: app.compras, recetas: app.recetasFlia, umbral: app.umbral, minimos: app.minimos,
    rubros: app.rubros, categorias: app.categorias, noComprar: app.noComprar, versionApi: app.versionApi });
}

async function refrescar() {
  if (!config.url) return;
  if (cola.length) return enviarCola();
  try {
    const j = await api('estado');
    if (j.mensaje) toast(j.mensaje);
    if (app.vista === 'recetas') cargarRecetas();
  } catch (e) { toast(e.message, true); }
}

function ocupado(d) {
  app.pendientes += d;
  $('#btn-refrescar').classList.toggle('girando', app.pendientes > 0);
}

function marcarRed(conectado) {
  enLinea = conectado;
  actualizarIndicador();
}

function actualizarIndicador() {
  const el = $('#estado-red');
  const n = cola.length;
  const pend = n ? `${n} ${n === 1 ? 'cambio' : 'cambios'} sin enviar` : '';
  el.textContent = !enLinea ? ['Sin conexión', pend].filter(Boolean).join(' · ') : pend;
  el.hidden = enLinea && !n;
}

function nuevoTmp() {
  return 'tmp-' + Math.random().toString(36).slice(2, 10);
}

function nuevoOpId() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

/** Le da a un cambio su identificador, y uno temporal a cada cosa que crea. */
function prepararCambio(accion, datos) {
  datos = JSON.parse(JSON.stringify(datos || {}));
  if (accion === 'agregar') {
    const lotes = datos.lotes && datos.lotes.length
      ? datos.lotes : [{ cantidad: datos.cantidad, vencimiento: datos.vencimiento }];
    lotes.forEach((l) => { l.tmpId = nuevoTmp(); });
    datos.lotes = lotes;
  }
  if (accion === 'compraAgregar') datos.tmpId = nuevoTmp();
  if (accion === 'recetaGuardar' && !datos.id) datos.tmpId = nuevoTmp();
  if (accion === 'compraImportar') (datos.items || []).forEach((it) => { it.tmpId = nuevoTmp(); });
  return { accion, datos, opId: nuevoOpId() };
}

/** Guarda un cambio en la cola (y lo muestra), resolviendo lo que apunta a cosas creadas sin conexión. */
function encolar(op, yaAplicado) {
  const { accion, datos } = op;
  const id = String(datos.id || '');
  if (id.startsWith('tmp-') && ajustarPendiente(accion, datos)) {
    if (!yaAplicado) aplicarLocal(accion, datos);
    persistirCola();
    return;
  }
  cola.push(op);
  if (!yaAplicado) aplicarLocal(accion, datos);
  persistirCola();
}

/** Cambios sobre algo agregado sin conexión: se corrige el pedido que todavía no se envió. */
function ajustarPendiente(accion, datos) {
  const id = String(datos.id);
  for (let i = 0; i < cola.length; i++) {
    const op = cola[i];
    // Un pedido que quizás ya llegó a la planilla no se modifica: el cambio nuevo va aparte y el
    // script (versión 4) sabe a qué corresponde el id temporal. Uno anterior no sabe, así que
    // ahí se corrige el pedido igual, salvo que se esté enviando en este momento.
    if (op === opEnviando || (op.intentado && app.versionApi >= 4)) continue;
    if (op.accion === 'agregar') {
      const lote = (op.datos.lotes || []).find((l) => l.tmpId === id);
      if (!lote) continue;
      if (accion === 'eliminar') lote.cantidad = 0;
      if (accion === 'sumar') lote.cantidad = Number(lote.cantidad) + Number(datos.delta);
      if (accion === 'actualizar') {
        lote.cantidad = datos.cantidad;
        lote.vencimiento = datos.vencimiento;
        for (const c of ['nombre', 'marca', 'ean', 'peso', 'ubicacion', 'minimo']) {
          if (datos[c] !== undefined) op.datos[c] = datos[c];
        }
      }
      op.datos.lotes = op.datos.lotes.filter((l) => Number(l.cantidad) > 0);
      if (!op.datos.lotes.length) cola.splice(i, 1);
      else Object.assign(op.datos, { cantidad: op.datos.lotes[0].cantidad, vencimiento: op.datos.lotes[0].vencimiento });
      return true;
    }
    if (op.accion === 'compraAgregar' && op.datos.tmpId === id) {
      // Si se borra o se marca como comprado algo agregado sin conexión, ya no hace falta enviarlo.
      if (accion === 'compraEliminar' || (accion === 'compraMarcar' && datos.comprado)) cola.splice(i, 1);
      if (accion === 'compraCategoria') op.datos.categoria = datos.categoria;
      return true;
    }
    if (op.accion === 'compraImportar') {
      const it = (op.datos.items || []).find((x) => x.tmpId === id);
      if (!it) continue;
      if (accion === 'compraCategoria') it.categoria = datos.categoria;
      if (accion === 'compraEliminar' || (accion === 'compraMarcar' && datos.comprado)) {
        op.datos.items = op.datos.items.filter((x) => x !== it);
        if (!op.datos.items.length) cola.splice(i, 1);
      }
      return true;
    }
  }
  return false;
}

/** Aplica un cambio sobre los datos que se ven en pantalla (sin esperar a la planilla). */
function aplicarLocal(accion, d) {
  const inv = app.inventario;
  const quitarSiCero = (l) => { if (Number(l.cantidad) <= 0) app.inventario = app.inventario.filter((x) => x !== l); };
  if (accion === 'agregar') {
    for (const l of d.lotes || [{ cantidad: d.cantidad, vencimiento: d.vencimiento }]) {
      const nuevo = { id: l.tmpId || nuevoTmp(), ean: d.ean || '', nombre: d.nombre, marca: d.marca || '',
        cantidad: Number(l.cantidad), vencimiento: l.vencimiento || '', ubicacion: d.ubicacion || '', peso: d.peso || '' };
      const igual = inv.find((x) => claveProducto(x) === claveProducto(nuevo) && x.vencimiento === nuevo.vencimiento &&
        x.ubicacion === nuevo.ubicacion && (x.peso || '') === nuevo.peso);
      if (igual) igual.cantidad = Number(igual.cantidad) + nuevo.cantidad;
      else inv.push(nuevo);
    }
  } else if (accion === 'sumar') {
    const l = inv.find((x) => x.id === d.id);
    if (l) { l.cantidad = Number(l.cantidad) + Number(d.delta); quitarSiCero(l); }
  } else if (accion === 'actualizar') {
    const l = inv.find((x) => x.id === d.id);
    if (l) {
      for (const c of ['ean', 'nombre', 'marca', 'cantidad', 'vencimiento', 'ubicacion', 'peso']) if (d[c] !== undefined) l[c] = d[c];
      quitarSiCero(l);
    }
  } else if (accion === 'consumir') {
    const l = inv.filter((x) => x.ean === d.ean)
      .sort((a, b) => (a.vencimiento || '9999') < (b.vencimiento || '9999') ? -1 : 1)[0];
    if (l) { l.cantidad = Number(l.cantidad) - 1; quitarSiCero(l); }
  } else if (accion === 'eliminar') {
    app.inventario = inv.filter((x) => x.id !== d.id);
  } else if (accion === 'compraAgregar') {
    app.compras.push({ id: d.tmpId || nuevoTmp(), nombre: d.nombre, cantidad: d.cantidad || 1, comprado: '', origen: 'manual',
      usuario: config.nombre || '', categoria: d.categoria || rubroRecordado(d.nombre) });
    if (d.categoria) recordarRubro(d.nombre, d.categoria);
  } else if (accion === 'compraImportar') {
    const pendientes = new Set(app.compras.filter((c) => !c.comprado).map(claveCompra));
    for (const it of d.items || []) {
      const k = claveCompra(it);
      if (!k || pendientes.has(k)) continue;
      pendientes.add(k);
      app.compras.push({ id: it.tmpId || nuevoTmp(), nombre: it.nombre, cantidad: 1, comprado: '', origen: 'importado',
        usuario: config.nombre || '', categoria: it.categoria || rubroRecordado(it.nombre) });
      if (it.categoria) recordarRubro(it.nombre, it.categoria);
    }
  } else if (accion === 'categoriasGuardar') {
    app.categorias = (d.lista || []).map((r) => ({ nombre: r.nombre, emoji: r.emoji || '' }));
    const cambios = Object.assign({}, d.renombres || {});
    (d.borrados || []).forEach((b) => { cambios[b] = ''; });
    for (const c of app.compras) if (c.categoria in cambios) c.categoria = cambios[c.categoria];
    for (const [k, v] of Object.entries(app.rubros || {})) {
      if (v in cambios) { if (cambios[v]) app.rubros[k] = cambios[v]; else delete app.rubros[k]; }
    }
  } else if (accion === 'recetaGuardar') {
    // Se puede repetir sin duplicar: se busca por id (o por el id temporal de una receta nueva).
    const id = d.id || d.tmpId;
    let r = app.recetasFlia.find((x) => x.id === id);
    if (!r) { r = { id, foto: '', favorita: '', creado: new Date().toISOString(), usuario: config.nombre || '' }; app.recetasFlia.push(r); }
    r.titulo = d.titulo;
    r.ingredientes = d.ingredientes || '';
    r.pasos = d.pasos || '';
    r.notas = d.notas || '';
    r.categoria = d.categoria || '';
    if (typeof d.foto === 'string') {
      r.foto = d.foto ? 'local-' + d.foto.length : '';
      if (d.foto) fotosMem.set(r.id + ':' + r.foto, d.foto);
    }
  } else if (accion === 'recetaFavorita') {
    const r = app.recetasFlia.find((x) => x.id === d.id);
    if (r) r.favorita = d.favorita ? 'sí' : '';
  } else if (accion === 'recetaEliminar') {
    app.recetasFlia = app.recetasFlia.filter((x) => x.id !== d.id);
  } else if (accion === 'noComprar') {
    const k = claveCompra(d);
    app.minimos = app.minimos || {};
    app.noComprar = (app.noComprar || []).filter((n) => claveCompra({ nombre: n }) !== k);
    if (d.activo) {
      app.minimos[k] = -1;
      app.noComprar.push(d.nombre);
      app.compras = app.compras.filter((c) => c.comprado || claveCompra(c) !== k);
    } else {
      delete app.minimos[k];
      if (d.volverALista && !app.compras.some((c) => !c.comprado && claveCompra(c) === k)) {
        app.compras.push({ id: nuevoTmp(), nombre: d.nombre, cantidad: 1, comprado: '', origen: 'manual',
          usuario: config.nombre || '', categoria: d.categoria || rubroRecordado(d.nombre) });
      }
    }
  } else if (accion === 'compraCategoria') {
    const c = app.compras.find((x) => x.id === d.id);
    if (c) { c.categoria = d.categoria; recordarRubro(c.nombre, d.categoria); }
  } else if (accion === 'compraMarcar') {
    const c = app.compras.find((x) => x.id === d.id);
    if (c) c.comprado = d.comprado ? 'sí' : '';
  } else if (accion === 'compraEliminar') {
    app.compras = app.compras.filter((x) => x.id !== d.id);
  } else if (accion === 'comprasLimpiar') {
    app.compras = app.compras.filter((x) => !x.comprado);
  }
  if ((accion === 'agregar' || accion === 'actualizar' || accion === 'minimo') && d.minimo !== undefined && d.nombre) {
    app.minimos = app.minimos || {};
    if (d.minimo === '' || d.minimo === null) delete app.minimos[claveCompra(d)];
    else app.minimos[claveCompra(d)] = Number(d.minimo);
  }
  guardarCache();
  render();
}

function persistirCola() {
  guardarLS(LS_COLA, cola);
  actualizarIndicador();
}

let promesaCola = null;
let repetirCola = false;

/**
 * Envía en orden los cambios guardados sin conexión. Si ya hay un envío en curso,
 * se anota para repetir apenas termine (por ejemplo, si volvió internet a mitad de camino).
 */
function enviarCola() {
  if (promesaCola) {
    repetirCola = true;
    return promesaCola;
  }
  promesaCola = (async () => {
    do {
      repetirCola = false;
      await enviarColaUnaVez();
    } while (repetirCola && cola.length);
  })().finally(() => { promesaCola = null; });
  return promesaCola;
}

async function enviarColaUnaVez() {
  if (enviandoCola || !cola.length || !config.url || !config.clave) return;
  enviandoCola = true;
  ocupado(1);
  let fallidos = 0;
  let enviados = 0;
  let hubo = false;
  try {
    while (cola.length) {
      const op = cola[0];
      // Los cambios guardados por versiones anteriores de la app no tenían identificador.
      op.opId = op.opId || nuevoOpId();
      op.intentado = true;
      opEnviando = op;
      persistirCola();
      try {
        await llamar(op.accion, op.datos, op.opId);
        enviados++;
        if (OPS_RECETA.has(op.accion)) hubo = true;
      } catch (e) {
        if (e instanceof ErrorRed) { marcarRed(false); return; }
        // La planilla rechazó el cambio (por ejemplo, otra persona ya lo había borrado): se descarta.
        fallidos++;
        console.warn('Cambio descartado', op, e);
      } finally {
        opEnviando = null;
      }
      cola.shift();
      persistirCola();
    }
    marcarRed(true);
    if (hubo) aplicarRecetas((await llamar('recetasListar', {})).recetas);
    aplicarEstado(await llamar('estado', {}));
    if (enviados || fallidos) {
      toast(fallidos
        ? `Se enviaron los cambios pendientes (${fallidos} no se pudieron aplicar)`
        : 'Se enviaron los cambios hechos sin conexión ✓', Boolean(fallidos));
    }
  } catch (e) {
    if (e instanceof ErrorRed) marcarRed(false);
    else toast(e.message, true);
  } finally {
    enviandoCola = false;
    ocupado(-1);
    actualizarIndicador();
  }
}

// ───────────────────────── Utilidades ─────────────────────────

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function sinAcentos(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function claveProducto(r) {
  return r.ean ? 'ean:' + r.ean : 'n:' + String(r.nombre || '').trim().toLowerCase();
}

/** Para compras los productos se agrupan por nombre (igual que en el script). */
function claveCompra(r) {
  return sinAcentos(r.nombre).replace(/\s+/g, ' ').trim();
}

function umbralDe(nombre) {
  const m = (app.minimos || {})[claveCompra({ nombre })];
  return m === undefined ? app.umbral : m;
}

function totalPorNombre(nombre) {
  const k = claveCompra({ nombre });
  return app.inventario.filter((l) => claveCompra(l) === k).reduce((s, l) => s + Number(l.cantidad || 0), 0);
}

function diasHasta(iso) {
  if (!iso) return null;
  const [a, m, d] = iso.split('-').map(Number);
  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  return Math.round((new Date(a, m - 1, d) - hoy) / 864e5);
}

function fechaCorta(iso) {
  return iso ? iso.split('-').reverse().join('/') : '';
}

// ───────────── Peso / contenido ("500 g", "1,5 kg", "900 ml", "1 l") ─────────────

const UNIDADES = {
  kg: 'kg', kilo: 'kg', kilos: 'kg', g: 'g', gr: 'g', grs: 'g', gramo: 'g', gramos: 'g',
  ml: 'ml', cc: 'ml', l: 'l', lt: 'l', lts: 'l', litro: 'l', litros: 'l',
};

/** "1.5 Kg" → { valor: 1.5, unidad: 'kg' }, o null si no se entiende. */
function leerPeso(texto) {
  const m = String(texto || '').toLowerCase()
    .match(/(\d+(?:[.,]\d+)?)\s*(kg|kilos?|g|gr|grs|gramos?|ml|cc|l|lt|lts|litros?)\b/);
  if (!m) return null;
  const valor = Number(m[1].replace(',', '.'));
  return valor > 0 ? { valor, unidad: UNIDADES[m[2]] } : null;
}

function numeroLindo(n) {
  return String(Math.round(n * 1000) / 1000).replace('.', ',');
}

/** Suma el peso de varios lotes (cantidad × peso). Devuelve "" si no tienen peso o mezclan peso y volumen. */
function pesoTotal(lotes) {
  let base = 0;
  let tipo = null;
  for (const l of lotes) {
    const p = leerPeso(l.peso);
    if (!p) return '';
    const t = p.unidad === 'g' || p.unidad === 'kg' ? 'masa' : 'volumen';
    if (tipo && tipo !== t) return '';
    tipo = t;
    base += Number(l.cantidad) * p.valor * (p.unidad === 'kg' || p.unidad === 'l' ? 1000 : 1);
  }
  if (!tipo) return '';
  const grande = tipo === 'masa' ? 'kg' : 'l';
  const chica = tipo === 'masa' ? 'g' : 'ml';
  return base >= 1000 ? numeroLindo(base / 1000) + ' ' + grande : numeroLindo(base) + ' ' + chica;
}

function etiquetaVencimiento(iso) {
  const d = diasHasta(iso);
  if (d === null) return { clase: '', texto: 'Sin vencimiento' };
  if (d < 0) return { clase: 'vencido', texto: d === -1 ? 'Venció ayer' : `Venció hace ${-d} días` };
  if (d === 0) return { clase: 'vencido', texto: 'Vence hoy' };
  if (d === 1) return { clase: 'pronto', texto: 'Vence mañana' };
  if (d <= DIAS_PRONTO) return { clase: 'pronto', texto: `Vence en ${d} días` };
  return { clase: 'ok', texto: 'Vence ' + fechaCorta(iso) };
}

let toastTimer;
/** Aviso abajo de la pantalla. Con `accion` ({texto, fn}) muestra un botón (por ejemplo "Deshacer"). */
function toast(msg, error = false, accion = null) {
  const t = $('#toast');
  t.textContent = msg;
  if (accion) {
    const b = document.createElement('button');
    b.className = 'toast-accion';
    b.textContent = accion.texto;
    b.onclick = () => { t.hidden = true; clearTimeout(toastTimer); accion.fn(); };
    t.appendChild(b);
  }
  t.classList.toggle('error', error);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, accion ? 7000 : error ? 4500 : 2500);
}

// ───────────────────────── Deshacer ─────────────────────────

function copiaLote(id) {
  const l = app.inventario.find((x) => x.id === id);
  return l ? { ...l } : null;
}

/**
 * Después de descontar o borrar un lote, ofrece volver atrás durante unos segundos.
 * `antes` es una copia del lote previa al cambio; `cantidad` lo que se quitó.
 */
function ofrecerDeshacer(mensaje, antes, cantidad) {
  if (!antes) return;
  toast(mensaje, false, {
    texto: 'Deshacer',
    fn: async () => {
      const sigue = app.inventario.find((x) => x.id === antes.id);
      const ok = sigue
        ? await hacer('sumar', { id: antes.id, delta: cantidad })
        : await hacer('agregar', {
          ean: antes.ean, nombre: antes.nombre, marca: antes.marca, peso: antes.peso,
          ubicacion: antes.ubicacion, cantidad, vencimiento: antes.vencimiento,
          lotes: [{ cantidad, vencimiento: antes.vencimiento || '' }],
        });
      if (ok) toast('Listo, se deshizo: ' + antes.nombre);
    },
  });
}

/** Lote que descuenta "Usé uno" (el que vence primero de ese código). */
function loteAConsumir(ean) {
  return app.inventario.filter((x) => x.ean === ean)
    .sort((a, b) => (a.vencimiento || '9999') < (b.vencimiento || '9999') ? -1 : 1)[0] || null;
}

// ───────────────────────── Navegación ─────────────────────────

function irA(vista) {
  app.vista = vista;
  $$('.vista').forEach((v) => { v.hidden = v.id !== 'vista-' + vista; });
  $$('.pestanas button').forEach((b) => b.classList.toggle('activa', b.dataset.vista === vista));
  $('#titulo').textContent = { almacen: 'Almacén', compras: 'Lista de compras', recetas: 'Recetas', ajustes: 'Ajustes' }[vista];
  if (vista === 'ajustes') cargarAjustes();
  if (vista === 'recetas' && Date.now() - (app.ultimaRecetas || 0) > 30000) cargarRecetas();
  window.scrollTo(0, 0);
}

// ───────────────────────── Render: almacén ─────────────────────────

function agrupar() {
  const grupos = new Map();
  for (const it of app.inventario) {
    const k = claveProducto(it);
    if (!grupos.has(k)) grupos.set(k, { nombre: it.nombre, marca: it.marca, ean: it.ean, lotes: [] });
    grupos.get(k).lotes.push(it);
  }
  const q = sinAcentos(app.busqueda);
  const res = [];
  for (const g of grupos.values()) {
    g.lotes.sort((a, b) => (a.vencimiento || '9999') < (b.vencimiento || '9999') ? -1 : 1);
    g.total = g.lotes.reduce((s, l) => s + Number(l.cantidad || 0), 0);
    if (q && !sinAcentos(`${g.nombre} ${g.marca} ${g.ean}`).includes(q)) continue;
    let lotes = g.lotes;
    if (app.filtro === 'pronto') lotes = lotes.filter((l) => l.vencimiento && diasHasta(l.vencimiento) <= DIAS_PRONTO);
    else if (app.filtro !== 'todos') lotes = lotes.filter((l) => l.ubicacion === app.filtro);
    if (!lotes.length) continue;
    res.push({ ...g, visibles: lotes, primerVto: lotes[0].vencimiento || '9999' });
  }
  return res.sort((a, b) => a.primerVto.localeCompare(b.primerVto) || a.nombre.localeCompare(b.nombre));
}

function renderChips() {
  const porVencer = app.inventario.filter((l) => l.vencimiento && diasHasta(l.vencimiento) <= DIAS_PRONTO).length;
  const opciones = [['todos', 'Todos'], ['pronto', `Por vencer${porVencer ? ' (' + porVencer + ')' : ''}`]]
    .concat(UBICACIONES.map((u) => [u, u]));
  $('#chips').innerHTML = opciones.map(([v, t]) =>
    `<button class="chip ${app.filtro === v ? 'activa' : ''}" data-filtro="${esc(v)}">${esc(t)}</button>`).join('');
}

function renderAlmacen() {
  renderChips();
  const grupos = agrupar();
  const cont = $('#lista-almacen');
  if (!app.inventario.length) {
    cont.innerHTML = `<div class="vacio"><b>📦</b>Todavía no hay productos.<br>Tocá <strong>Escanear</strong> o <strong>＋</strong> para cargar el primero.</div>`;
    return;
  }
  if (!grupos.length) {
    cont.innerHTML = `<div class="vacio">No hay productos con ese filtro.</div>`;
    return;
  }
  cont.innerHTML = grupos.map((g) => `
    <article class="producto">
      <div class="producto-cab">
        <h3>${esc(g.nombre)} ${g.marca ? `<span class="marca">${esc(g.marca)}</span>` : ''}</h3>
        <span class="total ${totalPorNombre(g.nombre) <= umbralDe(g.nombre) ? 'poco' : ''}">${g.total} en total${(() => {
          const p = pesoTotal(g.lotes);
          return p ? ' · ' + esc(p) : '';
        })()}</span>
        <button class="mas" data-cargar="${esc(g.lotes[0].id)}" aria-label="Cargar más de este producto">+</button>
      </div>
      ${g.visibles.map((l) => {
        const v = etiquetaVencimiento(l.vencimiento);
        return `
        <div class="lote">
          <div class="lote-info" data-editar="${esc(l.id)}">
            <span class="etiqueta ${v.clase}">${esc(v.texto)}</span>
            ${l.peso ? `<span class="etiqueta">${esc(l.peso)}</span>` : ''}
            ${l.ubicacion ? `<span class="etiqueta">${esc(l.ubicacion)}</span>` : ''}
          </div>
          <div class="contador">
            <button data-sumar="-1" data-id="${esc(l.id)}" aria-label="Restar uno">−</button>
            <span class="num">${Number(l.cantidad)}</span>
            <button data-sumar="1" data-id="${esc(l.id)}" aria-label="Sumar uno">+</button>
          </div>
        </div>`;
      }).join('')}
    </article>`).join('');
}

// ───────────────────────── Render: compras ─────────────────────────

// Rubros de la lista de compras. Los elige la familia (✏️ Rubros) y se guardan en la planilla
// (hoja Categorias); mientras no haya ninguno guardado, se usan estos, los de la nota de Keep.
// `nombre` es lo que se guarda en cada producto; el título se arma con nombre + emojis.
const RUBROS_BASE = [
  { nombre: 'Farmacia', emoji: '😷' },
  { nombre: 'Refrigerados', emoji: '🌀❄️' },
  { nombre: 'Verdulería', emoji: '🍓🧅' },
  { nombre: 'Almacén', emoji: '🧂🍪🥫' },
  { nombre: 'Personal', emoji: '👫👫' },
  { nombre: 'Casa', emoji: '🏠' },
  { nombre: 'Limpieza', emoji: '🧹🧽🧼' },
  { nombre: 'Congelados', emoji: '❄️🥶' },
  { nombre: 'Carnicería', emoji: '🥩🍗🦞' },
  { nombre: 'Dietética Eat Well', emoji: '🌱🌻' },
  { nombre: 'Panadería', emoji: '🍞🥐🥖' },
  { nombre: 'Escuela', emoji: '🎨🖌️🖍️📝' },
  { nombre: 'Autos', emoji: '🚓' },
  { nombre: 'Mercería', emoji: '🪡' },
  { nombre: 'Varios', emoji: '' },
  { nombre: 'Ferretería/Easy', emoji: '🔦🥾⚒️🔧⚙️' },
];
const SIN_RUBRO = { nombre: '', titulo: 'SIN RUBRO' };
const LS_ULTIMO_RUBRO = 'inv.ultimoRubro';

function tituloRubro(r) {
  return (r.nombre.toUpperCase() + ' ' + (r.emoji || '')).trim();
}

function listaRubros() {
  const base = app.categorias && app.categorias.length ? app.categorias : RUBROS_BASE;
  return base.map((r) => ({ nombre: r.nombre, emoji: r.emoji || '', titulo: tituloRubro(r) }));
}

/** Los rubros en orden alfabético, para elegir uno (selector, ventana y editor). */
function rubrosAlfabeticos() {
  return listaRubros().sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { sensitivity: 'base' }));
}

function esRubro(nombre) {
  return listaRubros().some((r) => r.nombre === nombre);
}

function rubro(nombre) {
  return listaRubros().find((r) => r.nombre === nombre) || (nombre ? { nombre, titulo: nombre.toUpperCase() } : SIN_RUBRO);
}

function rubroRecordado(nombre) {
  return (app.rubros || {})[claveCompra({ nombre })] || '';
}

function recordarRubro(nombre, categoria) {
  app.rubros = app.rubros || {};
  if (categoria) app.rubros[claveCompra({ nombre })] = categoria;
}

// El orden de los rubros lo elige cada persona (como en Keep, donde se van moviendo
// según la urgencia o la cantidad de cosas). Se guarda en este celular.
const LS_ORDEN_RUBROS = 'inv.ordenRubros';
const LS_MODO_ORDEN = 'inv.modoOrden';
let ordenandoRubros = false;

function ordenRubros() {
  const guardado = leerLS(LS_ORDEN_RUBROS, []).filter((n) => esRubro(n));
  return guardado.concat(listaRubros().map((r) => r.nombre).filter((n) => !guardado.includes(n)));
}

function modoOrden() {
  return leerLS(LS_MODO_ORDEN, 'manual');
}

/** Productos pendientes agrupados por rubro: en "mi orden" o con los rubros más cargados arriba. */
function comprasPorRubro(lista) {
  const orden = ordenRubros();
  const grupos = new Map();
  for (const c of lista) {
    const k = c.categoria || '';
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(c);
  }
  // Lo que no tiene rubro va siempre al final; un rubro desconocido, antes de eso.
  const pos = (k) => (k === '' ? 999 : orden.includes(k) ? orden.indexOf(k) : 500);
  const porCantidad = modoOrden() === 'cantidad';
  return [...grupos.entries()]
    .sort((a, b) => {
      if (porCantidad && a[0] && b[0] && b[1].length !== a[1].length) return b[1].length - a[1].length;
      return pos(a[0]) - pos(b[0]);
    })
    .map(([k, items]) => ({ rubro: rubro(k), items }));
}

/** Sube o baja un rubro un lugar entre los que se ven en la lista. */
function moverRubro(nombre, dir) {
  const visibles = comprasPorRubro(app.compras.filter((c) => !c.comprado))
    .map((g) => g.rubro.nombre).filter((n) => esRubro(n));
  const i = visibles.indexOf(nombre);
  const otro = visibles[i + dir];
  if (i < 0 || !otro) return;
  const orden = ordenRubros();
  const a = orden.indexOf(nombre);
  const b = orden.indexOf(otro);
  [orden[a], orden[b]] = [orden[b], orden[a]];
  guardarLS(LS_ORDEN_RUBROS, orden);
  renderCompras();
}

function renderCompras() {
  // Los rubros pueden haber cambiado (los edita cualquiera de la familia): se rearma el selector.
  const sel = $('#form-compra').categoria;
  const alfabeticos = rubrosAlfabeticos();
  if (sel.options.length !== alfabeticos.length || [...sel.options].some((o, i) => o.value !== alfabeticos[i].nombre || o.textContent !== alfabeticos[i].titulo)) {
    llenarSelectRubro(sel, sel.value);
  }
  const pendientes = app.compras.filter((c) => !c.comprado);
  const hechas = app.compras.filter((c) => c.comprado);
  const badge = $('#badge-compras');
  badge.hidden = !pendientes.length;
  badge.textContent = pendientes.length;

  const fila = (c) => {
    const detalle = [['manual', 'importado'].includes(c.origen) ? '' : c.origen, c.usuario].filter(Boolean).join(' · ');
    return `
    <div class="compra ${c.comprado ? 'hecha' : ''}">
      <input type="checkbox" data-marcar="${esc(c.id)}" ${c.comprado ? 'checked' : ''} aria-label="Comprado">
      <div class="nombre" data-rubro-de="${esc(c.id)}"><span>${esc(c.nombre)}${Number(c.cantidad) > 1 ? ' ×' + Number(c.cantidad) : ''}</span>
        ${detalle ? `<small>${esc(detalle)}</small>` : ''}</div>
      ${c.comprado
        ? `<button class="mini" data-al-almacen="${esc(c.id)}">→ Almacén</button>`
        : `<button class="mini" data-borrar-compra="${esc(c.id)}" aria-label="Quitar">✕</button>`}
    </div>`;
  };

  let html = '';
  if (pendientes.length && app.versionApi < 6) {
    html += `<p class="aviso-script">Para que los rubros queden guardados en la planilla, hay que actualizar el script (ver Ajustes → Para quien administra).</p>`;
  }
  const grupos = comprasPorRubro(pendientes);
  const movibles = grupos.filter((g) => esRubro(g.rubro.nombre));
  const flechas = (g) => {
    if (!ordenandoRubros || !movibles.includes(g)) return '';
    const i = movibles.indexOf(g);
    return `<span class="mover">
      <button data-mover="${esc(g.rubro.nombre)}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Subir">↑</button>
      <button data-mover="${esc(g.rubro.nombre)}" data-dir="1" ${i === movibles.length - 1 ? 'disabled' : ''} aria-label="Bajar">↓</button>
    </span>`;
  };
  if (ordenandoRubros) html += `<p class="aviso-orden">Usá ↑ ↓ para mover los rubros. Tocá <b>Listo</b> cuando termines.</p>`;
  html += pendientes.length
    ? grupos.map((g) => `
      <h3 class="rubro"><span>${esc(g.rubro.titulo)}${g.rubro.nombre ? '' : ' <small>· tocá un producto para elegirle rubro</small>'}
        <small class="cuenta">${g.items.length}</small></span>${flechas(g)}</h3>
      ${ordenandoRubros ? '' : g.items.map(fila).join('')}`).join('')
    : `<div class="vacio"><b>🛒</b>La lista está vacía.<br>Cuando quede 1 de algo, aparece acá solo.</div>`;
  $('#btn-ordenar').textContent = ordenandoRubros ? '✓ Listo' : '⇅ Ordenar';
  $('#modo-orden').value = modoOrden();
  if (hechas.length) html += `<h3 class="subtitulo">Comprado</h3>` + hechas.map(fila).join('');
  $('#lista-compras').innerHTML = html;
  $('#btn-limpiar').disabled = !hechas.length;
  $('#btn-compartir').disabled = !pendientes.length;
  renderNoComprar();
}

/** Productos marcados "no volver a comprar", con la opción de volver a comprarlos. */
function renderNoComprar() {
  const nombres = (app.noComprar || []).slice().sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
  const caja = $('#no-comprar');
  caja.hidden = !nombres.length;
  $('summary', caja).textContent = `🚫 No se compran más (${nombres.length})`;
  $('#lista-no-comprar').innerHTML = nombres.map((n) => `
    <div class="compra">
      <div class="nombre"><span>${esc(n)}</span></div>
      <button class="mini" data-volver-comprar="${esc(n)}">Volver a comprar</button>
    </div>`).join('');
}

// ───────────── Borrar comprados, con Deshacer ─────────────
//
// Los comprados desaparecen al instante, pero se borran en la planilla recién cuando pasa
// el tiempo de "Deshacer". Si se deshace, vuelven tal cual estaban (no hubo que tocar la planilla).

const ESPERA_BORRADO = 7500;
let borradoPendiente = null;   // { ids: Set, copia: [...], timer }

function borrarComprados() {
  confirmarBorrado(); // si había otro pendiente, ese ya se hace
  const hechas = app.compras.filter((c) => c.comprado);
  if (!hechas.length) return;
  borradoPendiente = {
    ids: new Set(hechas.map((c) => c.id)),
    copia: hechas.map((c) => ({ ...c })),
    timer: setTimeout(confirmarBorrado, ESPERA_BORRADO),
  };
  app.compras = app.compras.filter((c) => !c.comprado);
  guardarCache();
  renderCompras();
  toast(`Se borraron ${hechas.length} comprado(s)`, false, { texto: 'Deshacer', fn: deshacerBorrado });
}

function deshacerBorrado() {
  if (!borradoPendiente) return;
  clearTimeout(borradoPendiente.timer);
  const { copia } = borradoPendiente;
  borradoPendiente = null;
  const ya = new Set(app.compras.map((c) => c.id));
  app.compras = app.compras.concat(copia.filter((c) => !ya.has(c.id)));
  guardarCache();
  renderCompras();
  toast('Volvieron los comprados');
}

/** Hace el borrado en la planilla. Solo de los que estaban tildados al tocar el botón. */
function confirmarBorrado() {
  if (!borradoPendiente) return;
  clearTimeout(borradoPendiente.timer);
  const { ids } = borradoPendiente;
  borradoPendiente = null;
  // Si mientras tanto se tildó algo más, se borran uno por uno los de antes; si no, todos juntos.
  const otrosTildados = app.compras.some((c) => c.comprado && !ids.has(c.id));
  if (otrosTildados) ids.forEach((id) => hacer('compraEliminar', { id }, null, true));
  else hacer('comprasLimpiar', {}, null, true);
}

/** Avisa si el script publicado es más viejo que lo que necesita una función. */
function scriptAlDia(version) {
  if ((app.versionApi || 1) >= version) return true;
  toast('Primero hay que actualizar el script (ver Ajustes)', true);
  return false;
}

/** Marca un producto de la lista como "no volver a comprar", con Deshacer. */
async function marcarNoComprar(compra) {
  if (!scriptAlDia(10)) return;
  const { nombre, categoria } = compra;
  if (!(await hacer('noComprar', { nombre, activo: true }, null, true))) return;
  toast(`No se vuelve a comprar: ${nombre}`, false, {
    texto: 'Deshacer',
    fn: () => hacer('noComprar', { nombre, activo: false, volverALista: true, categoria }, 'Volvió a la lista'),
  });
}

/** Texto de la lista agrupado como en Keep: título del rubro y debajo los productos. */
function textoListaCompras() {
  return comprasPorRubro(app.compras.filter((c) => !c.comprado)).map((g) =>
    g.rubro.titulo + '\n' + g.items.map((c) => c.nombre + (Number(c.cantidad) > 1 ? ' ×' + c.cantidad : '')).join('\n')
  ).join('\n\n');
}

function abrirSelectorRubro(id) {
  const c = app.compras.find((x) => x.id === id);
  if (!c) return;
  $('#rubro-producto').textContent = c.nombre;
  $('#opciones-rubro').innerHTML = rubrosAlfabeticos().map((r) =>
    `<button class="opcion-rubro ${r.nombre === c.categoria ? 'actual' : ''}" data-elegir-rubro="${esc(r.nombre)}">${esc(r.titulo)}</button>`
  ).join('');
  $('#dlg-rubro').dataset.id = id;
  $('#dlg-rubro').showModal();
}

// ───────────── Editor de rubros ─────────────

let rubrosAlAbrir = [];

function filaEditorRubro(r, cuenta) {
  return `
    <div class="fila-rubro" data-original="${esc(r.nombre)}">
      <input class="emoji" value="${esc(r.emoji)}" maxlength="16" placeholder="🙂" aria-label="Emojis">
      <input class="nombre" value="${esc(r.nombre)}" maxlength="40" placeholder="Nombre del rubro" aria-label="Nombre">
      <span class="cuenta">${cuenta || ''}</span>
      <button type="button" class="quitar" data-quitar-rubro aria-label="Quitar rubro">✕</button>
    </div>`;
}

function abrirEditorRubros() {
  if (app.versionApi < 6) {
    toast('Para editar los rubros hay que actualizar el script (ver Ajustes → Para quien administra).', true);
    return;
  }
  const pendientes = app.compras.filter((c) => !c.comprado);
  const cuenta = (n) => pendientes.filter((c) => c.categoria === n).length;
  rubrosAlAbrir = rubrosAlfabeticos();
  $('#editor-rubros').innerHTML = rubrosAlAbrir.map((r) => filaEditorRubro(r, cuenta(r.nombre))).join('');
  $('#dlg-rubros').showModal();
}

async function guardarEditorRubros() {
  const filas = $$('#editor-rubros .fila-rubro');
  const lista = [];
  const renombres = {};
  const claves = new Set();
  for (const f of filas) {
    const nombre = $('.nombre', f).value.replace(/\s+/g, ' ').trim();
    const emoji = $('.emoji', f).value.trim();
    const original = f.dataset.original;
    if (!nombre) {
      if (original || emoji) return toast('Hay un rubro sin nombre', true);
      continue; // fila nueva vacía: se ignora
    }
    const k = sinAcentos(nombre);
    if (claves.has(k)) return toast(`"${nombre}" está repetido`, true);
    claves.add(k);
    lista.push({ nombre, emoji });
    if (original && original !== nombre) renombres[original] = nombre;
  }
  if (!lista.length) return toast('Tiene que quedar al menos un rubro', true);
  const quedan = new Set(filas.map((f) => f.dataset.original).filter(Boolean));
  const borrados = rubrosAlAbrir.map((r) => r.nombre).filter((n) => !quedan.has(n));
  const conCosas = borrados.filter((n) => app.compras.some((c) => !c.comprado && c.categoria === n));
  if (conCosas.length && !confirm(`${conCosas.join(', ')} tiene(n) productos en la lista: van a quedar "sin rubro" para que los reubiques. ¿Seguir?`)) return;

  const ok = await hacer('categoriasGuardar', { lista, renombres, borrados }, 'Rubros guardados');
  if (!ok) return;
  // El orden de este celular sigue a los nombres nuevos.
  const orden = leerLS(LS_ORDEN_RUBROS, []).map((n) => renombres[n] || n);
  guardarLS(LS_ORDEN_RUBROS, orden);
  $('#dlg-rubros').close();
  render();
}

function llenarSelectRubro(sel, elegido) {
  sel.innerHTML = rubrosAlfabeticos().map((r) => `<option value="${esc(r.nombre)}">${esc(r.titulo)}</option>`).join('');
  const lista = listaRubros();
  sel.value = lista.some((r) => r.nombre === elegido) ? elegido : (lista.find((r) => r.nombre === 'Varios') || lista[0] || {}).nombre || '';
}

// ───────────────────────── Render: recetas ─────────────────────────
//
// Lista de ingredientes (productos agrupados por nombre) para elegir algunos y buscar
// recetas en internet. Vienen marcados los que vencen pronto, para aprovecharlos primero.

const DIAS_RECETA = 14;          // se sugieren los que vencen dentro de estos días
const MAX_SUGERIDOS = 3;
const MUCHOS_INGREDIENTES = 5;   // con más, los buscadores encuentran pocas recetas

const recetas = { elegidos: new Set(), tocado: false, filtro: '' };

function ingredientes() {
  const grupos = new Map();
  for (const l of app.inventario) {
    const k = claveCompra(l);
    if (!k) continue;
    const g = grupos.get(k) || { clave: k, nombre: l.nombre.trim(), total: 0, vto: '' };
    g.total += Number(l.cantidad || 0);
    if (l.vencimiento && (!g.vto || l.vencimiento < g.vto)) g.vto = l.vencimiento;
    grupos.set(k, g);
  }
  return [...grupos.values()].sort((a, b) =>
    (a.vto || '9999').localeCompare(b.vto || '9999') || a.nombre.localeCompare(b.nombre));
}

/** Marca sola los que vencen pronto (sin los vencidos), mientras la persona no haya elegido a mano. */
function sugerirIngredientes(lista) {
  if (recetas.tocado) {
    // Si se terminó algo que estaba elegido, se saca de la selección.
    const hay = new Set(lista.map((i) => i.clave));
    for (const k of recetas.elegidos) if (!hay.has(k)) recetas.elegidos.delete(k);
    return;
  }
  recetas.elegidos = new Set(lista
    .filter((i) => i.vto && diasHasta(i.vto) >= 0 && diasHasta(i.vto) <= DIAS_RECETA)
    .slice(0, MAX_SUGERIDOS)
    .map((i) => i.clave));
}

function renderRecetas() {
  const lista = ingredientes();
  sugerirIngredientes(lista);
  const elegidos = lista.filter((i) => recetas.elegidos.has(i.clave));
  const n = elegidos.length;
  // Con muchos elegidos solo se muestra la cuenta, para que esta cabecera fija no tape la lista.
  $('#recetas-elegidos').innerHTML = n
    ? (n > MUCHOS_INGREDIENTES
      ? `<b>${n} ingredientes</b> elegidos. Son muchos: con 2 a 4 aparecen más recetas.`
      : `Con <b>${elegidos.map((i) => esc(i.nombre)).join(', ')}</b>`)
    : 'Tocá 2 a 4 ingredientes para buscar qué cocinar. Vienen marcados los que vencen pronto.';
  $('#btn-recetas-google').disabled = !n;
  $('#btn-recetas-flia').disabled = !n;

  const q = sinAcentos(recetas.filtro);
  const visibles = lista.filter((i) => !q || sinAcentos(i.nombre).includes(q));
  // Un solo botón que muestra el estado: todo marcado → "Todos"; nada → "Ninguno"; en el medio → "Algunos".
  const marcados = visibles.filter((i) => recetas.elegidos.has(i.clave)).length;
  const btnTodos = $('#btn-ingr-todos');
  btnTodos.textContent = visibles.length && marcados === visibles.length ? '☑ Todos' : marcados ? `▣ Algunos (${n})` : '☐ Ninguno';
  btnTodos.disabled = !visibles.length;
  const cont = $('#lista-recetas');
  if (!lista.length) {
    cont.innerHTML = `<div class="vacio"><b>🍳</b>Cuando cargues productos en el almacén, aparecen acá para buscar recetas.</div>`;
    return;
  }
  cont.innerHTML = visibles.map((i) => {
    const v = i.vto ? etiquetaVencimiento(i.vto) : null;
    return `
    <label class="ingrediente ${recetas.elegidos.has(i.clave) ? 'elegido' : ''}">
      <input type="checkbox" data-ingrediente="${esc(i.clave)}" ${recetas.elegidos.has(i.clave) ? 'checked' : ''}>
      <span class="nombre">${esc(i.nombre)}<small>${i.total} en el almacén</small></span>
      ${v ? `<span class="etiqueta ${v.clase}">${esc(v.texto)}</span>` : ''}
    </label>`;
  }).join('') || `<div class="vacio">Ningún ingrediente coincide.</div>`;
}

/** Nombres elegidos, listos para buscar ("puré de tomates arroz"). */
function terminosReceta() {
  return ingredientes().filter((i) => recetas.elegidos.has(i.clave)).map((i) => i.nombre.toLowerCase());
}

function buscarRecetas() {
  const t = terminosReceta();
  if (!t.length) return;
  window.open('https://www.google.com/search?q=' + encodeURIComponent('recetas con ' + t.join(', ')), '_blank', 'noopener');
}

// ───────────────────────── Recetas de la familia ─────────────────────────
//
// Las recetas (título, ingredientes, pasos) viajan en una sola lista; la foto de cada una se pide
// aparte cuando hace falta y se guarda en el celular. Todo se puede cargar sin conexión.

const CACHE_FOTOS = 'almacen-fotos';
const fotosMem = new Map();
const LS_ORDEN_RECETAS = 'inv.ordenRecetas';
const CATEGORIAS_BASE = ['Postres', 'Pastas', 'Carnes', 'Pollo', 'Verduras', 'Sopas', 'Tortas', 'Panificados', 'Ensaladas', 'Salsas'];
const flia = { sub: 'flia', filtro: '', con: [], cat: '', orden: leerLS(LS_ORDEN_RECETAS, 'az'), editando: '', foto: undefined, viendo: '' };

const claveCat = (c) => sinAcentos(c).trim();

/** Categorías en uso (sin repetir mayúsculas ni acentos), con cuántas recetas tiene cada una. */
function categoriasUsadas() {
  const m = new Map();
  for (const r of app.recetasFlia) {
    const k = claveCat(r.categoria || '');
    if (!k) continue;
    const g = m.get(k) || { clave: k, nombre: r.categoria.trim(), n: 0 };
    g.n++;
    m.set(k, g);
  }
  return [...m.values()].sort((a, b) => a.nombre.localeCompare(b.nombre));
}

function exigeScript(v) {
  if ((app.versionApi || 1) >= v) return true;
  toast('Primero hay que actualizar el script (ver Ajustes)', true);
  return false;
}

function aplicarRecetas(lista) {
  app.recetasFlia = lista || [];
  app.ultimaRecetas = Date.now();
  app.recetasSinScript = false;
  for (const op of cola) if (OPS_RECETA.has(op.accion)) aplicarLocal(op.accion, op.datos);
  guardarCache();
  render();
}

async function cargarRecetas() {
  if (!config.url || !config.clave || cola.length) return;
  try {
    await api('recetasListar');
  } catch (e) {
    if (/desconocida/i.test(e.message)) { app.recetasSinScript = true; renderFlia(); }
  }
}

/** Foto de una receta como "data:image…" ('' si no tiene o no se pudo traer). */
async function fotoReceta(r) {
  if (!r || !r.foto) return '';
  const k = r.id + ':' + r.foto;
  if (fotosMem.has(k)) return fotosMem.get(k);
  if (r.foto.startsWith('local-')) return '';
  const clave = '/__foto/' + encodeURIComponent(k);
  let url = '';
  try {
    const g = await (await caches.open(CACHE_FOTOS)).match(clave);
    if (g) url = await g.text();
  } catch (e) { /* sin almacenamiento */ }
  if (!url) {
    try { url = (await api('recetaFoto', { id: r.id })).foto || ''; } catch (e) { return ''; }
    if (url) {
      try { await (await caches.open(CACHE_FOTOS)).put(clave, new Response(url)); } catch (e) { /* sin almacenamiento */ }
    }
  }
  if (url) fotosMem.set(k, url);
  return url;
}

let cargandoFotos = false;
async function cargarFotosVisibles() {
  if (cargandoFotos) return;
  cargandoFotos = true;
  try {
    for (;;) {
      const el = document.querySelector('#lista-flia [data-foto]:not([data-intento])');
      if (!el) break;
      el.dataset.intento = '1';
      const url = await fotoReceta(app.recetasFlia.find((x) => x.id === el.dataset.foto));
      if (url && el.isConnected) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = url;
        el.replaceChildren(img);
      }
    }
  } finally { cargandoFotos = false; }
}

/** Palabra principal de un producto ("Arroz largo fino" → "arroz") para encontrarlo en una receta. */
function palabraClave(nombre) {
  const w = sinAcentos(nombre).split(/[^a-z0-9ñ]+/).filter((x) => x.length >= 3)[0] || '';
  return w.length > 4 ? w.replace(/s$/, '') : w;
}

function lineas(texto) {
  return String(texto || '').split('\n').map((l) => l.replace(/^\s*(\d+\s*[.)\-:]|[-•*·])\s*/, '').trim()).filter(Boolean);
}

function recetasFiltradas() {
  const q = sinAcentos(flia.filtro).split(/\s+/).filter(Boolean);
  let lista = app.recetasFlia.map((r) => ({ r, texto: sinAcentos(r.titulo + ' ' + r.ingredientes + ' ' + (r.notas || '') + ' ' + (r.categoria || '')), coin: [] }));
  if (q.length) lista = lista.filter((x) => q.every((w) => x.texto.includes(w)));
  if (flia.cat === '★') lista = lista.filter((x) => x.r.favorita);
  else if (flia.cat) lista = lista.filter((x) => claveCat(x.r.categoria || '') === flia.cat);
  const az = (a, b) => a.r.titulo.localeCompare(b.r.titulo);
  if (flia.con.length) {
    for (const x of lista) x.coin = flia.con.filter((n) => { const k = palabraClave(n); return k && x.texto.includes(k); });
    lista = lista.filter((x) => x.coin.length);
    return lista.sort((a, b) => b.coin.length - a.coin.length || az(a, b));
  }
  const fav = (x) => (x.r.favorita ? 0 : 1);
  if (flia.orden === 'fav') return lista.sort((a, b) => fav(a) - fav(b) || az(a, b));
  if (flia.orden === 'nuevas') return lista.sort((a, b) => String(b.r.creado || '').localeCompare(String(a.r.creado || '')) || az(a, b));
  if (flia.orden === 'cat') {
    return lista.sort((a, b) => {
      const ca = claveCat(a.r.categoria || '') || '￿';
      const cb = claveCat(b.r.categoria || '') || '￿';
      return ca.localeCompare(cb) || az(a, b);
    });
  }
  return lista.sort(az);
}

function renderChipsReceta() {
  const cats = categoriasUsadas();
  const favs = app.recetasFlia.filter((r) => r.favorita).length;
  if (flia.cat && flia.cat !== '★' && !cats.some((c) => c.clave === flia.cat)) flia.cat = '';
  if (flia.cat === '★' && !favs) flia.cat = '';
  const chips = [['', 'Todas ' + app.recetasFlia.length]];
  if (favs) chips.push(['★', '★ Favoritas ' + favs]);
  for (const c of cats) chips.push([c.clave, `${c.nombre} ${c.n}`]);
  // Con una sola categoría y sin favoritas, los filtros no aportan nada.
  $('#chips-receta').innerHTML = chips.length > 1
    ? chips.map(([k, t]) => `<button class="chip ${flia.cat === k ? 'activa' : ''}" data-cat="${esc(k)}">${esc(t)}</button>`).join('')
    : '';
  $('#orden-receta').value = flia.orden;
}

function renderFlia() {
  $$('.segmentos button').forEach((b) => b.classList.toggle('activa', b.dataset.sub === flia.sub));
  $('#sub-flia').hidden = flia.sub !== 'flia';
  $('#sub-ideas').hidden = flia.sub !== 'ideas';
  $('#aviso-receta-script').hidden = !app.recetasSinScript;
  renderChipsReceta();
  const f = $('#filtro-receta');
  f.hidden = !flia.con.length;
  if (flia.con.length) {
    const txt = flia.con.length > MUCHOS_INGREDIENTES ? `${flia.con.length} ingredientes` : flia.con.join(', ');
    f.innerHTML = `<span>Con <b>${esc(txt)}</b></span><button type="button" id="btn-quitar-filtro" aria-label="Quitar filtro">✕</button>`;
  }
  const lista = recetasFiltradas();
  const cont = $('#lista-flia');
  if (!app.recetasFlia.length) {
    cont.innerHTML = '<div class="vacio"><b>📖</b>Todavía no hay recetas. Tocá <b style="display:inline;font-size:inherit">＋ Nueva</b> para cargar la primera: esas que nos salen bien.</div>';
    return;
  }
  if (!lista.length) {
    cont.innerHTML = flia.con.length
      ? '<div class="vacio"><b>🤷</b>Ninguna receta nuestra usa esos ingredientes. Probá buscar en Google.</div>'
      : '<div class="vacio">No hay recetas que coincidan.</div>';
    return;
  }
  cont.innerHTML = lista.map(({ r, coin }) => {
    const n = lineas(r.ingredientes).length;
    const detalle = coin.length ? `<span class="coincide">Usa ${esc(coin.join(', '))}</span>`
      : [r.categoria ? esc(r.categoria) : '', `${n} ${n === 1 ? 'ingrediente' : 'ingredientes'}`].filter(Boolean).join(' · ');
    return `<div class="receta-fila">
      <button class="receta" data-receta="${esc(r.id)}">
        <span class="mini-foto" ${r.foto ? `data-foto="${esc(r.id)}"` : ''}>🍽️</span>
        <span class="datos"><b>${esc(r.titulo)}</b><small>${detalle}${r.usuario ? ' · ' + esc(r.usuario) : ''}</small></span>
      </button>
      <button class="estrella ${r.favorita ? 'si' : ''}" data-fav="${esc(r.id)}" aria-label="${r.favorita ? 'Quitar de favoritas' : 'Marcar como favorita'}">${r.favorita ? '★' : '☆'}</button>
    </div>`;
  }).join('');
  cargarFotosVisibles();
}

async function alternarFavorita(id) {
  const r = app.recetasFlia.find((x) => x.id === id);
  if (!r || !exigeScript(8)) return;
  await hacer('recetaFavorita', { id, favorita: !r.favorita }, null, true);
  mostrarFavDetalle();
}

function mostrarFavDetalle() {
  const r = app.recetasFlia.find((x) => x.id === flia.viendo);
  $('#rv-fav').textContent = r && r.favorita ? '★ Favorita' : '☆ Favorita';
}

async function abrirReceta(id) {
  const r = app.recetasFlia.find((x) => x.id === id);
  if (!r) return;
  flia.viendo = id;
  $('#rv-titulo').textContent = r.titulo;
  $('#rv-autor').textContent = r.usuario ? 'Cargada por ' + r.usuario : '';
  $('#rv-ingredientes').innerHTML = lineas(r.ingredientes).map((l) => `<li>${esc(l)}</li>`).join('') || '<li>—</li>';
  $('#rv-pasos').innerHTML = lineas(r.pasos).map((l) => `<li>${esc(l)}</li>`).join('') || '<li>—</li>';
  $('#rv-categoria').textContent = r.categoria || '';
  $('#rv-categoria').hidden = !r.categoria;
  mostrarFavDetalle();
  $('#rv-notas').textContent = r.notas || '';
  $('#rv-notas-caja').hidden = !r.notas;
  const img = $('#rv-foto');
  img.hidden = true;
  $('#dlg-receta').showModal();
  const url = await fotoReceta(r);
  if (url && flia.viendo === id) { img.src = url; img.hidden = false; }
}

function textoReceta(r) {
  return [r.titulo, '', 'Ingredientes:', ...lineas(r.ingredientes).map((l) => '• ' + l), '', 'Paso a paso:',
    ...lineas(r.pasos).map((l, i) => `${i + 1}. ${l}`), ...(r.notas ? ['', 'Notas: ' + r.notas] : [])].join('\n');
}

async function abrirFormReceta(r) {
  const f = $('#form-receta');
  flia.editando = r ? r.id : '';
  flia.foto = undefined;
  $('#rf-titulo-dlg').textContent = r ? 'Editar receta' : 'Nueva receta';
  f.id.value = r ? r.id : '';
  f.titulo.value = r ? r.titulo : '';
  f.ingredientes.value = r ? lineas(r.ingredientes).join('\n') : '';
  f.pasos.value = r ? lineas(r.pasos).join('\n') : '';
  f.notas.value = r ? r.notas || '' : '';
  f.categoria.value = r ? r.categoria || '' : '';
  const usadas = categoriasUsadas().map((c) => c.nombre);
  const base = CATEGORIAS_BASE.filter((c) => !usadas.some((u) => claveCat(u) === claveCat(c)));
  $('#cats-receta').innerHTML = [...usadas, ...base].map((c) => `<option value="${esc(c)}">`).join('');
  $('#rf-eliminar').hidden = !r;
  mostrarFotoForm(null);
  $('#dlg-receta-form').showModal();
  if (r && r.foto) {
    const url = await fotoReceta(r);
    if (url && flia.editando === r.id && flia.foto === undefined) mostrarFotoForm(url);
  }
}

function mostrarFotoForm(url) {
  const img = $('#rf-previa');
  img.hidden = !url;
  if (url) img.src = url;
  $('#rf-quitar-foto').hidden = !url;
  $('#rf-foto-txt').textContent = url ? 'Cambiar foto' : 'Agregar foto (opcional)';
}

/** Achica la foto para que entre en la planilla (lado largo 720 px, JPEG). */
async function reducirFoto(archivo) {
  const u = URL.createObjectURL(archivo);
  const im = await new Promise((ok, mal) => {
    const i = new Image();
    i.onload = () => ok(i);
    i.onerror = () => mal(new Error('No se pudo leer la foto'));
    i.src = u;
  }).finally(() => URL.revokeObjectURL(u));
  let d = '';
  for (const [lado, calidad] of [[720, 0.72], [600, 0.6], [480, 0.5]]) {
    const k = Math.min(1, lado / Math.max(im.naturalWidth, im.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(im.naturalWidth * k));
    c.height = Math.max(1, Math.round(im.naturalHeight * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(im, 0, 0, c.width, c.height);
    d = c.toDataURL('image/jpeg', calidad);
    if (d.length <= 150000) break;
  }
  return d;
}

async function guardarReceta(ev) {
  ev.preventDefault();
  if (!exigeScript(8)) return;
  const f = $('#form-receta');
  const datos = { titulo: f.titulo.value.trim(), ingredientes: f.ingredientes.value.trim(), pasos: f.pasos.value.trim(), notas: f.notas.value.trim(), categoria: f.categoria.value.trim() };
  if (!datos.titulo) { toast('Falta el título', true); return; }
  if (!datos.ingredientes && !datos.pasos) { toast('Cargá los ingredientes o el paso a paso', true); return; }
  if (flia.editando) datos.id = flia.editando;
  if (flia.foto !== undefined) datos.foto = flia.foto;
  $('#dlg-receta-form').close();
  await hacer('recetaGuardar', datos, 'Receta guardada ✓');
}

/** "2 berenjenas" → "berenjenas"; "1 taza de pan rallado" → "pan rallado" (se puede corregir a mano). */
function nombreIngrediente(linea) {
  const n = linea.replace(/^[\d\s\/.,½¼¾]+(kg|kilos?|gr?s?|litros?|lt?s?|ml|cc|tazas?|cucharad(?:a|ita)s?|cdas?|cdtas?|pizcas?|dientes?|latas?|paquetes?|unidades?|u)?\b\.?\s*(de\s+|del\s+)?/i, '').trim();
  return n || linea.trim();
}

function abrirComprasReceta() {
  const r = app.recetasFlia.find((x) => x.id === flia.viendo);
  if (!r) return;
  const tiene = (nombre) => {
    const k = palabraClave(nombre);
    return k && app.inventario.some((l) => Number(l.cantidad) > 0 && sinAcentos(l.nombre).includes(k));
  };
  $('#rc-lista').innerHTML = lineas(r.ingredientes).map((l) => {
    const nombre = nombreIngrediente(l);
    const ya = tiene(nombre);
    return `<div class="rc-fila"><input type="checkbox" ${ya ? '' : 'checked'}>
      <input type="text" maxlength="80" value="${esc(nombre)}">${ya ? '<small>ya tenés</small>' : ''}</div>`;
  }).join('');
  $('#dlg-receta-compras').showModal();
}

async function agregarComprasReceta() {
  if ((app.versionApi || 1) < 7) { toast('Primero hay que actualizar el script (ver Ajustes)', true); return; }
  const items = $$('#rc-lista .rc-fila').filter((f) => f.querySelector('[type=checkbox]').checked)
    .map((f) => ({ nombre: f.querySelector('[type=text]').value.trim() })).filter((i) => i.nombre);
  $('#dlg-receta-compras').close();
  if (!items.length) return;
  await hacer('compraImportar', { items }, `${items.length} ingrediente(s) en la lista de compras ✓`);
}

function conectarRecetasFlia() {
  $('#rv-compras').addEventListener('click', abrirComprasReceta);
  $('#rc-agregar').addEventListener('click', agregarComprasReceta);
  $$('.segmentos button').forEach((b) => b.addEventListener('click', () => { flia.sub = b.dataset.sub; renderFlia(); }));
  $('#buscar-receta').addEventListener('input', (e) => { flia.filtro = e.target.value; renderFlia(); });
  $('#btn-nueva-receta').addEventListener('click', () => abrirFormReceta(null));
  $('#filtro-receta').addEventListener('click', (e) => {
    if (e.target.closest('#btn-quitar-filtro')) { flia.con = []; renderFlia(); }
  });
  $('#lista-flia').addEventListener('click', (e) => {
    const fav = e.target.closest('[data-fav]');
    if (fav) { alternarFavorita(fav.dataset.fav); return; }
    const b = e.target.closest('[data-receta]');
    if (b) abrirReceta(b.dataset.receta);
  });
  $('#chips-receta').addEventListener('click', (e) => {
    const c = e.target.closest('[data-cat]');
    if (c) { flia.cat = c.dataset.cat; renderFlia(); }
  });
  $('#orden-receta').addEventListener('change', (e) => {
    flia.orden = e.target.value;
    guardarLS(LS_ORDEN_RECETAS, flia.orden);
    renderFlia();
  });
  $('#rv-fav').addEventListener('click', () => alternarFavorita(flia.viendo));
  $('#btn-recetas-flia').addEventListener('click', () => {
    flia.con = terminosReceta();
    flia.filtro = '';
    $('#buscar-receta').value = '';
    flia.sub = 'flia';
    renderFlia();
    window.scrollTo(0, 0);
  });
  // Al cocinar, tocar un ingrediente o un paso lo tacha.
  $('#dlg-receta').addEventListener('click', (e) => {
    const li = e.target.closest('#rv-ingredientes li, #rv-pasos li');
    if (li) li.classList.toggle('hecho');
  });
  $('#rv-editar').addEventListener('click', () => {
    const r = app.recetasFlia.find((x) => x.id === flia.viendo);
    $('#dlg-receta').close();
    if (r) abrirFormReceta(r);
  });
  $('#rv-compartir').addEventListener('click', () => {
    const r = app.recetasFlia.find((x) => x.id === flia.viendo);
    if (r) compartir(r.titulo, textoReceta(r));
  });
  $('#form-receta').addEventListener('submit', guardarReceta);
  $('#rf-archivo').addEventListener('change', async (e) => {
    const archivo = e.target.files[0];
    e.target.value = '';
    if (!archivo) return;
    try {
      flia.foto = await reducirFoto(archivo);
      mostrarFotoForm(flia.foto);
    } catch (err) { toast(err.message, true); }
  });
  $('#rf-quitar-foto').addEventListener('click', () => { flia.foto = ''; mostrarFotoForm(null); });
  $('#rf-eliminar').addEventListener('click', async () => {
    const r = app.recetasFlia.find((x) => x.id === flia.editando);
    if (!r || !confirm(`¿Borrar la receta "${r.titulo}" para toda la familia?`)) return;
    $('#dlg-receta-form').close();
    await hacer('recetaEliminar', { id: r.id }, 'Receta borrada');
  });
}

function render() {
  renderAlmacen();
  renderCompras();
  renderRecetas();
  renderFlia();
}

// ───────────────────────── Formulario de producto ─────────────────────────

function abrirItem(datos = {}, titulo) {
  const f = $('#form-item');
  f.reset();
  const editando = Boolean(datos.id);
  // Qué lote se está editando ('' = carga nueva). Se guarda aparte y se pisa SIEMPRE:
  // un campo oculto no se limpia con reset(), y quedaba el de la edición anterior.
  itemEditando = editando ? String(datos.id) : '';
  f.id.value = itemEditando;
  $('#dlg-item-titulo').textContent = titulo || (editando ? 'Editar producto' : 'Agregar producto');
  f.ubicacion.innerHTML = UBICACIONES.map((u) => `<option>${esc(u)}</option>`).join('');
  for (const campo of ['ean', 'nombre', 'marca', 'ubicacion']) {
    f[campo].value = datos[campo] !== undefined && datos[campo] !== null ? datos[campo] : '';
  }
  if (!f.ubicacion.value) f.ubicacion.value = UBICACIONES[0];
  const peso = leerPeso(datos.peso);
  if (peso) {
    f.pesoValor.value = numeroLindo(peso.valor);
    f.pesoUnidad.value = peso.unidad;
  }
  mostrarMinimo(f.nombre.value);
  $('#lotes-form').innerHTML = '';
  agregarFilaLote(datos.cantidad ?? 1, datos.vencimiento || '');
  // Al editar se cambia un solo lote; al cargar se pueden sumar varias fechas.
  $('#btn-otro-vto').hidden = editando;
  $('#btn-eliminar').hidden = !editando;
  $('#dlg-item').showModal();
  if (!f.nombre.value) f.nombre.focus();
}

/** Completa el campo "Pasar a compras cuando queden" según el nombre del producto. */
function mostrarMinimo(nombre) {
  const f = $('#form-item');
  let propio = (app.minimos || {})[claveCompra({ nombre })];
  // -1 es "no volver a comprar": se muestra con la casilla, no como número.
  f.noComprar.checked = propio === -1;
  f.minimo.disabled = propio === -1;
  if (propio === -1) propio = undefined;
  f.minimo.value = propio === undefined ? '' : propio;
  f.minimo.placeholder = String(app.umbral);
  $('#ayuda-minimo').textContent = propio === undefined
    ? `Vacío = el general (${app.umbral}). Se aplica a todos los "${nombre || 'productos'}" de cualquier marca.`
    : `Se aplica a todos los "${nombre}" de cualquier marca. Vacío = el general (${app.umbral}).`;
}

/** Agrega una fila "cantidad + vencimiento" al formulario. */
function agregarFilaLote(cantidad = 1, vencimiento = '') {
  const fila = document.createElement('div');
  fila.className = 'lote-fila';
  fila.innerHTML = `
    <div class="contador">
      <button type="button" data-paso="-1" aria-label="Restar">−</button>
      <input name="cantidad" type="number" min="0" step="1" required aria-label="Cantidad">
      <button type="button" data-paso="1" aria-label="Sumar">+</button>
    </div>
    <input name="vencimiento" type="date" aria-label="Vencimiento">
    <button type="button" class="quitar" data-quitar aria-label="Quitar esta fecha">✕</button>`;
  $('input[name=cantidad]', fila).value = cantidad;
  $('input[name=vencimiento]', fila).value = vencimiento;
  $('#lotes-form').appendChild(fila);
  actualizarBotonesQuitar();
  return fila;
}

function actualizarBotonesQuitar() {
  const filas = $$('#lotes-form .lote-fila');
  filas.forEach((f) => { $('[data-quitar]', f).disabled = filas.length < 2; });
}

async function guardarItem(ev) {
  ev.preventDefault();
  const f = ev.target;
  const fd = new FormData(f);
  const cantidades = fd.getAll('cantidad').map(Number);
  const vencimientos = fd.getAll('vencimiento');
  const datos = Object.fromEntries(fd);
  // El lote a editar sale de abrirItem, nunca de lo que haya quedado en el formulario.
  datos.id = itemEditando;
  if (!itemEditando) delete datos.id;
  const editando = Boolean(itemEditando);
  const valor = String(datos.pesoValor || '').trim();
  datos.peso = valor ? `${valor} ${datos.pesoUnidad}` : '';
  if (valor && !leerPeso(datos.peso)) return toast('El peso tiene que ser un número, por ejemplo 500 o 1,5', true);
  delete datos.pesoValor;
  delete datos.pesoUnidad;
  // El mínimo se manda solo si cambió (vacío = volver al general; -1 = "no volver a comprar").
  const noComprar = Boolean(datos.noComprar);
  delete datos.noComprar;
  const minimoNuevo = noComprar ? '-1' : String(datos.minimo ?? '').trim();
  const minimoActual = (app.minimos || {})[claveCompra(datos)];
  const sinCambio = minimoNuevo === '' ? minimoActual === undefined : Number(minimoNuevo) === minimoActual;
  if (sinCambio) delete datos.minimo;
  else datos.minimo = minimoNuevo === '' ? '' : Number(minimoNuevo) === -1 ? -1 : Math.max(0, Math.round(Number(minimoNuevo)));
  // Un script viejo guardaría el -1 como 0: mejor avisar antes.
  if ((datos.minimo === -1 || minimoActual === -1) && !sinCambio && !scriptAlDia(10)) return;

  let lotes = cantidades.map((c, i) => ({ cantidad: c, vencimiento: vencimientos[i] || '' }));
  if (editando) {
    Object.assign(datos, lotes[0]);
  } else {
    lotes = lotes.filter((l) => l.cantidad > 0);
    if (!lotes.length) return toast('La cantidad tiene que ser al menos 1', true);
    datos.lotes = lotes;
    Object.assign(datos, lotes[0]);
  }

  const boton = $('button[type=submit]', f);
  boton.disabled = true;
  let ok;
  if (!editando && lotes.length > 1 && app.versionApi < 2) {
    // El script publicado todavía es el viejo: se carga cada fecha por separado.
    ok = true;
    for (const l of lotes) {
      ok = await hacer('agregar', { ...datos, ...l, lotes: undefined });
      if (!ok) break;
    }
  } else {
    const antes = editando ? copiaLote(datos.id) : null;
    const borra = Boolean(antes) && Number(datos.cantidad) <= 0;
    ok = await hacer(editando ? 'actualizar' : 'agregar', datos, editando ? 'Guardado' : null, borra);
    // Guardar con cantidad 0 borra el lote: se ofrece volver atrás.
    if (ok && borra) ofrecerDeshacer(`Quedó en 0 y se sacó: ${antes.nombre}`, antes, Number(antes.cantidad));
  }
  boton.disabled = false;
  if (ok) $('#dlg-item').close();
}

// ───────────────────────── Escaneo ─────────────────────────

async function escanear() {
  const ean = await Escaner.abrir();
  if (!ean) return;
  const lotes = app.inventario.filter((i) => i.ean === ean)
    .sort((a, b) => (a.vencimiento || '9999') < (b.vencimiento || '9999') ? -1 : 1);

  if (lotes.length) {
    const total = lotes.reduce((s, l) => s + Number(l.cantidad), 0);
    $('#esc-nombre').textContent = lotes[0].nombre + (lotes[0].marca ? ' — ' + lotes[0].marca : '');
    $('#esc-detalle').textContent = `Hay ${total} en total. ` +
      (lotes[0].vencimiento ? `El que vence primero: ${fechaCorta(lotes[0].vencimiento)}.` : '');
    const dlg = $('#dlg-escaneo');
    $('#esc-usar').onclick = async () => {
      dlg.close();
      const antes = loteAConsumir(ean);
      const ok = await hacer('consumir', { ean }, null, true);
      if (ok && antes) {
        const quedan = totalPorNombre(antes.nombre);
        ofrecerDeshacer(`Usaste 1: ${antes.nombre}${quedan ? ` (quedan ${quedan})` : ' (no quedan más)'}`, antes, 1);
      }
    };
    $('#esc-agregar').onclick = () => {
      dlg.close();
      abrirItem({ ean, nombre: lotes[0].nombre, marca: lotes[0].marca, ubicacion: lotes[0].ubicacion, peso: lotes[0].peso }, 'Cargar stock');
    };
    dlg.showModal();
    return;
  }

  toast('Buscando producto…');
  // Se busca a la vez en el catálogo propio (planilla + Open Food Facts) y en el SEPA.
  const [deSepa, deLaPlanilla] = await Promise.all([
    buscarSepa(ean),
    api('buscar', { ean }).then((j) => j.producto || null).catch(() => null),
  ]);
  // Gana lo que la familia corrigió a mano; después el SEPA; después Open Food Facts.
  const producto = deLaPlanilla && deLaPlanilla.fuente === 'manual' ? deLaPlanilla : (deSepa || deLaPlanilla);
  abrirItem(
    // Si el producto no trae el contenido aparte, se busca en el nombre ("Aceite 900 ml").
    { ean, nombre: producto?.nombre || '', marca: producto?.marca || '', peso: producto?.presentacion || producto?.nombre || '' },
    producto ? 'Producto encontrado' : 'Producto nuevo: escribí el nombre'
  );
}

/**
 * Busca un código en el catálogo SEPA (productos de supermercados argentinos), publicado
 * junto a la app en sepa/<primeros 6 dígitos>.json.
 */
async function buscarSepa(ean) {
  const codigo = String(ean).replace(/\D/g, '').replace(/^0+/, '');
  if (codigo.length < 7) return null;
  try {
    const r = await fetch('sepa/' + codigo.slice(0, 6) + '.json');
    if (!r.ok) return null;
    const fila = (await r.json())[codigo];
    return fila ? { ean, nombre: fila[0], marca: fila[1] || '', presentacion: fila[2] || '', fuente: 'sepa' } : null;
  } catch (e) {
    return null;
  }
}

// ───────────────────────── Ajustes y link familiar ─────────────────────────

/** Quien administra ve la conexión y el link; sin conexión todavía, cualquiera puede configurarla. */
function esAdmin() { return !!config.admin; }

function aplicarRol() {
  const ver = esAdmin() || !config.url || !config.clave;
  $$('.solo-admin').forEach((e) => { e.hidden = !ver; });
  const nombre = (config.nombre || '').trim();
  $('#btn-sesion').hidden = !nombre;
  $('#sesion-nombre').textContent = nombre;
  $('#sesion-inicial').textContent = nombre ? nombre[0].toUpperCase() : '';
  $('#ajustes-nombre').textContent = nombre || '—';
  $('#ajustes-admin').hidden = !esAdmin();
}

function abrirSesion() {
  const dlg = $('#dlg-sesion');
  const f = $('#form-sesion');
  const fa = $('#form-admin');
  const sinNombre = !(config.nombre || '').trim();
  f.nombre.value = config.nombre || '';
  $('#sesion-titulo').textContent = sinNombre ? '¡Bienvenida/o! ¿Cómo te llamás?' : 'Mi sesión';
  // Sin nombre no se puede seguir: el botón Cerrar solo aparece cuando ya hay uno.
  $('#sesion-cerrar').hidden = sinNombre;
  fa.hidden = sinNombre || !config.url || !config.clave;
  $('#admin-entrar').hidden = esAdmin();
  $('#admin-activo').hidden = !esAdmin();
  $('#admin-error').hidden = true;
  fa.pin.value = fa.nuevo.value = fa.actual.value = '';
  if (!dlg.open) dlg.showModal();
}

function guardarSesion(ev) {
  ev.preventDefault();
  const nombre = ev.target.nombre.value.trim();
  if (!nombre) return;
  const eraNuevo = !(config.nombre || '').trim();
  config = { ...config, nombre };
  guardarLS(LS_CONFIG, config);
  aplicarRol();
  $('#dlg-sesion').close();
  toast('Listo, ' + nombre);
  if (eraNuevo && config.url && config.clave) refrescar();
}

async function entrarAdmin(ev) {
  ev.preventDefault();
  const pin = ev.target.pin.value.trim();
  if (!pin) return toast('Escribí el PIN', true);
  try {
    const j = await llamar('adminEntrar', { pin });
    config = { ...config, admin: true };
    guardarLS(LS_CONFIG, config);
    aplicarRol();
    $('#dlg-sesion').close();
    toast(j.primeraVez ? 'Ese PIN quedó como PIN de admin. Anotalo.' : 'Modo admin activado');
  } catch (e) {
    const err = $('#admin-error');
    err.textContent = /desconocida/i.test(e.message) ? 'Primero hay que actualizar el script (versión 9)' : e.message;
    err.hidden = false;
  }
}

async function cambiarPin() {
  const f = $('#form-admin');
  const actual = f.actual.value.trim(), nuevo = f.nuevo.value.trim();
  if (!actual || !nuevo) return toast('Completá el PIN actual y el nuevo', true);
  try {
    await llamar('adminEntrar', { pin: actual, nuevo });
    f.actual.value = f.nuevo.value = '';
    $('#dlg-sesion').close();
    toast('PIN cambiado');
  } catch (e) {
    $('#admin-error').textContent = e.message;
    $('#admin-error').hidden = false;
  }
}

function salirAdmin() {
  config = { ...config, admin: false };
  guardarLS(LS_CONFIG, config);
  aplicarRol();
  $('#dlg-sesion').close();
  toast('Saliste del modo admin');
}

function cargarAjustes() {
  const f = $('#form-ajustes');
  aplicarRol();
  f.url.value = config.url || '';
  f.clave.value = config.clave || '';
}

async function guardarAjustes(ev) {
  ev.preventDefault();
  const f = ev.target;
  config = { ...config, url: f.url.value.trim(), clave: f.clave.value.trim() };
  guardarLS(LS_CONFIG, config);
  try {
    await api('estado');
    toast('¡Conectado!');
    aplicarRol();
    if (!(config.nombre || '').trim()) abrirSesion();
    irA('almacen');
  } catch (e) {
    toast(e.message, true);
  }
}

function linkFamilia() {
  if (!config.url || !config.clave) return null;
  const datos = btoa(JSON.stringify({ u: config.url, c: config.clave }));
  return location.origin + location.pathname + '#conexion=' + encodeURIComponent(datos);
}

function leerLinkFamilia() {
  const m = location.hash.match(/conexion=([^&]+)/);
  if (!m) return false;
  history.replaceState(null, '', location.pathname);
  try {
    const d = JSON.parse(atob(decodeURIComponent(m[1])));
    config = { ...config, url: d.u, clave: d.c };
    guardarLS(LS_CONFIG, config);
    return true;
  } catch (e) {
    toast('El link de conexión no es válido', true);
    return false;
  }
}

async function compartir(titulo, texto, url) {
  if (navigator.share) {
    try { await navigator.share({ title: titulo, text: texto, url }); return; } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText([texto, url].filter(Boolean).join('\n'));
    toast('Copiado al portapapeles');
  } catch (e) {
    prompt('Copiá esto:', [texto, url].filter(Boolean).join('\n'));
  }
}

// ───────────────────────── Eventos ─────────────────────────

function conectarEventos() {
  $$('.pestanas button').forEach((b) => b.addEventListener('click', () => irA(b.dataset.vista)));
  $('#btn-refrescar').addEventListener('click', refrescar);

  $('#buscar').addEventListener('input', (e) => { app.busqueda = e.target.value; renderAlmacen(); });
  $('#chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-filtro]');
    if (b) { app.filtro = b.dataset.filtro; renderAlmacen(); }
  });

  $('#lista-almacen').addEventListener('click', (e) => {
    const sumar = e.target.closest('[data-sumar]');
    if (sumar) {
      const id = sumar.dataset.id;
      const delta = Number(sumar.dataset.sumar);
      const antes = copiaLote(id);
      const seTermina = antes && delta < 0 && Number(antes.cantidad) + delta <= 0;
      // Se ve al instante (ver OPTIMISTAS) y después se confirma con la planilla.
      hacer('sumar', { id, delta }, null, seTermina).then((ok) => {
        if (!ok) refrescar();
        // Si llegó a 0 el lote desaparece: se ofrece volver atrás.
        else if (seTermina) ofrecerDeshacer(`Se terminó: ${antes.nombre}`, antes, -delta);
      });
      return;
    }
    const cargar = e.target.closest('[data-cargar]');
    if (cargar) {
      const l = app.inventario.find((x) => x.id === cargar.dataset.cargar);
      if (l) abrirItem({ ean: l.ean, nombre: l.nombre, marca: l.marca, peso: l.peso, ubicacion: l.ubicacion }, 'Cargar más');
      return;
    }
    const editar = e.target.closest('[data-editar]');
    if (editar) {
      const lote = app.inventario.find((l) => l.id === editar.dataset.editar);
      if (lote) abrirItem(lote);
    }
  });

  $('#btn-escanear').addEventListener('click', escanear);
  $('#btn-agregar').addEventListener('click', () => abrirItem());

  const f = $('#form-item');
  f.addEventListener('submit', guardarItem);
  f.addEventListener('click', (e) => {
    const paso = e.target.closest('[data-paso]');
    if (paso) {
      const input = $('input[name=cantidad]', paso.closest('.contador'));
      input.value = Math.max(0, Number(input.value || 0) + Number(paso.dataset.paso));
      return;
    }
    const quitar = e.target.closest('[data-quitar]');
    if (quitar) {
      quitar.closest('.lote-fila').remove();
      actualizarBotonesQuitar();
    }
  });
  $('#btn-otro-vto').addEventListener('click', () => {
    const fila = agregarFilaLote(1, '');
    $('input[name=vencimiento]', fila).focus();
  });
  $('#btn-eliminar').addEventListener('click', async () => {
    if (!itemEditando) return;
    const antes = copiaLote(itemEditando);
    const texto = antes
      ? `¿Eliminar ${antes.nombre} (${antes.cantidad}${antes.vencimiento ? ', vence ' + fechaCorta(antes.vencimiento) : ''})? No se agrega a la lista de compras.`
      : '¿Eliminar este producto del inventario?';
    if (!confirm(texto)) return;
    if (await hacer('eliminar', { id: itemEditando }, null, true)) {
      $('#dlg-item').close();
      if (antes) ofrecerDeshacer(`Eliminado: ${antes.nombre}`, antes, Number(antes.cantidad));
    }
  });
  $$('[data-cerrar]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  // Compras
  const fc = $('#form-compra');
  llenarSelectRubro(fc.categoria, leerLS(LS_ULTIMO_RUBRO, 'Almacén'));
  // Si el producto ya tiene rubro recordado, se elige solo mientras se escribe.
  fc.nombre.addEventListener('input', () => {
    const r = rubroRecordado(fc.nombre.value.trim());
    if (r) fc.categoria.value = r;
  });
  fc.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nombre = fc.nombre.value.trim();
    const categoria = fc.categoria.value;
    if (!nombre) return;
    fc.nombre.value = '';
    guardarLS(LS_ULTIMO_RUBRO, categoria);
    if (!(await hacer('compraAgregar', { nombre, categoria }))) fc.nombre.value = nombre;
  });
  $('#btn-no-comprar').addEventListener('click', () => {
    const dlg = $('#dlg-rubro');
    const c = app.compras.find((x) => x.id === dlg.dataset.id);
    dlg.close();
    if (c) marcarNoComprar(c);
  });
  $('#lista-no-comprar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-volver-comprar]');
    if (b && scriptAlDia(10)) hacer('noComprar', { nombre: b.dataset.volverComprar, activo: false }, 'Listo: se vuelve a comprar');
  });
  $('#opciones-rubro').addEventListener('click', (e) => {
    const b = e.target.closest('[data-elegir-rubro]');
    if (!b) return;
    const dlg = $('#dlg-rubro');
    dlg.close();
    hacer('compraCategoria', { id: dlg.dataset.id, categoria: b.dataset.elegirRubro });
  });
  $('#btn-editar-rubros').addEventListener('click', abrirEditorRubros);
  $('#btn-guardar-rubros').addEventListener('click', guardarEditorRubros);
  $('#btn-nuevo-rubro').addEventListener('click', () => {
    $('#editor-rubros').insertAdjacentHTML('beforeend', filaEditorRubro({ nombre: '', emoji: '' }, 0));
    const filas = $$('#editor-rubros .fila-rubro');
    $('.nombre', filas[filas.length - 1]).focus();
  });
  $('#editor-rubros').addEventListener('click', (e) => {
    const q = e.target.closest('[data-quitar-rubro]');
    if (q) q.closest('.fila-rubro').remove();
  });
  $('#modo-orden').addEventListener('change', (e) => {
    guardarLS(LS_MODO_ORDEN, e.target.value);
    if (e.target.value === 'cantidad') ordenandoRubros = false;
    renderCompras();
  });
  $('#btn-ordenar').addEventListener('click', () => {
    ordenandoRubros = !ordenandoRubros;
    // Para mover a mano hace falta estar en "mi orden".
    if (ordenandoRubros && modoOrden() !== 'manual') {
      // Se parte del orden que se estaba viendo, para que no "salte".
      const vistos = comprasPorRubro(app.compras.filter((c) => !c.comprado)).map((g) => g.rubro.nombre).filter(Boolean);
      guardarLS(LS_ORDEN_RUBROS, vistos.concat(ordenRubros().filter((n) => !vistos.includes(n))));
      guardarLS(LS_MODO_ORDEN, 'manual');
    }
    renderCompras();
  });
  $('#lista-compras').addEventListener('click', (e) => {
    const mover = e.target.closest('[data-mover]');
    if (mover) { moverRubro(mover.dataset.mover, Number(mover.dataset.dir)); return; }
    const nombreCompra = e.target.closest('[data-rubro-de]');
    if (nombreCompra && !nombreCompra.closest('.hecha')) { abrirSelectorRubro(nombreCompra.dataset.rubroDe); return; }
    const marcar = e.target.closest('[data-marcar]');
    if (marcar) {
      hacer('compraMarcar', { id: marcar.dataset.marcar, comprado: marcar.checked }).then((ok) => { if (!ok) refrescar(); });
      return;
    }
    const borrar = e.target.closest('[data-borrar-compra]');
    if (borrar) { hacer('compraEliminar', { id: borrar.dataset.borrarCompra }); return; }
    const alAlmacen = e.target.closest('[data-al-almacen]');
    if (alAlmacen) {
      const c = app.compras.find((x) => x.id === alAlmacen.dataset.alAlmacen);
      const previo = c && app.inventario.find((i) => claveProducto(i) === claveProducto(c));
      if (c) abrirItem({ ean: c.ean, nombre: c.nombre, marca: previo?.marca, ubicacion: previo?.ubicacion, peso: previo?.peso, cantidad: c.cantidad }, 'Cargar al almacén');
    }
  });
  $('#btn-limpiar').addEventListener('click', borrarComprados);
  $('#btn-compartir').addEventListener('click', () => {
    compartir('Lista de compras', textoListaCompras());
  });

  // Ajustes
  $('#form-ajustes').addEventListener('submit', guardarAjustes);
  $('#btn-sesion').addEventListener('click', abrirSesion);
  $('#btn-sesion-ajustes').addEventListener('click', abrirSesion);
  $('#form-sesion').addEventListener('submit', guardarSesion);
  $('#form-admin').addEventListener('submit', entrarAdmin);
  $('#btn-cambiar-pin').addEventListener('click', cambiarPin);
  $('#btn-salir-admin').addEventListener('click', salirAdmin);
  // Sin nombre no se cierra con Esc.
  $('#dlg-sesion').addEventListener('cancel', (e) => { if (!(config.nombre || '').trim()) e.preventDefault(); });

  // Recetas
  $('#lista-recetas').addEventListener('change', (e) => {
    const c = e.target.closest('[data-ingrediente]');
    if (!c) return;
    recetas.tocado = true;
    if (c.checked) recetas.elegidos.add(c.dataset.ingrediente);
    else recetas.elegidos.delete(c.dataset.ingrediente);
    renderRecetas();
  });
  $('#buscar-ingrediente').addEventListener('input', (e) => { recetas.filtro = e.target.value; renderRecetas(); });
  $('#btn-recetas-google').addEventListener('click', () => buscarRecetas());
  $('#btn-ingr-todos').addEventListener('click', () => {
    const q = sinAcentos(recetas.filtro);
    const visibles = ingredientes().filter((i) => !q || sinAcentos(i.nombre).includes(q));
    recetas.tocado = true;
    // Con todo marcado, se desmarca todo (también lo que el filtro esconde); si no, se marca lo que se ve.
    if (visibles.length && visibles.every((i) => recetas.elegidos.has(i.clave))) recetas.elegidos.clear();
    else for (const i of visibles) recetas.elegidos.add(i.clave);
    renderRecetas();
  });
  const MSG_FAMILIA = 'Abrí este link en Chrome para conectarte al inventario del almacén:';
  $('#btn-link-whatsapp').addEventListener('click', () => {
    const url = linkFamilia();
    if (!url) return toast('Primero guardá la conexión', true);
    // wa.me abre la app de WhatsApp en el celular, o WhatsApp Web en la compu.
    window.open('https://wa.me/?text=' + encodeURIComponent(MSG_FAMILIA + '\n' + url), '_blank');
  });
  $('#btn-link-copiar').addEventListener('click', async () => {
    const url = linkFamilia();
    if (!url) return toast('Primero guardá la conexión', true);
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copiado. Pegalo en un mensaje privado.');
    } catch (e) {
      prompt('Copiá este link:', url);
    }
  });
  $('#btn-link-familia').hidden = !navigator.share;
  $('#btn-link-familia').addEventListener('click', () => {
    const url = linkFamilia();
    if (!url) return toast('Primero guardá la conexión', true);
    compartir('App del almacén', MSG_FAMILIA, url);
  });

  // Al volver a la app, traer cambios de otras personas.
  document.addEventListener('visibilitychange', () => {
    // Si se cierra o se deja la app mientras se puede deshacer, el borrado se hace ya.
    if (document.visibilityState !== 'visible') { confirmarBorrado(); return; }
    if (cola.length) enviarCola();
    else if (Date.now() - app.ultimaCarga > 30000) refrescar();
  });
  // Al volver internet, se mandan los cambios hechos sin conexión.
  window.addEventListener('online', () => enviarCola());
  setInterval(() => { if (cola.length && navigator.onLine !== false) enviarCola(); }, 30000);

  // El mínimo depende del nombre: se actualiza mientras se escribe.
  $('#form-item').nombre.addEventListener('input', (e) => mostrarMinimo(e.target.value.trim()));
  $('#form-item').noComprar.addEventListener('change', (e) => {
    const f = $('#form-item');
    f.minimo.disabled = e.target.checked;
    if (e.target.checked) f.minimo.value = '';
  });
}

// ───────────────────────── Inicio ─────────────────────────

function iniciar() {
  $('#version').textContent = VERSION;
  conectarEventos();
  conectarRecetasFlia();

  const cache = leerLS(LS_CACHE, null);
  if (cache) {
    app.inventario = cache.inventario || [];
    app.compras = cache.compras || [];
    app.recetasFlia = cache.recetas || [];
    app.umbral = cache.umbral ?? 1;
    app.minimos = cache.minimos || {};
    app.rubros = cache.rubros || {};
    app.categorias = cache.categorias || [];
    app.noComprar = cache.noComprar || [];
    app.versionApi = cache.versionApi;
  }
  render();
  actualizarIndicador();

  leerLinkFamilia();
  aplicarRol();
  if (!config.url || !config.clave) {
    // Primera vez de quien administra: configura la conexión a mano.
    irA('ajustes');
  } else if (!(config.nombre || '').trim()) {
    abrirSesion();
  } else {
    refrescar();
  }

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', iniciar);
