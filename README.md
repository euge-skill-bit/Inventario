# Provista

App para el celular (Android) que lleva el inventario de la casa: productos, cantidades,
vencimientos y lista de compras automática. Los datos quedan en una planilla de Google Sheets
compartida por la familia. Todo gratis.

```
apps-script/   → el "servidor": código que va pegado a la planilla (Code.gs)
web/           → la app que se instala en el celular
tools/         → arma el catálogo SEPA (lo corre GitHub al publicar)
dev/           → servidor de prueba local (simula la planilla, no hace falta Google)
```

## Qué hace

- **Agregar** productos escaneando el código de barras o a mano. El nombre, la marca y el contenido se buscan en:
  1. lo que la familia ya cargó o corrigió (hoja *Catalogo*),
  2. el **catálogo SEPA** (Precios Claros, ~80.000 productos de supermercados argentinos),
  3. Open Food Facts.
- **Lotes con vencimiento**: el mismo producto puede tener varias filas con fechas distintas, y se pueden cargar varias de una vez.
- **Colores**: rojo = vencido o vence hoy, amarillo = vence en 7 días o menos.
- **Usé uno**: escaneás algo que ya está y descuenta 1 del lote que vence primero.
- **Lista de compras automática**: cuando de un producto quedan **1 o menos** (o su mínimo propio), pasa a la lista.
  Para esto los productos se agrupan **por nombre**: "Leche entera" de dos marcas cuenta como uno solo.
  Cuando cargás más que el mínimo, se tacha solo.
- **Rubros en la lista de compras** (como en Google Keep: Farmacia, Almacén, Ferretería…), con orden propio en cada celular, rubros editables por la familia (hoja *Categorias*) y "Compartir" agrupado (hoja *Rubros* recuerda el rubro de cada producto).
- **Recetas flia**: recetario de la familia (título, foto opcional, ingredientes y paso a paso) con buscador por nombre o ingrediente (hojas *Recetas* y *RecetasFotos*). En *Buscar recetas* se tildan ingredientes del almacén y se busca en Google o entre nuestras recetas.
- **Mínimo por producto**: en el formulario, "Pasar a compras cuando queden" (hoja *Minimos*).
- **Sin conexión**: los cambios se guardan en el celular y se envían solos al volver internet.
- **Historial**: cada producto que se borra queda anotado en la hoja *Historial* (qué, quién y cuándo).
- **Compartir lista** por WhatsApp, Keep, etc.
- **Varias personas**: cada una pone su nombre y se registra quién hizo cada cambio (se ve arriba a la derecha).
- **Modo admin**: la conexión, la clave y el link para sumar gente solo se ven con un PIN de admin (tocar el nombre → Administración). La primera persona que pone un PIN lo deja como PIN de admin. Hay que pegar el script v9.
- **Aviso por mail** todos los lunes con lo que vence en los próximos 7 días.

## Catálogo SEPA

[tools/sepa.sh](tools/sepa.sh) descarga el último archivo diario del
[SEPA](https://datos.produccion.gob.ar/dataset/sepa-precios) (~330 MB), y
[tools/sepa.js](tools/sepa.js) se queda con nombre, marca y contenido por código de barras y lo
guarda en archivos chicos `web/sepa/<6 dígitos>.json` (~4,5 MB en total), que quedan guardados
en el repositorio. GitHub intenta renovarlo el día 1 de cada mes, pero el servidor del SEPA suele
rechazar las descargas desde GitHub. Para renovarlo desde la compu:

```bash
bash tools/sepa.sh && git add web/sepa && git commit -m "Catálogo SEPA actualizado" && git push
```

## Instalación (una sola vez, ~15 minutos)

### 1. Crear la planilla y el script

1. Entrá a [sheets.new](https://sheets.new) y creá una planilla. Ponele de nombre, por ejemplo, *Almacén*.
2. Menú **Extensiones → Apps Script**.
3. Borrá lo que hay en `Código.gs` y pegá todo el contenido de [apps-script/Code.gs](apps-script/Code.gs). Guardá (💾).
4. Arriba, en el selector de funciones, elegí **`setup`** y tocá **Ejecutar**.
   - Google va a pedir permisos: *Revisar permisos* → tu cuenta → *Configuración avanzada* →
     *Ir a (proyecto) (no seguro)* → *Permitir*. Dice "no seguro" porque el script es tuyo y no está verificado por Google.
5. Abajo, en el **registro de ejecución**, aparece la **clave familiar**. Anotala.

### 2. Publicar la API

1. En Apps Script: **Implementar → Nueva implementación**.
2. Tipo (⚙️): **Aplicación web**.
3. *Ejecutar como*: **Yo**. *Quién tiene acceso*: **Cualquier usuario**.
4. **Implementar** y copiá la **URL de la aplicación web** (termina en `/exec`).

> "Cualquier usuario" es necesario para que la app pueda conectarse sin pedir login a cada uno.
> Lo que protege los datos es la clave familiar: no compartas la URL junto con la clave en público.

### 3. Subir la app a internet (GitHub Pages, gratis)

La cámara del celular solo funciona en páginas con `https`, por eso hay que publicarla.
Este proyecto está en <https://github.com/euge-skill-bit/Inventario> y la app se publica sola en
**<https://euge-skill-bit.github.io/Inventario/>** cada vez que se sube un cambio en `web/`
(lo hace el flujo [.github/workflows/pages.yml](.github/workflows/pages.yml)).

Para subir cambios desde esta carpeta:

```bash
git add -A && git commit -m "Descripción del cambio" && git push
```

(Alternativa sin GitHub: [Netlify Drop](https://app.netlify.com/drop), arrastrando la carpeta `web/`.)

### 4. Instalar en el celular

1. Abrí la dirección de la app en **Chrome** del celular.
2. Andá a **Ajustes**, completá tu nombre, la URL `/exec` y la clave familiar → **Guardar y probar**.
3. Menú de Chrome (⋮) → **Agregar a pantalla principal / Instalar app**.
4. En **Ajustes → Compartir link de conexión**, mandale el link a cada persona de la familia.
   Al abrirlo solo tienen que poner su nombre.

## Cambiar algo más adelante

- **Código del script**: después de editar `Code.gs`, hay que ir a **Implementar → Administrar implementaciones →
  ✏️ Editar → Versión: Nueva versión → Implementar**. Así la URL sigue siendo la misma. (Si hacés "Nueva implementación", cambia la URL.)
- **Umbral de compras o días de aviso**: al principio de `Code.gs`, en `CONFIG`.
- **Quién recibe el mail de vencimientos**: en Apps Script, *Configuración del proyecto (⚙️) → Propiedades del script → `EMAILS`*
  (varias direcciones separadas por coma).
- **App web**: subí los archivos nuevos a GitHub y aumentá el número de `CACHE` en `web/sw.js` para que los celulares la actualicen.

## Límites de la cuenta gratuita de Google

Apps Script es gratis con cualquier Gmail. Tiene cuotas diarias (por ejemplo, 20.000 consultas a internet
y 100 destinatarios de mail por día) que para un uso familiar no se alcanzan. Si se superaran, el script
deja de responder hasta el día siguiente; nunca cobra.

## Probar en la computadora (sin Google)

Con [Node.js](https://nodejs.org) instalado:

```bash
node dev/servidor.js
```

Abrí <http://localhost:8080>, y en Ajustes poné URL `http://localhost:8080/api` y clave `prueba`.
Usa el mismo `Code.gs` con una planilla simulada guardada en `dev/datos-prueba.json`.
Los códigos `7790070410122`, `7790580123456` y `7791234567890` simulan productos encontrados.

## Importante al actualizar el script

Pegá el código nuevo **en el mismo proyecto de Apps Script** (*Almacén API*) y publicá una
**nueva versión** de la implementación existente. Si se pega en un proyecto nuevo y se ejecuta
`setup`, se crea otra planilla vacía con otra clave, y la app queda conectada a esa.
