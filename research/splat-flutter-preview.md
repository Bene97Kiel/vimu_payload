# Can the collector app show a splat Preview that is light and fast?

Research for [#43](https://github.com/Bene97Kiel/vimu_payload/issues/43), part of the map [#42](https://github.com/Bene97Kiel/vimu_payload/issues/42). Written 2026-12-02. Terms follow `GLOSSARY.md` (Scan, Rendition, Preview, Poster, Game asset). It builds on the mesh Preview budget in [`research/phone-preview-budget.md`](https://github.com/Bene97Kiel/vimu_payload/blob/research/phone-preview-budget/research/phone-preview-budget.md) (#14).

## Short answer

**Yes, through a WebView, but not through `model-viewer`.** `<model-viewer>` has no Gaussian splat support, and its issue tracker has no issue about splats. The cheapest working route is a small HTML page of our own in a `webview_flutter` WebView, running a maintained web splat renderer on WebGL 2. Native Flutter options are early previews or single-platform.

**Recommended viewer:** the **PlayCanvas engine** (MIT, released every few weeks, v2.24.3 on 2026-11-23), shown through its `<pc-gsplat>` web component or a short custom script. The Preview file is a bundled **SOG** (`.sog`) made by PlayCanvas' own **splat-transform** CLI (MIT). That CLI can also decimate to a splat count and strip SH bands, so it can be the splat counterpart of gltfpack in the worker. **Spark 2.x** (World Labs, MIT, on three.js) is a close second, and it can read the same file if we write SOG v2.

**Proposed splat Preview budget** (my synthesis; nothing here was measured on a phone):

| | Target | Hard max |
|---|---|---|
| Splats | ≤ 300,000 | 500,000 |
| SH degree | 0 (base colour only) | 1 |
| Format | one bundled `.sog` file (SOG v3; v2 only if we choose Spark) | `.sog` or `.spz` |
| File size | ≤ 4 MB | 6 MB |
| Streaming / LoD | none: one file, one plain `GET` | none |
| Render settings | antialias off, device pixel ratio capped (≈ 1–1.5), splat budget = Preview count | |

The one published phone benchmark is on an **iPhone 13 Pro Max**. With WebGL 2 at a reduced 642×1126 resolution, PlayCanvas renders **1M splats at 38 fps**. Both PlayCanvas and Spark set **1M splats** as their default budget for Android. Neither publishes numbers for mid-range Android phones. So the Preview stays a factor of 2–3 below those defaults.

## 1. What the app runs today, and why it can't just reuse it

- `ObjectPreviewPage` renders `model_viewer_plus` (1.7.2, which ships `<model-viewer>` 3.2.0 on three r154). Its local server only answers `/`, `/index.html`, `/model-viewer.min.js` and `/model` (#14 research §1). So it can't serve another renderer without a fork.
- `<model-viewer>`: a search of the google/model-viewer issues for "splat" and for "gaussian splat" returned **0 results** (checked 2026-12-02, [issues](https://github.com/google/model-viewer/issues?q=splat)). Nothing on its docs or roadmap mentions splats. Three.js itself has no built-in splat renderer either; Spark is the three.js add-on.
- **Consequence:** a splat Preview needs a **second viewer widget**: a `webview_flutter` WebView that loads our own HTML page, with the renderer bundled as an app asset. Mesh Previews keep using `model_viewer_plus`, so the app picks a widget by the Rendition's format. That fits the map's rule that each client can fall back to a mesh Rendition.
- **Where the page comes from.** If we serve it from a local `127.0.0.1` server the way `model_viewer_plus` does, the Preview fetch is cross-origin. Then `vimu-public` needs CORS `GET`/`HEAD` from any origin, which `scan-storage-spec.md` §3.2 already plans. A single-file Preview needs no `Range` requests and no `Content-Range` exposure.

## 2. Web renderers (WebView route), ranked by effort

All of these run on **WebGL 2**. WKWebView has had WebGL 2 since iOS 15 ([WebKit, Safari 15](https://webkit.org/blog/11989/new-webkit-features-in-safari-15/)), and Android WebView has had it far longer. WebGPU is a bonus, not a baseline: it ships in Safari 26 / iOS 26 ([WebKit, Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)), but I found no Apple statement that WKWebView enables it by default. On Android, Chrome has had it since 121 on Android 12+ with Qualcomm/ARM GPUs ([Chrome](https://developer.chrome.com/blog/new-in-webgpu-121)). WebView support is newer, and Chromium's intent lists WebGPU compatibility mode for WebView 146 ([blink-dev](https://groups.google.com/a/chromium.org/g/blink-dev/c/N3RlLGCOTJ4)).

| # | Option | Effort | Formats | GPU API | Licence / maintenance | Verdict |
|---|---|---|---|---|---|---|
| 1 | **PlayCanvas engine** (`playcanvas` + `@playcanvas/web-components` `<pc-gsplat>`) | Low: one HTML page, about 2.9 MB min JS (≈ 750 KB gzip) bundled in the app | PLY, compressed PLY, **SOG v2/v3**, Streamed SOG, SPZ (parser script), **GLB with `KHR_gaussian_splatting`**, LCC2 ([formats](https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/)) | WebGL 2; WebGPU renderer since v2.19 with automatic fallback | MIT; engine v2.24.3 (2026-11-23), web-components v0.31.0 (2026-11-17), same vendor as splat-transform and SOG | **Recommended** |
| 2 | **Spark** (`@sparkjsdev/spark` 2.4.0, on three ≥ 0.180) | Low: one HTML page, about 2.85 MB min JS (WASM inlined) + three ≈ 0.7 MB | PLY (incl. compressed), SPZ v1–v4 (v4 read since 2.4.0), `.splat`, `.ksplat` (by extension), SOG/SOGS **v2 only** (v3 not parsed in `SplatLoader.ts`), `.rad` LoD ([loading](https://sparkjs.dev/docs/loading-splats/), [CHANGELOG](https://github.com/sparkjsdev/spark/blob/main/CHANGELOG.md)) | WebGL 2 (*"targeting 98%+ WebGL2 support"*, [README](https://github.com/sparkjsdev/spark)) | MIT; v2.4.0 (2026-10-20), ~4k stars, World Labs | Strong alternative |
| 3 | **Babylon.js** `GaussianSplattingMesh` | Medium: a bigger engine to ship | PLY (incl. compressed/half-float), `.splat`, SPZ incl. v4, SOG/SOGS, Streamed SOG, glTF `KHR_gaussian_splatting` ([docs](https://doc.babylonjs.com/features/featuresDeepDive/mesh/gaussianSplatting)) | WebGL 2; GPU sort and point splatting are WebGPU-only and off by default | Apache-2.0; 9.38.1 (2026-12-01) | Viable, heavier |
| 4 | GaussianSplats3D (`.ksplat`) | — | PLY, `.splat`, `.ksplat` | WebGL 2; worker sort uses `SharedArrayBuffer` unless `sharedMemoryForWorkers: false`, otherwise it needs COOP/COEP | MIT; README: *"no longer in active development"*, points to Spark; known issue *"Sub-optimal performance on mobile devices"* ([README](https://github.com/mkkellogg/GaussianSplats3D)) | **Rejected** (unmaintained) |
| 5 | gsplat.js (Hugging Face) | — | `.splat` (no SH), PLY | WebGL | MIT; last release 1.2.9 (2025-07-12); demo *"may not work on all devices"* ([README](https://github.com/huggingface/gsplat.js)) | **Rejected** (stale, no SH, no compressed format) |
| — | `<model-viewer>` | — | none | — | — | **No splat support** |

### Why PlayCanvas over Spark

- **One toolchain.** The tool that would make the Preview (splat-transform), the file format (SOG) and the renderer all come from PlayCanvas, all MIT. splat-transform writes **SOG v3 by default**. v2 *"cannot carry opacity above 1, blind data or a 4th SH band, and drops them with a warning"* ([write-sog.ts](https://github.com/playcanvas/splat-transform/blob/main/src/lib/writers/write-sog.ts)). Decimated splats are exactly what produces opacity above 1 (`opacity_linear`, [README](https://github.com/playcanvas/splat-transform)). Spark only reads v2, so choosing Spark would cost a little quality on decimated Previews, unless we use SPZ.
- **Published phone numbers and a WebGPU path.** PlayCanvas published the only phone benchmark I found (§4). It doubles fps on WebGPU, which the app gets for free wherever a WebView exposes it.
- **glTF.** It loads `KHR_gaussian_splatting` GLBs, which helps if the Game asset or the Godot side ends up on glTF.
- **Spark's advantages** are a three.js API (familiar from `model-viewer`), `.rad` LoD streaming and SPZ v4. They matter more for huge scenes than for a light Preview. If the prototype shows PlayCanvas misbehaving in a WebView, switching to Spark costs one HTML page, provided the Preview is SPZ or SOG v2.

## 3. Native route, ranked by effort

| Option | What it is | Status | Verdict |
|---|---|---|---|
| [`flutter_gaussian_splatter`](https://pub.dev/packages/flutter_gaussian_splatter) | Flutter widget on ANGLE via `flutter_angle`; loads `.ply` from assets | MIT; 0.3.0 stable (≈ 14 months old), 0.4.0-dev.1; repo last pushed 2026-07-02, 12 stars. Self-described *"Early Developer Preview"*, *"not yet intended for production use"*. Tested only on iPhone 13 and Pixel 4/5/7. PLY only, no SH info | Too immature; PLY-only means large downloads |
| [`apple_spatial_capture`](https://pub.dev/packages/apple_spatial_capture) | Apple-only capture + on-device training + msplat Metal preview | MIT, 0.3.2; iOS/macOS only | Wrong job (training), no Android |
| [MetalSplatter](https://github.com/scier/MetalSplatter) via a platform view | Swift/Metal renderer for Apple platforms | MIT, active (pushed 2026-09-02) | iOS only; Android would need a second native renderer |
| Filament | Google's native renderer | No splat support found in docs or issues | Not an option |
| Custom plugin (e.g. Rust/wgpu or Vulkan/Metal renderer behind a Flutter texture) | Our own renderer | — | High effort and ongoing maintenance; only worth it if WebView performance proves unacceptable |

**Native is not worth it for a Preview now.** No cross-platform, production-ready Flutter splat renderer exists as of 2026-12-02.

## 4. Published performance numbers

| Source | Device | Numbers |
|---|---|---|
| PlayCanvas blog, 2026-06-03 ([post](https://blog.playcanvas.com/new-in-supersplat-webgpu-and-streaming-bring-huge-performance-wins)) | iPhone 13 Pro Max, 642×1126 | WebGL 2: 1M → 38.1 fps, 2M → 35.5, 3M → 25.5, 4M → 20.4. WebGPU: 1M → 77.6, 2M → 73.2, 3M → 52.7, 4M → 42.4 |
| PlayCanvas performance guide ([docs](https://developer.playcanvas.com/user-manual/gaussian-splatting/building/performance/)) | — | Budget *"1 million for mobile, 3+ million for desktop"*. Splats are *"particularly expensive in terms of fill rate"*; turn antialias off; lowering device pixel ratio cuts fragments |
| Spark performance guide ([docs](https://sparkjs.dev/docs/performance/)) | — | Rule of thumb: Android 1–2M, iPhone 1–3M splats; per-splat overhead becomes a bottleneck *"at around 1 million splats"*; keep `antialias: false`; reconsider full `devicePixelRatio` |
| Spark LoD defaults ([docs](https://sparkjs.dev/docs/lod-getting-started/)) | — | `lodSplatCount`: Android 1M, iOS 1.5M, desktop 2.5M |
| Babylon.js `splatBudget: "auto"` ([docs](https://doc.babylonjs.com/features/featuresDeepDive/mesh/gaussianSplatting)) | — | 1M on non-iOS mobile, 1.5M on iOS, 2.5M on desktop |

**Not published anywhere I found:** load times, memory, or fps on a mid-range Android phone, or inside a WebView rather than a browser. All three engines independently land on **~1M splats for Android** as a ceiling. That is a ceiling for a full-screen scene, not a comfortable target for a mid-range phone.

## 5. File size per format

| Format | Size claim (primary source) | Notes |
|---|---|---|
| PLY (3DGS) | baseline: 62 floats/splat with SH3 ≈ 248 B; 14 floats ≈ 56 B at SH0 (my arithmetic) | Not for delivery |
| SOG | *"~15–20× smaller"* than PLY ([SOG spec](https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/sog/)) | `meta.json` + lossless WebP images, or one `.sog` archive. SH palette ≤ 262,144 entries for WebGL 2; WebGL 2 guarantees 16 textures, and SOG with SH uses 7 |
| SPZ v4 | *"typically around 10x smaller"* than PLY ([nianticlabs/spz](https://github.com/nianticlabs/spz)) | Before zstd: ≈ 20 B/splat at SH0, 29 B at SH1, 65 B at SH3 (my sum of the per-attribute sizes) |
| glTF `KHR_gaussian_splatting` | Similar to PLY (uncompressed) ([PlayCanvas](https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/)) | Ratified (*"Complete, Ratified by the Khronos Group"*, [spec](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_gaussian_splatting)). SH attributes are float32 only. The SPZ compression child extension is still a draft, so a glTF splat is large today |

**Estimate for the budget** (not measured): an SH0 SOG costs about 17 B/splat in raw texels (means 6, scales 3, quats 4, sh0 4) before lossless WebP. Expect roughly **10–14 B/splat** on disk, so 300k splats ≈ 3–4 MB and 500k ≈ 5–7 MB. If 500k doesn't fit in 6 MB, the file size limit wins. GPU memory is small next to mesh textures: Spark packs 16 B/splat ([system design](https://sparkjs.dev/docs/system-design/)), so 500k splats ≈ 8 MB plus sort buffers. **The limits on a phone are fill rate and sorting, not memory.**

## 6. Proposed splat Preview budget and generation recipe

**Budget:** see the table in the short answer. Reasons:

1. **Splats: 300k target, 500k max.** That is ⅓–½ of the 1M mobile default all three engines use. Those defaults are for full scenes on reasonably strong phones (the 1M / 38 fps figure is an iPhone 13 Pro Max at reduced resolution on WebGL 2). A single Valuable fills much of the screen, so fill rate dominates. Mid-range Android has no published numbers, so leave headroom.
2. **SH degree 0, max 1.** View-dependent colour adds little at Preview size. SH3 roughly triples the bytes per splat (SPZ 20 → 65 B before compression), and SH adds SOG textures and shader work. Allow SH1 only if the prototype shows a Scan looks flat without it.
3. **File: ≤ 4 MB target, 6 MB max.** That is slightly above the mesh Preview's 3 / 5 MB, because a 300k splat object doesn't fit in 3 MB at SH0. It is still about 3–5 s at 10 Mbit/s.
4. **One file, no streaming.** Streamed SOG and `.rad` are for scenes with tens of millions of splats. A Preview should be a single `GET` with the CORS already planned. Range requests and LoD stay a Game asset question (#44, Godot research).
5. **Render settings:** antialias off, device pixel ratio capped, renderer splat budget set to the Preview's count, and auto-rotate only while visible. The app should handle WebView renderer termination (`onRenderProcessGone` / `webViewWebContentProcessDidTerminate`), as #14 already noted for meshes.

**Generation recipe** (worker, mirrors gltfpack for meshes; flags from the [splat-transform README](https://github.com/playcanvas/splat-transform)):

1. `splat-transform <game-asset> -H 0 --decimate 300000 preview.ply` (or `--decimate-adaptive`, which is *"much better on mixed-scale content"*). Decimation must be the final action and must write `.ply`.
2. `splat-transform preview.ply -g cpu preview.sog` (SOG v3; add `--sog-version 2` only if we pick Spark). `-g cpu` avoids needing a GPU in the worker container.
3. Store as `vimu-public/scans/<id>/preview-<revId>.sog`. Keep the extension: Spark detects `.sog`/`.splat`/`.ksplat` by URL extension.
4. Validate: splat count, SH bands, file size. splat-transform's stats output also reports a per-LOD `fillRatio` that the README calls *"suitable for automated publish gating"*. That is a cheap check against splats that would overwhelm a phone's fill rate.

## Open points and caveats

- **Nothing measured.** No published load time, memory or fps exists for a mid-range Android phone or for any WebView. The prototype (#46) should load a 300k/SH0 and a 500k/SH0 `.sog` in a `webview_flutter` page on a low-end Android and an older iPhone, and record fps, time to first frame and renderer memory. Do this for PlayCanvas and, if cheap, Spark.
- **File size per splat is my estimate** (10–14 B at SH0 for SOG); the prototype should measure real Scans.
- **WebGPU inside WebViews** isn't confirmed on either platform. Plan on WebGL 2 and treat WebGPU as an upgrade.
- **Decimation quality** for an object Scan at 300k is untested. Providers' trained splats may also include background and floaters, which need cropping or `--filter-floaters`. That belongs to capture/export guidelines.
- **Poster for a splat Scan** isn't covered here. splat-transform can render a lossless WebP view *"on the GPU"*, and the worker has no GPU. Playwright with a software WebGL renderer is the other option. This needs checking.
- **Spark reads only SOG v2**, and splat-transform defaults to v3. Pinning the format and version in the spec matters if we ever switch viewer.
- **glTF splats** are ratified, but the compression extension is still a draft, so `.glb` splats are PLY-sized. Not a Preview format for now.
- Searches for Filament splat support and for `model-viewer` splat issues found nothing. That is absence of evidence, checked 2026-12-02.

## Sources

- Prior research: `research/phone-preview-budget.md` on branch `research/phone-preview-budget` (#14)
- google/model-viewer issues search "splat": https://github.com/google/model-viewer/issues?q=splat
- PlayCanvas splat formats: https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/
- PlayCanvas SOG spec: https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/sog/
- PlayCanvas performance guide: https://developer.playcanvas.com/user-manual/gaussian-splatting/building/performance/
- PlayCanvas blog, WebGPU and streaming (2026-06-03): https://blog.playcanvas.com/new-in-supersplat-webgpu-and-streaming-bring-huge-performance-wins
- PlayCanvas web components: https://developer.playcanvas.com/user-manual/web-components/ and https://github.com/playcanvas/web-components
- splat-transform README and SOG writer: https://github.com/playcanvas/splat-transform, https://github.com/playcanvas/splat-transform/blob/main/src/lib/writers/write-sog.ts
- Spark README, CHANGELOG and `SplatLoader.ts`: https://github.com/sparkjsdev/spark
- Spark docs: https://sparkjs.dev/docs/loading-splats/, https://sparkjs.dev/docs/performance/, https://sparkjs.dev/docs/lod-getting-started/, https://sparkjs.dev/docs/new-features-2.0/, https://sparkjs.dev/docs/system-design/
- Babylon.js Gaussian splatting: https://doc.babylonjs.com/features/featuresDeepDive/mesh/gaussianSplatting
- GaussianSplats3D README: https://github.com/mkkellogg/GaussianSplats3D
- gsplat.js README: https://github.com/huggingface/gsplat.js
- Niantic SPZ: https://github.com/nianticlabs/spz
- Khronos `KHR_gaussian_splatting`: https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_gaussian_splatting
- pub.dev: https://pub.dev/packages/flutter_gaussian_splatter, https://pub.dev/packages/apple_spatial_capture
- MetalSplatter: https://github.com/scier/MetalSplatter
- WebKit Safari 15 (WebGL 2): https://webkit.org/blog/11989/new-webkit-features-in-safari-15/
- WebKit Safari 26.0 (WebGPU): https://webkit.org/blog/17333/webkit-features-in-safari-26-0/
- Chrome, WebGPU on Android (121): https://developer.chrome.com/blog/new-in-webgpu-121
- blink-dev, Intent to Ship WebGPU compatibility mode: https://groups.google.com/a/chromium.org/g/blink-dev/c/N3RlLGCOTJ4
- Repo metadata (release dates, licences, last push) via the GitHub API, 2026-12-02.
