import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Route } from 'playwright'
import sharp from 'sharp'

/** Width and height of a Poster, in pixels (scan-storage-spec §3.5 step 5). */
export const POSTER_SIZE = 1024
/** What shows behind the Scan: the render is transparent, a JPEG is not. */
const POSTER_BACKGROUND = '#ffffff'
const JPEG_QUALITY = 85
/** How long the page may take to load the Preview and draw a frame that shows it. */
const RENDER_TIMEOUT_MS = 120_000

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))

// Everything the page loads is served from the worker's own files, never from a CDN.
const ORIGIN = 'http://poster.localhost'
const modelViewerFile = path.resolve(here, '../../vendor/model-viewer-3.2.0/model-viewer.min.js')
// model-viewer fetches Google's Draco decoder by default. draco3dgltf's "nodejs" build is the same
// universal wrapper as the browser one on Google's CDN, so it serves as `draco_wasm_wrapper.js`.
const dracoDir = path.dirname(require.resolve('draco3dgltf'))

const files = (preview: string): Record<string, { path: string; contentType: string }> => ({
  '/model-viewer.min.js': { path: modelViewerFile, contentType: 'text/javascript' },
  '/draco/draco_wasm_wrapper.js': {
    path: path.join(dracoDir, 'draco_decoder_gltf_nodejs.js'),
    contentType: 'text/javascript',
  },
  '/draco/draco_decoder.wasm': {
    path: path.join(dracoDir, 'draco_decoder_gltf.wasm'),
    contentType: 'application/wasm',
  },
  '/preview.glb': { path: preview, contentType: 'model/gltf-binary' },
})

/**
 * The page the Poster is rendered in. Plain JavaScript in a string, not a
 * function handed to `page.evaluate`: TypeScript loaders rewrite functions
 * (for example tsx's `__name` helper), which breaks them in the browser.
 *
 * `renderPoster` waits for model-viewer's `load` event, then for frames that
 * actually show the model: software WebGL is slow, and its first frames can be
 * empty. It returns the frame as a transparent PNG data URL, cropped to the
 * model's aspect (`idealAspect`).
 */
const PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; background: transparent; }
  model-viewer { display: block; width: ${POSTER_SIZE}px; height: ${POSTER_SIZE}px; }
</style>
<script type="module">
  import { ModelViewerElement } from '/model-viewer.min.js';
  ModelViewerElement.dracoDecoderLocation = '/draco/';
  // Keep the full resolution although software rendering makes every frame slow.
  ModelViewerElement.minimumRenderScale = 1;

  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

  const hasOpaquePixel = async (blob) => {
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
    return false;
  };

  const toDataUrl = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });

  window.renderPoster = async (src, timeoutMs) => {
    const deadline = performance.now() + timeoutMs;
    const viewer = document.querySelector('model-viewer');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('model-viewer did not load the Preview in time')), timeoutMs);
      viewer.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
      viewer.addEventListener('error', (event) => {
        clearTimeout(timer);
        const detail = event.detail || {};
        reject(new Error('model-viewer could not load the Preview: ' + ((detail.sourceError && detail.sourceError.message) || detail.type || 'unknown error')));
      }, { once: true });
      viewer.src = src;
    });
    while (performance.now() < deadline) {
      await nextFrame();
      await nextFrame();
      if (!viewer.modelIsVisible) continue;
      const blob = await viewer.toBlob({ mimeType: 'image/png', idealAspect: true });
      if (await hasOpaquePixel(blob)) return toDataUrl(blob);
    }
    throw new Error('the rendered Poster stayed blank');
  };
  window.posterPageReady = true;
</script>
</head>
<body><model-viewer loading="eager" interaction-prompt="none"></model-viewer></body>
</html>`

/**
 * Renders the Poster from the Preview with model-viewer 3.2.0 (the app's
 * version) in headless Chromium, using software WebGL (SwiftShader), and writes
 * it to `output` as a 1024² JPEG: the model on white, fitted into the square.
 * The browser is always closed; the 10-minute kill for hung renders is #36.
 * Returns the JPEG's size in bytes.
 */
export const renderPoster = async ({ preview, output }: { preview: string; output: string }) => {
  const served = files(preview)
  // Requests the page made to anywhere else: refused, and reported if the render fails.
  const blocked: string[] = []
  const pageErrors: string[] = []

  const serve = (route: Route) => {
    const url = new URL(route.request().url())
    if (url.origin === ORIGIN) {
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: PAGE })
      const file = served[url.pathname]
      if (file) return route.fulfill({ path: file.path, contentType: file.contentType })
      if (url.pathname === '/favicon.ico') return route.fulfill({ status: 404 })
    }
    blocked.push(url.href)
    return route.abort()
  }

  let dataUrl: string
  const browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'],
  })
  try {
    const page = await browser.newPage({
      viewport: { width: POSTER_SIZE, height: POSTER_SIZE },
      deviceScaleFactor: 1,
    })
    page.on('pageerror', (error) => pageErrors.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.text())
    })
    await page.route('**/*', serve)
    await page.goto(`${ORIGIN}/`)
    await page.waitForFunction('window.posterPageReady === true', undefined, { timeout: 30_000 })
    dataUrl = (await page.evaluate(`window.renderPoster('/preview.glb', ${RENDER_TIMEOUT_MS})`)) as string
  } catch (error) {
    const details = [
      blocked.length > 0 ? `blocked requests: ${blocked.join(', ')}` : '',
      pageErrors.length > 0 ? `page errors: ${pageErrors.slice(0, 5).join(' | ')}` : '',
    ].filter(Boolean)
    throw new Error(
      `Rendering the Poster failed: ${(error as Error).message}${details.length ? ` (${details.join('; ')})` : ''}`,
      { cause: error },
    )
  } finally {
    await browser.close()
  }

  const png = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
  await sharp(png)
    .resize(POSTER_SIZE, POSTER_SIZE, { fit: 'contain', background: POSTER_BACKGROUND })
    .flatten({ background: POSTER_BACKGROUND })
    .jpeg({ quality: JPEG_QUALITY })
    .toFile(output)
  return { size: (await stat(output)).size }
}
