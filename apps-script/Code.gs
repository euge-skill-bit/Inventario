/**
 * Inventario del Almacén — API en Google Apps Script.
 *
 * Este script va "pegado" a una planilla de Google Sheets
 * (Extensiones → Apps Script). La planilla es la base de datos y
 * la app web le habla a este script por HTTPS.
 *
 * Primera vez: ejecutar la función `setup` desde el editor.
 */

const CONFIG = {
  // Cuando el total de un producto baja a este número (o menos), pasa a la lista de compras.
  UMBRAL_COMPRA: 1,
  // El aviso por mail incluye lo que vence dentro de estos días.
  DIAS_AVISO: 7,
};

const HOJAS = {
  inventario: {
    nombre: 'Inventario',
    // Las columnas nuevas van siempre al final para no desordenar planillas existentes.
    cols: ['id', 'ean', 'nombre', 'marca', 'cantidad', 'vencimiento', 'ubicacion', 'alta', 'actualizado', 'usuario', 'peso'],
    texto: ['id', 'ean', 'vencimiento', 'peso'],
  },
  catalogo: {
    nombre: 'Catalogo',
    cols: ['ean', 'nombre', 'marca', 'presentacion', 'fuente', 'actualizado'],
    texto: ['ean'],
  },
  compras: {
    nombre: 'Compras',
    cols: ['id', 'ean', 'nombre', 'cantidad', 'agregado', 'comprado', 'origen', 'usuario', 'categoria'],
    texto: ['id', 'ean'],
  },
  // Rubros que usa la familia en la lista de compras (si está vacía, la app usa los de siempre).
  categorias: {
    nombre: 'Categorias',
    cols: ['nombre', 'emoji', 'actualizado', 'usuario'],
    texto: [],
  },
  // Rubro de la lista de compras que se recuerda por nombre de producto (Farmacia, Almacén…).
  rubros: {
    nombre: 'Rubros',
    cols: ['nombre', 'categoria', 'actualizado', 'usuario'],
    texto: [],
  },
  // Mínimo propio por nombre de producto (si no hay, se usa CONFIG.UMBRAL_COMPRA).
  minimos: {
    nombre: 'Minimos',
    cols: ['nombre', 'minimo', 'actualizado', 'usuario'],
    texto: [],
  },
  // Recetas de la familia. `ingredientes` y `pasos` llevan un renglón por cosa.
  recetas: {
    nombre: 'Recetas',
    cols: ['id', 'titulo', 'ingredientes', 'pasos', 'foto', 'creado', 'actualizado', 'usuario', 'notas', 'categoria', 'favorita'],
    texto: ['id', 'titulo', 'ingredientes', 'pasos', 'foto', 'notas', 'categoria', 'favorita'],
  },
  // Fotos de las recetas, ya reducidas por la app y partidas en pedazos (una celda admite ~50.000 letras).
  recetasFotos: {
    nombre: 'RecetasFotos',
    cols: ['id', 'parte', 'datos'],
    texto: ['id', 'parte', 'datos'],
  },
  // Registro de lo que se borra del inventario, para poder rastrear o recuperar.
  historial: {
    nombre: 'Historial',
    cols: ['fecha', 'accion', 'usuario', 'detalle'],
    texto: [],
  },
};

const ZONA = 'America/Argentina/Buenos_Aires';

// ───────────────────────── Instalación ─────────────────────────

/**
 * Devuelve la planilla de datos. Si el script está pegado a una planilla
 * (Extensiones → Apps Script) usa esa; si no, la que guardó `setup` en PLANILLA_ID.
 */
function planilla() {
  const activa = SpreadsheetApp.getActive();
  if (activa) return activa;
  const id = PropertiesService.getScriptProperties().getProperty('PLANILLA_ID');
  if (!id) throw new Error('No hay planilla configurada. Ejecutá setup desde el editor.');
  return SpreadsheetApp.openById(id);
}

/** Crea las hojas, genera la clave familiar y programa el aviso semanal. */
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!SpreadsheetApp.getActive() && !props.getProperty('PLANILLA_ID')) {
    // Script suelto (no pegado a una planilla): se crea una nueva.
    const nueva = SpreadsheetApp.create('Almacén');
    props.setProperty('PLANILLA_ID', nueva.getId());
    Logger.log('Se creó la planilla "Almacén": ' + nueva.getUrl());
  }
  const ss = planilla();
  Object.keys(HOJAS).forEach((k) => {
    const h = HOJAS[k];
    const sh = ss.getSheetByName(h.nombre) || ss.insertSheet(h.nombre);
    sh.getRange(1, 1, 1, h.cols.length).setValues([h.cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    // Columnas de texto: evita que Sheets convierta códigos (pierden ceros) o fechas.
    h.texto.forEach((c) => {
      const col = h.cols.indexOf(c) + 1;
      sh.getRange(1, col, sh.getMaxRows(), 1).setNumberFormat('@');
    });
  });
  const hoja1 = ss.getSheetByName('Hoja 1') || ss.getSheetByName('Sheet1');
  if (hoja1 && hoja1.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(hoja1);

  if (!props.getProperty('CLAVE')) {
    props.setProperty('CLAVE', Utilities.getUuid().replace(/-/g, '').slice(0, 10));
  }
  if (!props.getProperty('EMAILS')) {
    props.setProperty('EMAILS', Session.getEffectiveUser().getEmail());
  }

  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'avisarVencimientos')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('avisarVencimientos')
    .timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).create();

  Logger.log('Listo. Clave familiar: ' + props.getProperty('CLAVE'));
  Logger.log('Avisos de vencimiento a: ' + props.getProperty('EMAILS'));
}

// ───────────────────────── Entrada HTTP ─────────────────────────

function doGet() {
  return ContentService.createTextOutput('API del Inventario del Almacén funcionando.');
}

function doPost(e) {
  let pedido;
  try {
    pedido = JSON.parse(e.postData.contents);
  } catch (err) {
    return responder({ ok: false, error: 'Pedido inválido' });
  }
  const clave = PropertiesService.getScriptProperties().getProperty('CLAVE');
  if (!clave || pedido.clave !== clave) {
    return responder({ ok: false, error: 'Clave familiar incorrecta' });
  }
  const accion = ACCIONES[pedido.accion];
  if (!accion) return responder({ ok: false, error: 'Acción desconocida: ' + pedido.accion });

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    // Si la respuesta se perdió, la app manda el mismo pedido otra vez: no se vuelve a aplicar.
    const opId = String(pedido.opId || '').slice(0, 40);
    if (opId && leerPedidos().some((p) => p.id === opId)) {
      return responder(Object.assign({ ok: true, repetido: true }, estado()));
    }
    // `alias` junta qué id real recibió cada cosa que la app creó con un id temporal.
    const alias = {};
    const res = accion(pedido.datos || {}, String(pedido.usuario || '').slice(0, 40), alias);
    if (opId) anotarPedido(opId, alias);
    return responder(Object.assign({ ok: true }, res));
  } catch (err) {
    return responder({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

// ───────────────────────── Pedidos ya aplicados ─────────────────────────

/** Una propiedad del script admite hasta 9 KB: se guardan los últimos pedidos que entren. */
const MAX_PEDIDOS = 8500;

function leerPedidos() {
  return JSON.parse(PropertiesService.getScriptProperties().getProperty('PEDIDOS') || '[]');
}

function anotarPedido(id, alias) {
  const pedidos = leerPedidos();
  pedidos.push(Object.keys(alias).length ? { id, alias } : { id });
  while (JSON.stringify(pedidos).length > MAX_PEDIDOS) pedidos.shift();
  PropertiesService.getScriptProperties().setProperty('PEDIDOS', JSON.stringify(pedidos));
}

/** "tmp-abc" → el id que recibió en la planilla (si no se conoce, queda igual). */
function idReal(id) {
  if (String(id).indexOf('tmp-') !== 0) return String(id);
  const p = leerPedidos().find((x) => x.alias && x.alias[id]);
  return p ? p.alias[id] : String(id);
}

function responder(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ───────────────────────── Acciones ─────────────────────────

const ACCIONES = {
  /**
   * Al actualizar, saca de la lista lo que había entrado solo y ya no hace falta.
   * (Antes también agregaba lo que estaba en 1, y eso volvía a poner lo recién tildado como comprado:
   * agregar a la lista ya lo hacen las acciones que cambian el almacén.)
   */
  estado: () => {
    const sacados = limpiarCompras();
    return Object.assign(estado(), sacados ? { mensaje: sacados + ' producto(s) salieron de la lista porque ya no hacen falta' } : {});
  },

  /**
   * "No volver a comprar" un producto (por nombre): no entra más solo a la lista y se saca lo pendiente.
   * Con `activo: false` vuelve al mínimo general; con `volverALista` además lo agrega de nuevo (para deshacer).
   */
  noComprar: (d, usuario) => {
    const nombre = texto(d.nombre, 200);
    if (!nombre) throw new Error('Falta el nombre');
    const clave = claveCompra({ nombre });
    if (d.activo) {
      guardarMinimo(nombre, -1, usuario);
      leer('compras').filter((c) => !c.comprado && claveCompra(c) === clave).reverse()
        .forEach((c) => borrarFila('compras', c));
    } else {
      guardarMinimo(nombre, '', usuario);
      const yaEsta = leer('compras').some((c) => !c.comprado && claveCompra(c) === clave);
      if (d.volverALista && !yaEsta) {
        insertar('compras', {
          id: nuevoId(), ean: '', nombre, cantidad: 1, agregado: ahoraIso(), comprado: '',
          origen: 'manual', usuario, categoria: texto(d.categoria, 40) || rubroDe({ nombre }),
        });
      } else {
        revisarCompra({ nombre }, usuario);
      }
    }
    return estado();
  },

  /**
   * Entrada de quien administra. La primera vez que alguien manda un PIN, queda como el PIN de admin;
   * después hay que repetirlo. Con `nuevo` se cambia el PIN (hace falta el actual).
   */
  adminEntrar: (d) => {
    const props = PropertiesService.getScriptProperties();
    const pin = String(d.pin || '').trim();
    const actual = props.getProperty('ADMIN_PIN');
    if (pin.length < 4) throw new Error('El PIN tiene que tener al menos 4 caracteres');
    if (!actual) {
      props.setProperty('ADMIN_PIN', pin);
      return { admin: true, primeraVez: true };
    }
    if (pin !== actual) throw new Error('PIN incorrecto');
    const nuevo = String(d.nuevo || '').trim();
    if (nuevo) {
      if (nuevo.length < 4) throw new Error('El PIN nuevo tiene que tener al menos 4 caracteres');
      props.setProperty('ADMIN_PIN', nuevo);
    }
    return { admin: true, cambiado: !!nuevo };
  },

  /** Busca un código de barras: primero en el catálogo propio, después en Open Food Facts. */
  buscar: (d) => {
    const ean = limpiarEan(d.ean);
    if (!ean) throw new Error('Código de barras inválido');
    let producto = leer('catalogo').find((p) => p.ean === ean) || null;
    if (!producto) {
      producto = buscarOpenFoodFacts(ean);
      if (producto) guardarEnCatalogo(producto, true);
    }
    if (producto) delete producto._fila;
    return { producto };
  },

  /** Agrega stock. Si ya existe un lote igual (mismo producto, vencimiento y lugar) suma la cantidad. */
  /**
   * Agrega stock. Acepta `lotes: [{cantidad, vencimiento}, ...]` para cargar el mismo
   * producto con varias fechas de una vez (si no viene, usa cantidad y vencimiento sueltos).
   */
  agregar: (d, usuario, alias) => {
    const lotes = Array.isArray(d.lotes) && d.lotes.length ? d.lotes.slice(0, 30) : [d];
    // Se valida todo antes de escribir, para no dejar una carga a medias.
    const items = lotes.map((l) =>
      validarItem(Object.assign({}, d, { cantidad: l.cantidad, vencimiento: l.vencimiento || '' })));
    items.forEach((item, i) => {
      const id = agregarLote(item, usuario);
      if (lotes[i].tmpId) alias[lotes[i].tmpId] = id;
    });
    const item = items[0];
    if (d.minimo !== undefined) guardarMinimo(item.nombre, d.minimo, usuario);
    if (item.ean) {
      guardarEnCatalogo({ ean: item.ean, nombre: item.nombre, marca: item.marca, presentacion: item.peso, fuente: 'manual' }, false);
    }
    tacharDeCompras(item, usuario);
    if (d.minimo !== undefined) limpiarCompras();
    const total = items.reduce((s, i) => s + i.cantidad, 0);
    return Object.assign(estado(), {
      mensaje: 'Agregado: ' + item.nombre + (items.length > 1 ? ' (' + total + ' en ' + items.length + ' vencimientos)' : ''),
    });
  },

  /** Edita un lote. Si la cantidad queda en 0, se borra. */
  actualizar: (d, usuario) => {
    const fila = buscarPorId('inventario', d.id);
    // Protección: si cambian a la vez el nombre y el código de barras, no es una corrección
    // sino otro producto (versiones viejas de la app podían pisar así un producto existente).
    const cambiaNombre = d.nombre !== undefined && claveCompra({ nombre: d.nombre }) !== claveCompra(fila);
    const cambiaEan = d.ean !== undefined && (limpiarEan(d.ean) || '') !== (fila.ean || '');
    if (cambiaNombre && cambiaEan) {
      throw new Error('Para no pisar "' + fila.nombre + '", no se guardó. Actualizá la app (cerrala y abrila) y cargalo como producto nuevo.');
    }
    const antes = num(fila.cantidad);
    const nuevo = validarItem(Object.assign({}, fila, d), true);
    Object.assign(fila, nuevo, { actualizado: ahoraIso(), usuario });
    if (fila.cantidad <= 0) borrarFila('inventario', fila, usuario, 'quedó en 0 (editado)');
    else escribir('inventario', fila);
    if (d.minimo !== undefined) guardarMinimo(fila.nombre, d.minimo, usuario);
    if (fila.cantidad < antes || d.minimo !== undefined) revisarCompra(fila, usuario);
    if (d.minimo !== undefined) limpiarCompras();
    return estado();
  },

  /** Cambia el mínimo de un producto (por nombre). Vacío = usar el general. */
  minimo: (d, usuario) => {
    const nombre = texto(d.nombre, 80);
    if (!nombre) throw new Error('Falta el nombre');
    guardarMinimo(nombre, d.minimo, usuario);
    revisarCompra({ nombre }, usuario);
    limpiarCompras();
    return estado();
  },

  /** Suma o resta (delta) a un lote. */
  sumar: (d, usuario) => {
    const fila = buscarPorId('inventario', d.id);
    const delta = Math.round(num(d.delta));
    if (!delta) throw new Error('Cantidad inválida');
    fila.cantidad = num(fila.cantidad) + delta;
    fila.actualizado = ahoraIso();
    fila.usuario = usuario;
    if (fila.cantidad <= 0) borrarFila('inventario', fila, usuario, 'se terminó');
    else escribir('inventario', fila);
    if (delta < 0) revisarCompra(fila, usuario);
    return estado();
  },

  /** Descuenta 1 del lote que vence primero de ese código de barras. */
  consumir: (d, usuario) => {
    const ean = limpiarEan(d.ean);
    const lotes = leer('inventario')
      .filter((r) => r.ean === ean && num(r.cantidad) > 0)
      .sort((a, b) => (a.vencimiento || '9999') < (b.vencimiento || '9999') ? -1 : 1);
    if (!lotes.length) throw new Error('No hay stock de ese producto');
    const lote = lotes[0];
    lote.cantidad = num(lote.cantidad) - 1;
    lote.actualizado = ahoraIso();
    lote.usuario = usuario;
    if (lote.cantidad <= 0) borrarFila('inventario', lote, usuario, 'se terminó (escaneado)');
    else escribir('inventario', lote);
    revisarCompra(lote, usuario);
    return Object.assign(estado(), { mensaje: 'Usaste 1: ' + lote.nombre });
  },

  /** Borra un lote (para corregir errores; no lo agrega a compras). */
  eliminar: (d, usuario) => {
    borrarFila('inventario', buscarPorId('inventario', d.id), usuario, 'eliminado a mano');
    return estado();
  },

  compraAgregar: (d, usuario, alias) => {
    const nombre = texto(d.nombre, 200);
    if (!nombre) throw new Error('Falta el nombre');
    const categoria = texto(d.categoria, 30);
    if (categoria) guardarRubros([{ nombre, categoria }], usuario);
    const id = nuevoId();
    if (d.tmpId) alias[d.tmpId] = id;
    insertar('compras', {
      id, ean: limpiarEan(d.ean) || '', nombre,
      cantidad: Math.max(1, Math.round(num(d.cantidad) || 1)),
      agregado: ahoraIso(), comprado: '', origen: 'manual', usuario,
      categoria: categoria || rubroDe({ nombre }),
    });
    return estado();
  },

  /** Cambia el rubro de un producto de la lista; se recuerda para la próxima vez. */
  compraCategoria: (d, usuario) => {
    const fila = buscarPorId('compras', d.id);
    fila.categoria = texto(d.categoria, 30);
    escribir('compras', fila);
    guardarRubros([{ nombre: fila.nombre, categoria: fila.categoria }], usuario);
    return estado();
  },

  /**
   * Guarda la lista de rubros de la familia. `renombres` ({viejo: nuevo}) mueve los productos
   * al nombre nuevo; los rubros de `borrados` quedan vacíos en la lista ("sin rubro").
   */
  categoriasGuardar: (d, usuario) => {
    const vistos = new Set();
    const lista = (Array.isArray(d.lista) ? d.lista : []).slice(0, 60)
      .map((r) => ({ nombre: texto(r.nombre, 40), emoji: texto(r.emoji, 16) }))
      .filter((r) => {
        const k = claveCompra(r);
        if (!r.nombre || vistos.has(k)) return false;
        vistos.add(k);
        return true;
      });
    if (!lista.length) throw new Error('Tiene que quedar al menos un rubro');
    const sh = hoja('categorias');
    const cols = HOJAS.categorias.cols.length;
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, cols).clearContent();
    const ahora = ahoraIso();
    sh.getRange(2, 1, lista.length, cols).setValues(lista.map((r) => [r.nombre, r.emoji, ahora, usuario]));

    const cambios = Object.assign({}, d.renombres || {});
    (Array.isArray(d.borrados) ? d.borrados : []).forEach((b) => { cambios[b] = ''; });
    if (Object.keys(cambios).length) {
      ['compras', 'rubros'].forEach((k) => {
        leer(k).forEach((r) => {
          if (r.categoria && Object.prototype.hasOwnProperty.call(cambios, r.categoria)) {
            r.categoria = texto(cambios[r.categoria], 40);
            escribir(k, r);
          }
        });
      });
    }
    return estado();
  },

  /** Carga varios productos de una vez (por ejemplo, una lista pegada desde Google Keep). */
  compraImportar: (d, usuario, alias) => {
    const items = (Array.isArray(d.items) ? d.items : []).slice(0, 300);
    const pendientes = new Set(leer('compras').filter((c) => !c.comprado).map(claveCompra));
    const rubros = [];
    let cargados = 0;
    items.forEach((it) => {
      const nombre = texto(it.nombre, 200);
      const categoria = texto(it.categoria, 30);
      const clave = claveCompra({ nombre });
      if (!nombre || pendientes.has(clave)) return; // ya estaba en la lista
      pendientes.add(clave);
      const id = nuevoId();
      if (it.tmpId) alias[it.tmpId] = id;
      insertar('compras', {
        id, ean: '', nombre, cantidad: 1, agregado: ahoraIso(), comprado: '',
        origen: 'importado', usuario, categoria: categoria || rubroDe({ nombre }),
      });
      if (categoria) rubros.push({ nombre, categoria });
      cargados++;
    });
    guardarRubros(rubros, usuario);
    return Object.assign(estado(), {
      mensaje: cargados + ' producto(s) cargados en la lista' + (items.length > cargados ? ' (los repetidos se saltearon)' : ''),
    });
  },

  /** Recetas de la familia (sin fotos: cada foto se pide aparte con recetaFoto). */
  recetasListar: () => ({ recetas: listarRecetas() }),

  /**
   * Crea o edita una receta. `foto` es una imagen "data:image/..." ya reducida; si no viene
   * se deja la que estaba, y con '' se quita.
   */
  recetaGuardar: (d, usuario, alias) => {
    const titulo = texto(d.titulo, 120);
    if (!titulo) throw new Error('Falta el título de la receta');
    const ingredientes = texto(d.ingredientes, 8000);
    const pasos = texto(d.pasos, 15000);
    const notas = texto(d.notas, 3000);
    const categoria = texto(d.categoria, 30);
    if (!ingredientes && !pasos) throw new Error('Cargá los ingredientes o el paso a paso');
    const cambiaFoto = typeof d.foto === 'string';
    if (cambiaFoto && d.foto && (d.foto.indexOf('data:image/') !== 0 || d.foto.length > FOTO_MAX)) {
      throw new Error('La foto es muy pesada o no es una imagen');
    }
    const ahora = ahoraIso();
    let fila;
    if (d.id) {
      fila = buscarPorId('recetas', d.id);
    } else {
      fila = { id: 'r' + nuevoId().slice(0, 7), foto: '', creado: ahora };
      if (d.tmpId) alias[d.tmpId] = fila.id;
    }
    Object.assign(fila, { titulo, ingredientes, pasos, notas, categoria, actualizado: ahora, usuario });
    if (cambiaFoto) {
      guardarFoto(fila.id, d.foto);
      fila.foto = d.foto ? 'f' + nuevoId().slice(0, 7) : '';
    }
    escribirTexto('recetas', fila);
    return { recetas: listarRecetas() };
  },

  /** Marca o desmarca una receta como favorita (estrella), sin tocar nada más. */
  recetaFavorita: (d) => {
    const fila = buscarPorId('recetas', d.id);
    fila.favorita = d.favorita ? 'sí' : '';
    escribirTexto('recetas', fila);
    return { recetas: listarRecetas() };
  },

  recetaEliminar: (d, usuario) => {
    const fila = buscarPorId('recetas', d.id);
    borrarFoto(fila.id);
    borrarFila('recetas', fila);
    insertar('historial', { fecha: ahoraIso(), accion: 'receta borrada', usuario, detalle: fila.titulo });
    return { recetas: listarRecetas() };
  },

  /** La foto de una receta (se pide aparte porque pesa). */
  recetaFoto: (d) => {
    const sh = hoja('recetasFotos');
    const n = sh.getLastRow() - 1;
    const id = idReal(d.id);
    const partes = [];
    if (n >= 1) {
      sh.getRange(2, 1, n, 2).getValues().forEach((f, i) => {
        if (String(f[0]) === id) partes.push({ orden: Number(f[1]), fila: i + 2 });
      });
    }
    partes.sort((a, b) => a.orden - b.orden);
    const foto = partes.map((p) => String(sh.getRange(p.fila, 3, 1, 1).getValues()[0][0])).join('');
    return { foto };
  },

  compraMarcar: (d) => {
    const fila = buscarPorId('compras', d.id);
    fila.comprado = d.comprado ? ahoraIso() : '';
    escribir('compras', fila);
    return estado();
  },

  compraEliminar: (d) => {
    borrarFila('compras', buscarPorId('compras', d.id));
    return estado();
  },

  comprasLimpiar: () => {
    leer('compras').filter((c) => c.comprado).reverse().forEach((c) => borrarFila('compras', c));
    return estado();
  },
};

// ───────────────────────── Recetas ─────────────────────────

const FOTO_PARTE = 45000;
const FOTO_MAX = 200000;

function listarRecetas() {
  return leer('recetas').map((r) => ({
    id: r.id, titulo: r.titulo, ingredientes: r.ingredientes, pasos: r.pasos, notas: r.notas, foto: r.foto, usuario: r.usuario,
    categoria: r.categoria, favorita: r.favorita, creado: r.creado,
  }));
}

/** Escribe una fila como texto puro, para que Sheets no tome un "-2 huevos" o "=" como fórmula. */
function escribirTexto(k, o) {
  const sh = hoja(k);
  const fila = o._fila || sh.getLastRow() + 1;
  const rango = sh.getRange(fila, 1, 1, HOJAS[k].cols.length);
  rango.setNumberFormat('@');
  rango.setValues([aFila(k, o)]);
}

function borrarFoto(id) {
  const sh = hoja('recetasFotos');
  const n = sh.getLastRow() - 1;
  if (n < 1) return;
  const ids = sh.getRange(2, 1, n, 1).getValues();
  for (let i = n - 1; i >= 0; i--) if (String(ids[i][0]) === id) sh.deleteRow(i + 2);
}

function guardarFoto(id, datos) {
  borrarFoto(id);
  if (!datos) return;
  const sh = hoja('recetasFotos');
  const filas = [];
  for (let i = 0, p = 0; i < datos.length; i += FOTO_PARTE, p++) filas.push([id, p, datos.slice(i, i + FOTO_PARTE)]);
  const rango = sh.getRange(sh.getLastRow() + 1, 1, filas.length, 3);
  rango.setNumberFormat('@');
  rango.setValues(filas);
}

/** Suma a un lote igual (mismo producto, vencimiento, lugar y peso) o crea uno nuevo. */
function agregarLote(item, usuario) {
  const existente = leer('inventario').find((r) =>
    claveProducto(r) === claveProducto(item) &&
    r.vencimiento === item.vencimiento &&
    r.ubicacion === item.ubicacion &&
    r.peso === item.peso);
  const ahora = ahoraIso();
  if (existente) {
    existente.cantidad = num(existente.cantidad) + item.cantidad;
    existente.actualizado = ahora;
    existente.usuario = usuario;
    escribir('inventario', existente);
    return existente.id;
  }
  const id = nuevoId();
  insertar('inventario', Object.assign({}, item, { id, alta: ahora, actualizado: ahora, usuario }));
  return id;
}

// ───────────────────────── Lógica de compras ─────────────────────────

// Para las compras, los productos se agrupan por NOMBRE: "Leche entera" de dos marcas
// distintas cuenta como un solo producto, y aparece una sola vez en la lista.

/** "Leche Entera " → "leche entera" (sin acentos ni mayúsculas ni espacios de más). */
function claveCompra(r) {
  return String(r.nombre || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

function leerMinimos() {
  const m = new Map();
  leer('minimos').forEach((r) => {
    if (r.minimo !== '' && isFinite(Number(r.minimo))) m.set(claveCompra(r), Number(r.minimo));
  });
  return m;
}

/** A partir de cuántas unidades (o menos) un producto pasa a la lista de compras. */
function umbralDe(item, minimos) {
  const m = (minimos || leerMinimos()).get(claveCompra(item));
  return m === undefined ? CONFIG.UMBRAL_COMPRA : m;
}

function totalPorNombre(item) {
  const clave = claveCompra(item);
  return leer('inventario')
    .filter((r) => claveCompra(r) === clave)
    .reduce((s, r) => s + num(r.cantidad), 0);
}

/** Guarda (o borra, si viene vacío) el mínimo propio de un producto. */
function guardarMinimo(nombre, valor, usuario) {
  const clave = claveCompra({ nombre });
  if (!clave) return;
  const existente = leer('minimos').find((r) => claveCompra(r) === clave);
  const vacio = valor === '' || valor === null || valor === undefined;
  // -1 = "no volver a comprar"; cualquier otro número, 0 o más.
  const n = Number(valor) === -1 ? -1 : Math.max(0, Math.round(num(valor)));
  if (vacio) {
    if (existente) borrarFila('minimos', existente);
    return;
  }
  if (existente) {
    if (Number(existente.minimo) === n) return;
    Object.assign(existente, { minimo: n, actualizado: ahoraIso(), usuario });
    escribir('minimos', existente);
  } else {
    insertar('minimos', { nombre: texto(nombre, 200), minimo: n, actualizado: ahoraIso(), usuario });
  }
}

/** Si el total del producto (por nombre) quedó en su mínimo o menos, lo agrega a la lista. */
function revisarCompra(item, usuario) {
  const total = totalPorNombre(item);
  if (total > umbralDe(item)) return;
  const clave = claveCompra(item);
  const yaEsta = leer('compras').some((c) => !c.comprado && claveCompra(c) === clave);
  if (yaEsta) return;
  insertar('compras', {
    id: nuevoId(), ean: '', nombre: item.nombre, cantidad: 1,
    agregado: ahoraIso(), comprado: '', origen: total > 0 ? 'queda ' + total : 'se terminó', usuario,
    categoria: rubroDe(item),
  });
}

// ───────────────────────── Rubros de la lista de compras ─────────────────────────

function leerRubros() {
  const m = new Map();
  leer('rubros').forEach((r) => { if (r.categoria) m.set(claveCompra(r), r.categoria); });
  return m;
}

/** Rubro recordado para ese nombre; si no hay, se deduce de dónde se guarda en la casa. */
function rubroDe(item, rubros) {
  const recordado = (rubros || leerRubros()).get(claveCompra(item));
  if (recordado) return recordado;
  return { Heladera: 'Refrigerados', Freezer: 'Congelados', Alacena: 'Almacén' }[item.ubicacion] || '';
}

/** Recuerda el rubro de cada nombre (lee y escribe la hoja una sola vez). */
function guardarRubros(lista, usuario) {
  if (!lista.length) return;
  const existentes = leer('rubros');
  const porClave = new Map(existentes.map((r) => [claveCompra(r), r]));
  lista.forEach(({ nombre, categoria }) => {
    const clave = claveCompra({ nombre });
    if (!clave) return;
    const r = porClave.get(clave);
    if (r) {
      if (r.categoria === categoria) return;
      Object.assign(r, { categoria, actualizado: ahoraIso(), usuario });
      escribir('rubros', r);
    } else {
      const nuevo = { nombre: texto(nombre, 200), categoria, actualizado: ahoraIso(), usuario };
      insertar('rubros', nuevo);
      porClave.set(clave, nuevo);
    }
  });
}

/**
 * Después de cargar stock: si ahora hay más que el mínimo, tacha lo pendiente de la lista;
 * si sigue en el mínimo o menos (por ejemplo, cargaste 1), se asegura de que esté en la lista.
 */
function tacharDeCompras(item, usuario) {
  if (totalPorNombre(item) <= umbralDe(item)) {
    revisarCompra(item, usuario);
    return;
  }
  const clave = claveCompra(item);
  leer('compras')
    .filter((c) => !c.comprado && claveCompra(c) === clave)
    .forEach((c) => { c.comprado = ahoraIso(); escribir('compras', c); });
}

/**
 * Saca de la lista lo que entró solo (origen "queda N" / "se terminó") y ya no hace falta:
 * porque ahora hay más que su mínimo, o porque se marcó "no volver a comprar".
 * Lo agregado a mano y lo ya tildado como comprado no se toca. Devuelve cuántos sacó.
 */
function limpiarCompras() {
  const minimos = leerMinimos();
  const totales = new Map();
  leer('inventario').forEach((r) => {
    const k = claveCompra(r);
    totales.set(k, (totales.get(k) || 0) + num(r.cantidad));
  });
  const sobran = leer('compras').filter((c) => {
    if (c.comprado || !/^(queda|se terminó)/.test(String(c.origen))) return false;
    const k = claveCompra(c);
    const minimo = minimos.has(k) ? minimos.get(k) : CONFIG.UMBRAL_COMPRA;
    return minimo < 0 || (totales.get(k) || 0) > minimo;
  });
  sobran.reverse().forEach((c) => borrarFila('compras', c));
  return sobran.length;
}

// ───────────────────────── Aviso por mail ─────────────────────────

/** Se ejecuta solo cada lunes (lo programa `setup`). También se puede correr a mano. */
function avisarVencimientos() {
  const hoy = fecha(new Date());
  const limite = fecha(new Date(Date.now() + CONFIG.DIAS_AVISO * 864e5));
  const items = leer('inventario')
    .filter((r) => r.vencimiento && r.vencimiento <= limite)
    .sort((a, b) => (a.vencimiento < b.vencimiento ? -1 : 1));
  if (!items.length) return;
  const filas = items.map((r) => {
    const vencido = r.vencimiento < hoy;
    return '<tr><td>' + esc(r.nombre) + (r.marca ? ' <small>(' + esc(r.marca) + ')</small>' : '') +
      '</td><td>' + num(r.cantidad) + '</td><td style="color:' + (vencido ? '#b00020' : '#9a6700') + '">' +
      r.vencimiento.split('-').reverse().join('/') + (vencido ? ' (vencido)' : '') +
      '</td><td>' + esc(r.ubicacion || '') + '</td></tr>';
  }).join('');
  const destinatarios = PropertiesService.getScriptProperties().getProperty('EMAILS');
  if (!destinatarios) return;
  MailApp.sendEmail({
    to: destinatarios,
    subject: 'Almacén: ' + items.length + ' producto(s) por vencer',
    htmlBody: '<p>Esto vence en los próximos ' + CONFIG.DIAS_AVISO + ' días:</p>' +
      '<table cellpadding="6" border="1" style="border-collapse:collapse">' +
      '<tr><th>Producto</th><th>Cant.</th><th>Vence</th><th>Lugar</th></tr>' + filas + '</table>',
  });
}

// ───────────────────────── Open Food Facts ─────────────────────────

function buscarOpenFoodFacts(ean) {
  try {
    const url = 'https://world.openfoodfacts.org/api/v2/product/' + ean +
      '.json?fields=product_name,product_name_es,brands,quantity';
    const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { 'User-Agent': 'InventarioAlmacen/1.0' } });
    if (r.getResponseCode() !== 200) return null;
    const d = JSON.parse(r.getContentText());
    const p = d && d.status === 1 && d.product;
    const nombre = p && (p.product_name_es || p.product_name);
    if (!nombre) return null;
    return {
      ean, nombre: texto(nombre, 80),
      marca: texto(String(p.brands || '').split(',')[0], 40),
      // Si no trae el dato de contenido, se intenta sacar del nombre ("Aceite 900 ml").
      presentacion: normalizarPeso(p.quantity) || normalizarPeso(nombre) || texto(p.quantity || '', 30),
      fuente: 'openfoodfacts',
    };
  } catch (err) {
    return null;
  }
}

/** Guarda un producto en el catálogo. Con `soloSiFalta` no pisa uno existente. */
function guardarEnCatalogo(p, soloSiFalta) {
  const existente = leer('catalogo').find((c) => c.ean === p.ean);
  if (existente) {
    if (soloSiFalta) return;
    const presentacion = p.presentacion || existente.presentacion;
    if (existente.nombre === p.nombre && existente.marca === (p.marca || '') && existente.presentacion === presentacion) return;
    Object.assign(existente, { nombre: p.nombre, marca: p.marca || '', presentacion, fuente: p.fuente, actualizado: ahoraIso() });
    escribir('catalogo', existente);
  } else {
    insertar('catalogo', Object.assign({ presentacion: '' }, p, { actualizado: ahoraIso() }));
  }
}

// ───────────────────────── Acceso a la planilla ─────────────────────────

function estado() {
  const limpiar = (r) => { delete r._fila; return r; };
  return {
    inventario: leer('inventario').map(limpiar),
    compras: leer('compras').map(limpiar),
    umbral: CONFIG.UMBRAL_COMPRA,
    minimos: Object.fromEntries(leerMinimos()),
    // Nombres marcados "no volver a comprar" (mínimo -1), para mostrarlos y poder volver atrás.
    noComprar: leer('minimos').filter((r) => Number(r.minimo) < 0).map((r) => r.nombre),
    rubros: Object.fromEntries(leerRubros()),
    categorias: leer('categorias').map((r) => ({ nombre: r.nombre, emoji: r.emoji })),
    // La app usa este número para saber qué funciones tiene el script publicado.
    version: 10,
  };
}

function hoja(k) {
  const ss = planilla();
  const cols = HOJAS[k].cols;
  let sh = ss.getSheetByName(HOJAS[k].nombre);
  if (!sh) {
    // Hojas agregadas en versiones nuevas: se crean solas la primera vez.
    sh = ss.insertSheet(HOJAS[k].nombre);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    return sh;
  }
  // Si se agregaron columnas en una versión nueva, completa los títulos que falten.
  if (sh.getLastColumn() < cols.length) {
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  }
  return sh;
}

function leer(k) {
  const h = HOJAS[k];
  const sh = hoja(k);
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, h.cols.length).getValues()
    .map((fila, i) => {
      const o = { _fila: i + 2 };
      h.cols.forEach((c, j) => { o[c] = normalizar(c, fila[j]); });
      return o;
    })
    .filter((o) => h.cols.some((c) => o[c] !== '' && o[c] !== 0));
}

function normalizar(col, v) {
  if (v instanceof Date) return col === 'vencimiento' ? fecha(v) : v.toISOString();
  if (col === 'cantidad') return num(v);
  return v === null || v === undefined ? '' : String(v);
}

function aFila(k, o) {
  return HOJAS[k].cols.map((c) => (o[c] === undefined || o[c] === null ? '' : o[c]));
}

function insertar(k, o) {
  const sh = hoja(k);
  const fila = sh.getLastRow() + 1;
  sh.getRange(fila, 1, 1, HOJAS[k].cols.length).setValues([aFila(k, o)]);
}

function escribir(k, o) {
  hoja(k).getRange(o._fila, 1, 1, HOJAS[k].cols.length).setValues([aFila(k, o)]);
}

function borrarFila(k, o, usuario, motivo) {
  hoja(k).deleteRow(o._fila);
  if (k === 'inventario') {
    insertar('historial', {
      fecha: ahoraIso(), accion: motivo || 'borrado', usuario: usuario || '',
      detalle: [o.nombre, o.marca, o.peso, num(o.cantidad) > 0 ? 'cant. ' + num(o.cantidad) : '',
        o.vencimiento ? 'vence ' + o.vencimiento : '', o.ubicacion, o.ean].filter(Boolean).join(' · '),
    });
  }
}

function buscarPorId(k, id) {
  const buscado = idReal(id);
  const fila = leer(k).find((r) => r.id === buscado);
  if (!fila) throw new Error('No se encontró (puede que otra persona lo haya borrado). Actualizá la lista.');
  return fila;
}

// ───────────────────────── Utilidades ─────────────────────────

function validarItem(d, permitirCero) {
  const item = {
    ean: limpiarEan(d.ean) || '',
    nombre: texto(d.nombre, 80),
    marca: texto(d.marca, 40),
    cantidad: Math.round(num(d.cantidad)),
    vencimiento: /^\d{4}-\d{2}-\d{2}$/.test(d.vencimiento || '') ? d.vencimiento : '',
    ubicacion: texto(d.ubicacion, 30),
    peso: normalizarPeso(d.peso),
  };
  if (!item.nombre) throw new Error('Falta el nombre del producto');
  if (item.cantidad < (permitirCero ? 0 : 1)) throw new Error('La cantidad tiene que ser mayor a 0');
  return item;
}

/**
 * Lleva un peso o contenido a la forma "500 g", "1,5 kg", "900 ml" o "1 l".
 * Acepta variantes como "500gr", "1.5 Kg", "1 lt", "250 cc". Si no lo entiende, devuelve "".
 */
function normalizarPeso(v) {
  const m = String(v || '').toLowerCase().match(/(\d+(?:[.,]\d+)?)\s*(kg|kilos?|g|gr|grs|gramos?|ml|cc|l|lt|lts|litros?)\b/);
  if (!m) return '';
  const valor = Number(m[1].replace(',', '.'));
  if (!(valor > 0)) return '';
  const unidad = { kg: 'kg', kilo: 'kg', kilos: 'kg', g: 'g', gr: 'g', grs: 'g', gramo: 'g', gramos: 'g',
    ml: 'ml', cc: 'ml', l: 'l', lt: 'l', lts: 'l', litro: 'l', litros: 'l' }[m[2]];
  return String(Math.round(valor * 1000) / 1000).replace('.', ',') + ' ' + unidad;
}

function claveProducto(r) {
  return r.ean ? 'ean:' + r.ean : 'n:' + String(r.nombre || '').trim().toLowerCase();
}

function limpiarEan(v) {
  const s = String(v || '').replace(/\D/g, '');
  return s.length >= 6 && s.length <= 14 ? s : '';
}

function texto(v, max) {
  return String(v === undefined || v === null ? '' : v).trim().slice(0, max);
}

function num(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
}

function nuevoId() {
  return Utilities.getUuid().slice(0, 8);
}

/** Fecha y hora de Argentina ("2026-11-28 20:15:03"), para que en la planilla se lea la hora real. */
function ahoraIso() {
  return Utilities.formatDate(new Date(), ZONA, 'yyyy-MM-dd HH:mm:ss');
}

function fecha(d) {
  return Utilities.formatDate(d, ZONA, 'yyyy-MM-dd');
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
