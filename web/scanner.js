/**
 * Lector de códigos de barras con la cámara.
 * Usa el lector nativo de Chrome (BarcodeDetector) y, si el teléfono no lo tiene,
 * carga la librería html5-qrcode como respaldo.
 *
 * Escaner.abrir() → Promise<string|null> (el código leído, o null si se canceló).
 */
const Escaner = (() => {
  const FORMATOS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
  const RESPALDO_URL = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
  const LS_CAMARA = 'inv.camara';
  const LS_LECTOR = 'inv.lector';
  const SEGUNDOS_AYUDA = 8;
  // Si el lector del teléfono no encuentra nada en este tiempo, se pasa solo al alternativo.
  const SEGUNDOS_CAMBIO_AUTO = 6;

  let resolver = null;
  let stream = null;
  let track = null;
  let timer = null;
  let respaldo = null;
  let motor = '';
  let camaras = [];
  let camaraActual = null;
  let linterna = false;
  let inicio = 0;
  let cuadros = 0;
  let ultimoError = '';
  let nativoOk = false;
  let cambioAutoHecho = false;
  let cambiando = false;

  const $ = (id) => document.getElementById(id);

  function leerLS(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function guardarLS(k, v) {
    try { localStorage.setItem(k, v); } catch (e) { /* sin almacenamiento */ }
  }
  const leerCamaraGuardada = () => leerLS(LS_CAMARA);
  const guardarCamara = (id) => guardarLS(LS_CAMARA, id);

  async function abrir() {
    if (resolver) return null;
    $('camara').hidden = false;
    $('camara-msg').textContent = 'Apuntá al código de barras';
    $('camara-diag').textContent = '';
    $('cam-linterna').hidden = true;
    $('cam-cambiar').hidden = true;
    $('cam-lector').hidden = true;
    cambioAutoHecho = false;
    const promesa = new Promise((r) => { resolver = r; });
    try {
      nativoOk = await nativoDisponible();
      // Se usa el lector que funcionó la última vez; si no hay registro, el del teléfono.
      motor = nativoOk && leerLS(LS_LECTOR) !== 'respaldo' ? 'nativo' : 'respaldo';
      $('cam-lector').hidden = !nativoOk;
      await iniciar(leerCamaraGuardada());
    } catch (err) {
      console.error(err);
      $('camara-msg').textContent = err && err.name === 'NotAllowedError'
        ? 'No hay permiso para usar la cámara. Podés escribir el código.'
        : 'No se pudo abrir la cámara. Podés escribir el código.';
      $('camara-diag').textContent = String((err && (err.name + ': ' + err.message)) || err);
    }
    return promesa;
  }

  async function nativoDisponible() {
    if (!('BarcodeDetector' in window)) return false;
    try {
      const soportados = await BarcodeDetector.getSupportedFormats();
      return FORMATOS.some((f) => soportados.includes(f));
    } catch (e) {
      return false;
    }
  }

  /** Abre la cámara (la guardada si existe, si no la trasera) con el motor elegido. */
  async function iniciar(deviceId) {
    cuadros = 0;
    ultimoError = '';
    inicio = Date.now();
    try {
      if (motor === 'nativo') await iniciarNativo(deviceId);
      else await iniciarRespaldo(deviceId);
    } catch (err) {
      // La cámara guardada puede haber dejado de existir: se reintenta con la trasera por defecto.
      if (!deviceId) throw err;
      if (motor === 'nativo') await iniciarNativo(null);
      else await iniciarRespaldo(null);
    }
    await listarCamaras();
  }

  async function iniciarNativo(deviceId) {
    const soportados = await BarcodeDetector.getSupportedFormats();
    const detector = new BarcodeDetector({ formats: FORMATOS.filter((f) => soportados.includes(f)) });
    const video = { width: { ideal: 1920 }, height: { ideal: 1080 } };
    if (deviceId) video.deviceId = { exact: deviceId };
    else video.facingMode = { ideal: 'environment' };
    stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    track = stream.getVideoTracks()[0];
    camaraActual = (track.getSettings && track.getSettings().deviceId) || deviceId;
    await ajustarCamara();

    const el = $('video');
    el.srcObject = stream;
    await el.play();
    let ocupado = false;
    timer = setInterval(async () => {
      mostrarDiagnostico();
      if (ocupado || el.readyState < 2) return;
      ocupado = true;
      try {
        const codigos = await detector.detect(el);
        cuadros++;
        if (codigos.length) terminar(codigos[0].rawValue);
      } catch (e) {
        ultimoError = e.message || String(e);
      }
      ocupado = false;
    }, 150);
  }

  /** Enfoque continuo y linterna, si el teléfono los permite. */
  async function ajustarCamara() {
    linterna = false;
    try {
      const cap = (track.getCapabilities && track.getCapabilities()) || {};
      if (cap.focusMode && cap.focusMode.includes('continuous')) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      }
      $('cam-linterna').hidden = !cap.torch;
    } catch (e) { /* no todos los teléfonos lo soportan */ }
  }

  async function iniciarRespaldo(deviceId) {
    if (!window.Html5Qrcode) {
      $('camara-msg').textContent = 'Cargando lector…';
      await new Promise((ok, mal) => {
        const s = document.createElement('script');
        s.src = RESPALDO_URL;
        s.onload = ok;
        s.onerror = () => mal(new Error('No se pudo cargar el lector (¿sin internet?)'));
        document.head.appendChild(s);
      });
      $('camara-msg').textContent = 'Apuntá al código de barras';
    }
    const F = window.Html5QrcodeSupportedFormats;
    // Tiene que estar visible antes de arrancar: la librería mide su tamaño al iniciar.
    $('lector-respaldo').hidden = false;
    respaldo = new Html5Qrcode('lector-respaldo', {
      formatsToSupport: [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128],
      verbose: false,
    });
    await respaldo.start(
      deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'environment' },
      {
        fps: 15,
        qrbox: (w, h) => ({ width: Math.max(50, Math.floor(w * 0.85)), height: Math.max(50, Math.floor(h * 0.3)) }),
        videoConstraints: deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
          : { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
      },
      (texto) => terminar(texto),
      () => { cuadros++; }
    );
    try {
      const settings = respaldo.getRunningTrackSettings();
      camaraActual = (settings && settings.deviceId) || deviceId;
    } catch (e) {
      camaraActual = deviceId;
    }
    timer = setInterval(mostrarDiagnostico, 500);
  }

  async function listarCamaras() {
    try {
      const todos = await navigator.mediaDevices.enumerateDevices();
      camaras = todos.filter((d) => d.kind === 'videoinput');
    } catch (e) {
      camaras = [];
    }
    $('cam-cambiar').hidden = camaras.length < 2;
  }

  function mostrarDiagnostico() {
    if (!resolver) return;
    const seg = Math.floor((Date.now() - inicio) / 1000);
    const cam = camaras.find((c) => c.deviceId === camaraActual);
    const partes = [
      motor === 'nativo' ? 'Lector del teléfono' : 'Lector alternativo',
      cam && cam.label ? cam.label : '',
      cuadros + ' imágenes analizadas',
      ultimoError ? 'error: ' + ultimoError : '',
    ].filter(Boolean);
    $('camara-diag').textContent = partes.join(' · ');
    if (motor === 'nativo' && !cambioAutoHecho && seg >= SEGUNDOS_CAMBIO_AUTO) {
      cambioAutoHecho = true;
      cambiarLector('Probando con el lector alternativo…');
      return;
    }
    if (seg >= SEGUNDOS_AYUDA) {
      $('camara-msg').textContent = camaras.length > 1
        ? '¿No lo lee? Alejá un poco el teléfono (20–30 cm), buscá más luz o probá "Cambiar cámara".'
        : '¿No lo lee? Alejá un poco el teléfono (20–30 cm) y buscá más luz.';
    }
  }

  async function cambiarCamara() {
    if (camaras.length < 2) return;
    const i = camaras.findIndex((c) => c.deviceId === camaraActual);
    const siguiente = camaras[(i + 1) % camaras.length];
    await apagarCamara();
    guardarCamara(siguiente.deviceId);
    $('camara-msg').textContent = 'Apuntá al código de barras';
    try {
      await iniciar(siguiente.deviceId);
    } catch (err) {
      $('camara-msg').textContent = 'Esa cámara no se pudo abrir. Probá con otra.';
      camaraActual = siguiente.deviceId;
    }
  }

  /** Pasa del lector del teléfono al alternativo, o al revés, con la misma cámara. */
  async function cambiarLector(mensaje) {
    if (!nativoOk || cambiando || !resolver) return;
    cambiando = true;
    const cam = camaraActual;
    await apagarCamara();
    motor = motor === 'nativo' ? 'respaldo' : 'nativo';
    $('camara-msg').textContent = mensaje || 'Apuntá al código de barras';
    try {
      if (resolver) await iniciar(cam);
    } catch (err) {
      $('camara-msg').textContent = 'No se pudo cambiar de lector: ' + (err.message || err);
    }
    cambiando = false;
  }

  async function alternarLinterna() {
    if (!track) return;
    linterna = !linterna;
    try {
      await track.applyConstraints({ advanced: [{ torch: linterna }] });
    } catch (e) {
      linterna = false;
    }
  }

  async function apagarCamara() {
    clearInterval(timer);
    timer = null;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    track = null;
    $('video').srcObject = null;
    if (respaldo) {
      const r = respaldo;
      respaldo = null;
      try { await r.stop(); } catch (e) { /* ya estaba parada */ }
      try { r.clear(); } catch (e) { /* nada */ }
    }
    $('lector-respaldo').hidden = true;
  }

  function terminar(valor) {
    if (!resolver) return;
    const r = resolver;
    resolver = null;
    apagarCamara();
    $('camara').hidden = true;
    // Recordar el lector que funcionó para usarlo directo la próxima vez.
    if (valor) guardarLS(LS_LECTOR, motor);
    if (valor && navigator.vibrate) navigator.vibrate(80);
    r(valor ? String(valor).trim() : null);
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('cam-cerrar').addEventListener('click', () => terminar(null));
    $('cam-cambiar').addEventListener('click', cambiarCamara);
    $('cam-linterna').addEventListener('click', alternarLinterna);
    $('cam-lector').addEventListener('click', () => { cambioAutoHecho = true; cambiarLector(); });
    $('cam-manual').addEventListener('click', () => {
      const v = prompt('Código de barras (los números de abajo):');
      const limpio = v ? v.replace(/\D/g, '') : '';
      if (limpio) terminar(limpio);
    });
  });

  return { abrir };
})();
