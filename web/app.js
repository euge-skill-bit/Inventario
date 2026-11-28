/* Inventario del Almacén — app web */
'use strict';

const VERSION = '0.3.0';
const UBICACIONES = ['Alacena', 'Heladera', 'Freezer', 'Otro'];
const DIAS_PRONTO = 7;
const LS_CONFIG = 'inv.config';
const LS_CACHE = 'inv.cache';

const $ = (sel, raiz = document) => raiz.querySelector(sel);
const $$ = (sel, raiz = document) => [...raiz.querySelectorAll(sel)];

const app = {
  inventario: [],
  compras: [],
  umbral: 1,
  filtro: 'todos',
  busqueda: '',
  vista: 'almacen',
  pendientes: 0,
  ultimaCarga: 0,
};

let config = leerLS(LS_CONFIG, {});

// ───────────────────────── Almacenamiento local ─────────────────────────

function leerLS(k, def) {
  try { return JSON.parse(localStorage.getItem(k)) || def; } catch (e) { return def; }
}
function guardarLS(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ }
}

// ───────────────────────── API ─────────────────────────

async function api(accion, datos = {}) {
  if (!config.url || !config.clave) {
    irA('ajustes');
    throw new Error('Primero configurá la conexión');
  }
  ocupado(1);
  try {
    let r;
    try {
      r = await fetch(config.url, {
        method: 'POST',
        // text/plain evita el "preflight" CORS, que Apps Script no soporta.
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ accion, datos, clave: config.clave, usuario: config.nombre || '' }),
      });
    } catch (e) {
      marcarOffline(true);
      throw new Error('Sin conexión con la planilla');
    }
    marcarOffline(false);
    if (!r.ok) throw new Error('El servidor respondió ' + r.status);
    let j;
    try { j = await r.json(); } catch (e) {
      throw new Error('Respuesta inesperada. Revisá que la dirección termine en /exec');
    }
    if (!j.ok) throw new Error(j.error || 'Error desconocido');
    if (j.inventario) aplicarEstado(j);
    return j;
  } finally {
    ocupado(-1);
  }
}

/** Ejecuta una acción mostrando el resultado o el error. Devuelve true si salió bien. */
async function hacer(accion, datos, mensajeOk) {
  try {
    const j = await api(accion, datos);
    if (j.mensaje || mensajeOk) toast(j.mensaje || mensajeOk);
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

function aplicarEstado(j) {
  app.inventario = j.inventario || [];
  app.compras = j.compras || [];
  app.umbral = j.umbral ?? 1;
  app.versionApi = j.version || 1;
  app.ultimaCarga = Date.now();
  guardarLS(LS_CACHE, { inventario: app.inventario, compras: app.compras, umbral: app.umbral });
  render();
}

async function refrescar() {
  if (!config.url) return;
  try {
    const j = await api('estado');
    if (j.mensaje) toast(j.mensaje);
  } catch (e) { toast(e.message, true); }
}

function ocupado(d) {
  app.pendientes += d;
  $('#btn-refrescar').classList.toggle('girando', app.pendientes > 0);
}

function marcarOffline(si) {
  $('#estado-red').hidden = !si;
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
function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', error);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, error ? 4500 : 2500);
}

// ───────────────────────── Navegación ─────────────────────────

function irA(vista) {
  app.vista = vista;
  $$('.vista').forEach((v) => { v.hidden = v.id !== 'vista-' + vista; });
  $$('.pestanas button').forEach((b) => b.classList.toggle('activa', b.dataset.vista === vista));
  $('#titulo').textContent = { almacen: 'Almacén', compras: 'Lista de compras', ajustes: 'Ajustes' }[vista];
  if (vista === 'ajustes') cargarAjustes();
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
        <span class="total ${g.total <= app.umbral ? 'poco' : ''}">${g.total} en total${(() => {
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

function renderCompras() {
  const pendientes = app.compras.filter((c) => !c.comprado);
  const hechas = app.compras.filter((c) => c.comprado);
  const badge = $('#badge-compras');
  badge.hidden = !pendientes.length;
  badge.textContent = pendientes.length;

  const fila = (c) => {
    const detalle = [c.origen === 'manual' ? '' : c.origen, c.usuario].filter(Boolean).join(' · ');
    return `
    <div class="compra ${c.comprado ? 'hecha' : ''}">
      <input type="checkbox" data-marcar="${esc(c.id)}" ${c.comprado ? 'checked' : ''} aria-label="Comprado">
      <div class="nombre"><span>${esc(c.nombre)}${Number(c.cantidad) > 1 ? ' ×' + Number(c.cantidad) : ''}</span>
        ${detalle ? `<small>${esc(detalle)}</small>` : ''}</div>
      ${c.comprado
        ? `<button class="mini" data-al-almacen="${esc(c.id)}">→ Almacén</button>`
        : `<button class="mini" data-borrar-compra="${esc(c.id)}" aria-label="Quitar">✕</button>`}
    </div>`;
  };

  let html = pendientes.length
    ? pendientes.map(fila).join('')
    : `<div class="vacio"><b>🛒</b>La lista está vacía.<br>Cuando quede 1 de algo, aparece acá solo.</div>`;
  if (hechas.length) html += `<h3 class="subtitulo">Comprado</h3>` + hechas.map(fila).join('');
  $('#lista-compras').innerHTML = html;
  $('#btn-limpiar').disabled = !hechas.length;
  $('#btn-compartir').disabled = !pendientes.length;
}

function render() {
  renderAlmacen();
  renderCompras();
}

// ───────────────────────── Formulario de producto ─────────────────────────

function abrirItem(datos = {}, titulo) {
  const f = $('#form-item');
  f.reset();
  const editando = Boolean(datos.id);
  $('#dlg-item-titulo').textContent = titulo || (editando ? 'Editar producto' : 'Agregar producto');
  f.ubicacion.innerHTML = UBICACIONES.map((u) => `<option>${esc(u)}</option>`).join('');
  for (const campo of ['id', 'ean', 'nombre', 'marca', 'ubicacion']) {
    if (datos[campo] !== undefined && datos[campo] !== '') f[campo].value = datos[campo];
  }
  const peso = leerPeso(datos.peso);
  if (peso) {
    f.pesoValor.value = numeroLindo(peso.valor);
    f.pesoUnidad.value = peso.unidad;
  }
  $('#lotes-form').innerHTML = '';
  agregarFilaLote(datos.cantidad ?? 1, datos.vencimiento || '');
  // Al editar se cambia un solo lote; al cargar se pueden sumar varias fechas.
  $('#btn-otro-vto').hidden = editando;
  $('#btn-eliminar').hidden = !editando;
  $('#dlg-item').showModal();
  if (!f.nombre.value) f.nombre.focus();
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
  const editando = Boolean(datos.id);
  const valor = String(datos.pesoValor || '').trim();
  datos.peso = valor ? `${valor} ${datos.pesoUnidad}` : '';
  if (valor && !leerPeso(datos.peso)) return toast('El peso tiene que ser un número, por ejemplo 500 o 1,5', true);
  delete datos.pesoValor;
  delete datos.pesoUnidad;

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
    ok = await hacer(editando ? 'actualizar' : 'agregar', datos, editando ? 'Guardado' : null);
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
    $('#esc-usar').onclick = async () => { dlg.close(); await hacer('consumir', { ean }); };
    $('#esc-agregar').onclick = () => {
      dlg.close();
      abrirItem({ ean, nombre: lotes[0].nombre, marca: lotes[0].marca, ubicacion: lotes[0].ubicacion, peso: lotes[0].peso }, 'Cargar stock');
    };
    dlg.showModal();
    return;
  }

  toast('Buscando producto…');
  let producto = null;
  try { producto = (await api('buscar', { ean })).producto; } catch (e) { toast(e.message, true); }
  abrirItem(
    // Si el producto no trae el contenido aparte, se busca en el nombre ("Aceite 900 ml").
    { ean, nombre: producto?.nombre || '', marca: producto?.marca || '', peso: producto?.presentacion || producto?.nombre || '' },
    producto ? 'Producto encontrado' : 'Producto nuevo: escribí el nombre'
  );
}

// ───────────────────────── Ajustes y link familiar ─────────────────────────

function cargarAjustes() {
  const f = $('#form-ajustes');
  f.nombre.value = config.nombre || '';
  f.url.value = config.url || '';
  f.clave.value = config.clave || '';
}

async function guardarAjustes(ev) {
  ev.preventDefault();
  const f = ev.target;
  config = { nombre: f.nombre.value.trim(), url: f.url.value.trim(), clave: f.clave.value.trim() };
  guardarLS(LS_CONFIG, config);
  try {
    await api('estado');
    toast('¡Conectado!');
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
      // Actualización optimista: se ve al instante y después se confirma con la planilla.
      const lote = app.inventario.find((l) => l.id === id);
      if (lote) {
        lote.cantidad = Number(lote.cantidad) + delta;
        if (lote.cantidad <= 0) app.inventario = app.inventario.filter((l) => l !== lote);
        renderAlmacen();
      }
      hacer('sumar', { id, delta }).then((ok) => { if (!ok) refrescar(); });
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
    if (!confirm('¿Eliminar este producto del inventario? (no se agrega a la lista de compras)')) return;
    if (await hacer('eliminar', { id: f.id.value }, 'Eliminado')) $('#dlg-item').close();
  });
  $$('[data-cerrar]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  // Compras
  $('#form-compra').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = e.target.nombre;
    const nombre = input.value.trim();
    if (!nombre) return;
    input.value = '';
    if (!(await hacer('compraAgregar', { nombre }))) input.value = nombre;
  });
  $('#lista-compras').addEventListener('click', (e) => {
    const marcar = e.target.closest('[data-marcar]');
    if (marcar) {
      const c = app.compras.find((x) => x.id === marcar.dataset.marcar);
      if (c) { c.comprado = marcar.checked ? 'sí' : ''; renderCompras(); }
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
  $('#btn-limpiar').addEventListener('click', () => hacer('comprasLimpiar', {}, 'Listo'));
  $('#btn-compartir').addEventListener('click', () => {
    const items = app.compras.filter((c) => !c.comprado)
      .map((c) => '• ' + c.nombre + (Number(c.cantidad) > 1 ? ' ×' + c.cantidad : ''));
    compartir('Lista del súper', 'Lista del súper:\n' + items.join('\n'));
  });

  // Ajustes
  $('#form-ajustes').addEventListener('submit', guardarAjustes);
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
    if (document.visibilityState === 'visible' && Date.now() - app.ultimaCarga > 30000) refrescar();
  });
}

// ───────────────────────── Inicio ─────────────────────────

function iniciar() {
  $('#version').textContent = VERSION;
  conectarEventos();

  const cache = leerLS(LS_CACHE, null);
  if (cache) { app.inventario = cache.inventario || []; app.compras = cache.compras || []; app.umbral = cache.umbral ?? 1; }
  render();

  const vinoPorLink = leerLinkFamilia();
  if (!config.url || !config.clave || !config.nombre) {
    irA('ajustes');
    if (vinoPorLink) toast('Escribí tu nombre y tocá Guardar');
  } else {
    refrescar();
  }

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', iniciar);
