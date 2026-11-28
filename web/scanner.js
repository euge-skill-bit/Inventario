/**
 * Lector de códigos de barras con la cámara.
 * Usa el lector nativo de Chrome (BarcodeDetector) y, si el navegador no lo tiene,
 * carga la librería html5-qrcode como respaldo.
 *
 * Escaner.abrir() → Promise<string|null> (el código leído, o null si se canceló).
 */
const Escaner = (() => {
  const FORMATOS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
  const RESPALDO_URL = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';

  let resolver = null;
  let stream = null;
  let timer = null;
  let respaldo = null;

  const $ = (id) => document.getElementById(id);

  async function abrir() {
    if (resolver) return null;
    $('camara').hidden = false;
    $('camara-msg').textContent = 'Apuntá al código de barras';
    const promesa = new Promise((r) => { resolver = r; });
    try {
      if (await nativoDisponible()) await iniciarNativo();
      else await iniciarRespaldo();
    } catch (err) {
      console.error(err);
      $('camara-msg').textContent = err && err.name === 'NotAllowedError'
        ? 'No hay permiso para usar la cámara. Podés escribir el código.'
        : 'No se pudo abrir la cámara. Podés escribir el código.';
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

  async function iniciarNativo() {
    const soportados = await BarcodeDetector.getSupportedFormats();
    const detector = new BarcodeDetector({ formats: FORMATOS.filter((f) => soportados.includes(f)) });
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    const video = $('video');
    video.srcObject = stream;
    await video.play();
    let ocupado = false;
    timer = setInterval(async () => {
      if (ocupado || video.readyState < 2) return;
      ocupado = true;
      try {
        const codigos = await detector.detect(video);
        if (codigos.length) terminar(codigos[0].rawValue);
      } catch (e) { /* cuadro ilegible, sigue intentando */ }
      ocupado = false;
    }, 200);
  }

  async function iniciarRespaldo() {
    if (!window.Html5Qrcode) {
      $('camara-msg').textContent = 'Cargando lector…';
      await new Promise((ok, mal) => {
        const s = document.createElement('script');
        s.src = RESPALDO_URL;
        s.onload = ok;
        s.onerror = () => mal(new Error('No se pudo cargar el lector'));
        document.head.appendChild(s);
      });
      $('camara-msg').textContent = 'Apuntá al código de barras';
    }
    const F = window.Html5QrcodeSupportedFormats;
    respaldo = new Html5Qrcode('lector-respaldo', {
      formatsToSupport: [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128],
      verbose: false,
    });
    await respaldo.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: (w, h) => ({ width: Math.floor(w * 0.8), height: Math.floor(h * 0.25) }) },
      (texto) => terminar(texto),
      () => {}
    );
  }

  function detener() {
    clearInterval(timer);
    timer = null;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    $('video').srcObject = null;
    if (respaldo) {
      const r = respaldo;
      respaldo = null;
      r.stop().catch(() => {}).finally(() => r.clear());
    }
    $('camara').hidden = true;
  }

  function terminar(valor) {
    if (!resolver) return;
    const r = resolver;
    resolver = null;
    detener();
    if (valor && navigator.vibrate) navigator.vibrate(80);
    r(valor ? String(valor).trim() : null);
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('cam-cerrar').addEventListener('click', () => terminar(null));
    $('cam-manual').addEventListener('click', () => {
      const v = prompt('Código de barras (los números de abajo):');
      terminar(v && v.replace(/\D/g, '') ? v.replace(/\D/g, '') : null);
    });
  });

  return { abrir };
})();
