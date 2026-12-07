# Provista — inventario del almacén (contexto para Claude)

PWA para el celular (Android) que lleva el inventario de la casa: productos, lotes con vencimiento y lista de compras automática. La usa **la familia** con una misma planilla de Google Sheets. El README.md explica la instalación y el uso; este archivo es lo que hay que saber para **modificar** la app.

## Reglas de trabajo (importante)

- **Idioma**: todo el texto visible y los comentarios en **español rioplatense** (vos, "tocá", "agregá"). Sin anglicismos innecesarios.
- **Gratis y simple de mantener**: la usuaria no tiene servidor propio ni quiere costos. No agregar dependencias de pago, bases de datos ni build.
- **Vanilla JS, sin build, sin framework, sin npm.** Los archivos se sirven tal cual desde `web/`.
- **En cada cambio de la app**: subir `VERSION` en `web/app.js` (línea 4, hoy `0.8.3`) y el número de `CACHE` en `web/sw.js` (hoy `almacen-v28`). Sin esto los celulares no se actualizan.
- **Si se toca `apps-script/Code.gs`**: subir `version` en `estado()` (hoy **10**), y que la app avise si el script publicado es viejo (`app.versionApi`, mensajes "Primero hay que actualizar el script"). Después hay que **decirle a la usuaria que pegue el script** (ver abajo); ella lo hace a mano, no hay deploy automático del script. Verificar con ella que lo pegó antes de asumirlo.
- **Compatibilidad hacia atrás**: puede haber celulares con app vieja y script nuevo (o al revés). Las columnas nuevas van **siempre al final** de `HOJAS[...].cols`; las hojas nuevas se crean solas (`hoja(k)`).
- **Datos reales**: la planilla de la usuaria tiene datos reales. Nunca borrar ni pisar masivamente; probar con `dev/servidor.js`.
- Commits en español, descriptivos, con versión (ej. "… (app 0.8.0, script v9)"). Se publica sola al pushear a `main`.

## Estructura

```
apps-script/Code.gs   Backend: Apps Script pegado a la planilla (doPost + ACCIONES)
apps-script/appsscript.json
web/index.html        Una sola página con pestañas y diálogos
web/app.js            Toda la lógica de la app (~2000 líneas, secciones con "// ───")
web/scanner.js        Lectura de códigos de barras (BarcodeDetector / fallback)
web/styles.css
web/sw.js             Service worker (cache de la app, del SEPA y de fotos)
web/sepa/*.json       Catálogo SEPA partido por los primeros 6 dígitos del EAN (~3600 archivos, ~4,5 MB)
tools/sepa.sh|js      Arman web/sepa/ desde el archivo del gobierno
dev/servidor.js       Servidor local que corre el MISMO Code.gs con una planilla simulada
.github/workflows/pages.yml  Publica web/ en GitHub Pages
```

Publicada en https://euge-skill-bit.github.io/Inventario/ (repo `euge-skill-bit/Inventario`). Marca actual: **Provista** (antes "Almacén").

## Arquitectura

- **Cliente → script**: `POST` JSON con `Content-Type: text/plain` (evita preflight CORS que Apps Script no soporta) a la URL `/exec`: `{ accion, datos, opId, clave, usuario }`. Respuesta `{ ok, ...estado }`; casi toda acción devuelve el estado completo (`estado()`).
- **Seguridad**: la "clave familiar" (propiedad `CLAVE`) valida cada pedido; la implementación es "Cualquier usuario". **Modo admin**: propiedad `ADMIN_PIN` (acción `adminEntrar`; la primera persona que manda un PIN lo fija). Conexión, clave y link de invitación solo se ven con el PIN.
- **Sin conexión**: las escrituras (set `ESCRITURAS` en app.js) van a una cola en localStorage (`inv.cola`) y se reenvían en orden. Cada operación lleva `opId`; el script anota los ya aplicados (`leerPedidos/anotarPedido`, límite ~9 KB de propiedad) para **no duplicar al reintentar**. Los ids temporales de lo creado offline se resuelven con `alias`/`idReal`. `OPTIMISTAS` se muestran antes de que responda la planilla.
- **Toda acción nueva** requiere tocar: `ACCIONES` en Code.gs, el set `ESCRITURAS` (y `OPTIMISTAS`/`OPS_RECETA` si corresponde) en app.js, el simulador si hace falta (`dev/servidor.js` ya ejecuta Code.gs tal cual), y subir `version`.
- **Hojas** (definidas en `HOJAS`): Inventario, Catalogo, Compras, Categorias (rubros editables), Rubros (rubro recordado por producto), Minimos, Recetas, RecetasFotos (foto reducida ~720 px y partida en celdas de 45k), Historial (productos borrados). Los opId ya aplicados se guardan en una propiedad del script, no en una hoja. Columnas de texto (`texto: [...]`) se fuerzan como texto para no perder ceros ni fechas.
- **Concurrencia**: `LockService` en `doPost` (todo pedido es serial).
- **localStorage**: `inv.config` (url, clave, nombre, pin), `inv.cache` (último estado), `inv.cola`; también el orden de rubros y de recetas **por celular**. Fotos de recetas en Cache API (`almacen-fotos`), SEPA en `almacen-sepa`; el SW no los borra al actualizar.

## Reglas de negocio que no hay que romper

- **Lotes**: un mismo producto (EAN) puede tener varias filas con vencimientos distintos. "Usé uno" descuenta del lote que vence primero.
- **Lista de compras**: un producto pasa a compras cuando su **total ≤ 1** (o su mínimo propio, hoja Minimos), **agrupando por NOMBRE (no por código)**: "Leche entera" de dos marcas suma como uno. Se tacha solo cuando se carga más que el mínimo.
- **Qué agrega y qué saca de compras** (script v10): agregan solo las acciones que cambian el almacén (`revisarCompra`/`tacharDeCompras`). Al actualizar (`estado`) **no se agrega nada**: `limpiarCompras` solo **saca** lo pendiente que entró solo (origen "queda N"/"se terminó") y ya no hace falta (total > mínimo, o "no volver a comprar"). Lo agregado a mano o ya tildado no se toca. (Antes `sincronizarCompras` agregaba en cada actualización y volvía a poner lo recién tildado como comprado.)
- **No volver a comprar**: mínimo **-1** en la hoja Minimos (acción `noComprar`; `estado().noComprar` trae los nombres). Nunca entra solo a la lista.
- **Respuestas viejas** (app 0.8.1): cada pedido lleva número (`ultimoPedido`/`ultimoCambio`); si después empezó otro cambio, la respuesta no se aplica, para que al tildar rápido nada "salte" de vuelta.
- **Colores**: rojo = vencido o vence hoy; amarillo = ≤ 7 días.
- **Rubros**: el orden de los grupos NO es fijo: cada persona lo cambia según urgencia (↑↓ o "más productos primero"), guardado en su celular. Al **elegir** un rubro (selector, ventana, editor) va en orden alfabético. Rubros vacíos no se muestran en la lista pero siempre se pueden elegir. Keep fue reemplazado (se quitó el import).
- **Recetas flia**: categorías de texto libre + chips, estrella de favoritas **compartida**, orden por celular, notas, "pasar ingredientes a compras". **Buscar recetas**: ingredientes del almacén (pre-marca los que vencen en ≤14 días), busca en **Google** (se quitó Cookpad por pedido), un solo botón Todos/Ninguno en cabecera fija.
- **Bug histórico grave** (0.4.3): un id oculto del formulario no se limpiaba y una carga nueva pisaba el último producto editado. Al tocar el formulario de producto (`itemEditando`), revisar que cada alta limpie el id. Se probó con 49 combinaciones.
- Búsqueda de datos del producto, en orden: hoja Catalogo → catálogo SEPA local → Open Food Facts.

## Probar

```bash
node dev/servidor.js     # sirve la app y simula la planilla con el mismo Code.gs
```

- Conexión en Ajustes: URL `http://localhost:8080/api` (o `http://127.0.0.1:8080`), clave `prueba`. Datos en `dev/datos-prueba.json` (ignorado por git; borrarlo para empezar de cero).
- En el **navegador integrado de Claude `localhost` está bloqueado: usar `http://127.0.0.1:8080`**, y **borrar el service worker / caches antes** de recargar, si no sirve la versión vieja.
- EAN de prueba que simulan Open Food Facts: `7790070410122`, `7790580123456`, `7791234567890`, `7790001112223`.
- No hay test suite automatizada; se verifica a mano y con el simulador. Al tocar lógica de formulario/cola, probar alta, edición, offline→online y reintento duplicado.

## Publicar y actualizar

- **App**: `git push` a `main` → el workflow publica `web/` en GitHub Pages. Si falla un deploy, reintentar con `workflow_dispatch`; **NO** usar `gh run rerun --failed` (duplica el artifact).
- **Script**: la usuaria pega `Code.gs` en el **MISMO** proyecto de Apps Script (*Almacén API*) → *Implementar → Administrar implementaciones → ✏️ → Nueva versión*. **No** correr `setup` ni hacer "Nueva implementación" (cambiaría la URL, o crearía otra planilla con otra clave).
- **Catálogo SEPA**: el servidor del gobierno da 403 a GitHub, así que se renueva localmente: `bash tools/sepa.sh && git add web/sepa && git commit -m "Catálogo SEPA actualizado" && git push` (~330 MB de descarga, requiere curl, unzip y node).
- El aviso de vencimientos por mail corre los lunes (trigger creado por `setup`); destinatarios en la propiedad `EMAILS`.

## Estado

Versiones: app 0.8.3, script v10 (lista de compras: lo tildado ya no vuelve, "no volver a comprar", limpieza de lo que ya no hace falta). La app se considera bastante completa; los cambios próximos deberían ser chicos y cuidadosos con los datos de la familia. Tras cambios en el script, confirmar con la usuaria que pegó la versión nueva.
