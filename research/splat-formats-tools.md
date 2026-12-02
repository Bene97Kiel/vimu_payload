# Which splat formats and headless tools fit the Scan pipeline?

> Research for [#45](https://github.com/Bene97Kiel/vimu_payload/issues/45) (map [#42](https://github.com/Bene97Kiel/vimu_payload/issues/42)). Written 2026-12-02.
> Terms follow `GLOSSARY.md`: **Scan**, **Rendition**, **Source**, **Game asset**, **Preview**, **Poster**. "Splat" means a 3D Gaussian splat Scan; "Gaussian" means one primitive inside it.
> Constraints: Providers upload **already-trained** splats ([#42](https://github.com/Bene97Kiel/vimu_payload/issues/42)). The `worker` is a Payload Jobs container on a glibc (Playwright Ubuntu) image, **no GPU**, child processes killed after 10 minutes (`architecture/scan-storage-spec.md` §3.1, §3.5). The mesh-side equivalent is `research/preview-generation.md` on branch `research/preview-generation`.

**No benchmarks were run for this note.** Sizes per Gaussian marked "own arithmetic" are computed from the field layouts in the cited specs, not measured. Speed statements are the vendors' own. Everything marked *unmeasured* belongs to the Preview-on-phone ticket ([#46](https://github.com/Bene97Kiel/vimu_payload/issues/46)) or a worker prototype.

Versions checked on 2026-12-02: `@playcanvas/splat-transform` 3.13.1 (released 2026-12-02, [package.json][st-pkg]), `nianticlabs/spz` `main` at 2026-11-14 ([repo][spz]) and its npm WASM build `@adobe/spz` 0.3.2, Spark `@sparkjsdev/spark` 2.4.0 (2026-10-20, [repo][spark]), PlayCanvas engine 2.24.3, glTF `KHR_gaussian_splatting` as of commit 2026-10-13 ([spec][khr]).

---

## 1. Answer

**One tool does almost everything: PlayCanvas `splat-transform`** (MIT, Node ≥ 22, pure npm, no native build). It reads every format in scope (PLY, compressed PLY, SOG, SPZ, ksplat, `.splat`, glTF `KHR_gaussian_splatting`), writes PLY, SOG, SPZ and GLB, and on a CPU-only machine can **validate** (`--info json`, `--stats json` with a `gaussian` verdict, NaN/Inf counts and a `fillRatio` meant "for automated publish gating"), **decimate** (`-d`, streaming and memory-bounded), **strip SH bands** (`-H`) and **compress to SOG** (with a 5–10× CPU slowdown only for SH palette compression). It runs in-process in a Payload task or as a CLI child process ([README][st-readme], [Docker guide][st-docker]).

**What it cannot do without a GPU:** render an image (`.webp` output), floater/cluster filtering and voxel/collision output. These run on WebGPU (Dawn via the `webgpu` npm package) and are documented as "GPU-only" ([Docker guide][st-docker]).

**Poster: Playwright + a WebGL2 splat viewer in headless Chromium on SwiftShader**, the same pattern as the mesh Poster, but `<model-viewer>` cannot render splats, so the page uses the viewer the app chooses in [#43](https://github.com/Bene97Kiel/vimu_payload/issues/43) (Spark or the PlayCanvas engine; both target WebGL2). Render from the **Preview**, not the Game asset, to keep CPU rasterisation affordable. *Unmeasured:* SwiftShader time per frame for a splat Preview. Fallback to test: `splat-transform … poster.webp` on a software Vulkan driver (Mesa lavapipe), which Dawn's node binding mentions but splat-transform does not document.

**Recommended storage format per Rendition:**

| Rendition | Format | Why |
|---|---|---|
| **Game asset** | **PLY**, INRIA 3DGS layout, as uploaded (or normalised from SPZ / SOG / GLB by `splat-transform`) | Lossless float data, SH up to degree 3, the universal interchange format every tool and Godot add-on reads. It is the input every other Rendition is generated from. Revisit `.glb` with `KHR_gaussian_splatting` (+ SPZ compression) once [#44](https://github.com/Bene97Kiel/vimu_payload/issues/44) shows Godot reads it and `KHR_gaussian_splatting_compression_spz_2` is ratified. |
| **Source** | Unchanged: optional `.zip` with whatever the Provider has (training project, images, original export) | Same rule as meshes: kept for re-processing, never served. Training is out of scope, so ViMu never opens it. |
| **Preview** | **SOG, bundled single file (`.sog`)**, decimated and with SH reduced | Smallest format in scope (vendor: ~15–20× smaller than PLY), read by PlayCanvas, Spark and Babylon.js. One file fits the existing key scheme `preview-<revId>.sog`. **SPZ** is the alternative if [#43](https://github.com/Bene97Kiel/vimu_payload/issues/43) picks a native (non-WebView) renderer: simpler to decode (zstd + fixed fields, C++/Python/WASM library) and the basis of the glTF compression draft. |
| **Poster** | JPEG, as for meshes | Unchanged. |

**Not recommended for storage:** `.splat` (no SH, no header, fixed 32 B/Gaussian) and `.ksplat` (its viewer is no longer developed; splat-transform reads but cannot write it). Accept both on **upload** only if Providers ask; convert to PLY at ingest. Streamed SOG / Spark `.rad` LOD formats target scenes of tens of millions of Gaussians; a single-object Scan does not need them in v1.

**Recommended toolchain in the worker:** `@playcanvas/splat-transform` as an npm dependency of the worker (no extra image layer, no GPU), run with `-g cpu`; Playwright's Chromium (already in the image) plus a bundled viewer page for the Poster. Nothing Python, nothing CUDA. Optional: `nianticlabs/spz`'s CLI (`spz_info`) as an independent SPZ validator if SPZ becomes a stored format.

---

## 2. Formats

### 2.1 Comparison

| Format | Owner / spec | Container | Size per Gaussian | SH degree | Streaming / LOD | Readers (runtime) |
|---|---|---|---|---|---|---|
| **PLY** (3DGS / INRIA layout) | Original 3DGS training code; documented by PlayCanvas ([PLY spec][pc-ply]) | Text header + binary little-endian float32 properties | **248 B** at SH 3 (62 floats: `x y z`, `nx ny nz`, `f_dc_0..2`, `f_rest_0..44`, `opacity`, `scale_0..2`, `rot_0..3`), **68 B** at SH 0 (own arithmetic) | 0–3 (some tools write 4) | None | Everything: PlayCanvas, Spark, Babylon.js, GaussianSplats3D, every editor. PlayCanvas lists it for "Training, editing, archival storage" ([formats][pc-formats]) |
| **Compressed PLY** | PlayCanvas | PLY with chunked quantised properties | Not stated by the vendor | 0–3 | None | PlayCanvas, Spark, Babylon.js |
| **SPZ** | Niantic Spatial, MIT ([repo][spz]) | Header + per-attribute streams; **v4 uses zstd** (each stream compressed independently), v1–v3 gzip (read-only) | Vendor: "about 10x smaller than the PLY equivalent". Fields: position 3 × 24-bit fixed point, scale 3 × 8-bit log, rotation 32-bit smallest-three, alpha 8-bit, colour 3 × 8-bit, SH 8-bit signed per coefficient (default 5 bits for degree 1, 4 bits for the rest): **20 B + 45 B at SH 3** before zstd (own arithmetic) | **0–4** | None in the format | PlayCanvas engine ("Load SPZ directly", [formats][pc-formats]), Spark, Babylon.js (incl. v4 and SH order 4, [Babylon][babylon]), Cesium via glTF |
| **SOG** v2 / v3 | PlayCanvas ([SOG spec][pc-sog]) | WebP images + `meta.json`, either a folder or one bundled `.sog` archive | Vendor: "~15–20× smaller" than PLY. Fields (v3): position 16-bit per axis split across two images, rotation 24-bit exponential map, scale 3 × 8-bit codebook index, colour+opacity 4 × 8-bit, SH as a 24-bit index into a palette: about **19 B + palette** before lossless WebP (own arithmetic) | v2: 0–3; v3: **0–4** | **Streamed SOG** (`lod-meta.json` + per-chunk SOG folders, picked by camera distance) for "tens of millions of Gaussians" ([streamed SOG][pc-ssog]) | PlayCanvas engine, Spark, Babylon.js (incl. streamed SOG). v2 "is for older viewers" ([README][st-readme]) |
| **ksplat** | Mark Kellogg's GaussianSplats3D, MIT ([repo][gs3d]) | Custom binary | Level 0 float32; level 1: 16-bit position/scale/rotation/SH; level 2: like 1 with 8-bit SH. Bytes not stated | 0–2 | None | GaussianSplats3D, Spark. The project "is no longer in active development" and points to Spark. splat-transform reads, cannot write |
| **`.splat`** | antimatter15, MIT ([repo][a15]) | Raw array, no header | **32 B** fixed: position 3 × float32, scale 3 × float32, RGBA 4 × uint8, rotation 4 × uint8 ([convert.py][a15-convert]) | **None** (colour only) | None | Spark, Babylon.js, GaussianSplats3D, antimatter15 viewer. Last commit 2025-11-16 |
| **glTF `KHR_gaussian_splatting`** | Khronos ([spec][khr]) | `.glb` mesh primitive with `mode: POINTS` and Gaussian attributes | Float accessors: about 236 B at SH 3, 56 B at SH 0 (own arithmetic); the spec allows narrower normalised component types for some attributes (rebased 2026-10-13) | **0–3** (`SH_DEGREE_0..3_COEF_*`; degrees must be complete) | None in the base extension | CesiumJS, Cesium Native, JSplat, 3dgs_ply2gltf (spec's list), Babylon.js, splat-transform (read limited to one embedded-buffer ellipse primitive in `srgb_rec709_display`) |

### 2.2 glTF status

- **`KHR_gaussian_splatting`: "Complete, Ratified by the Khronos Group"** ([spec README][khr]). The repository history shows it merged on 2026-01-27 (PR #2490), the registry updated on 2026-09-03 (PR #2642), and a component-type rebase on 2026-10-13 (PR #2677) ([commits][khr-commits]). Khronos announced the release candidate in February 2026; no separate ratification press release was found (secondary report: [Radiance Fields][rf-khr]).
- It defines `kernel: "ellipse"`, `colorSpace` (`srgb_rec709_display` or `lin_rec709_display`), optional `projection` and `sortingMethod`, and the attributes `POSITION`, `KHR_gaussian_splatting:ROTATION`, `:SCALE`, `:OPACITY`, `:SH_DEGREE_0_COEF_0` and optional higher SH degrees up to 3. **No compression of its own.** Viewers without the extension draw the primitive as a point cloud, optionally coloured by `COLOR_0` ([spec][khr]).
- **`KHR_gaussian_splatting_compression_spz_2`: still a draft**, open PR [#2531][khr-spz] (last update 2026-10-30). It wraps SPZ **version 2** inside glTF. Note that SPZ itself is now at v4 (zstd), so the extension trails the library.
- Consequence for ViMu: a `.glb` splat would let both Scan kinds share one container and one validator family, but today an uncompressed GLB is as large as PLY, the compressed form is not ratified, and Godot support is unknown ([#44](https://github.com/Bene97Kiel/vimu_payload/issues/44)). Not a v1 storage format; keep the door open by not hard-coding "splat ⇒ `.ply`" in key or MIME logic.

### 2.3 Spherical harmonics and size

SH coefficients dominate size: at degree 3 they are 45 of PLY's 62 floats (own arithmetic). Removing bands is the single biggest lever for a Preview, ahead of decimation. Every reader handles SH 0; degree 4 exists only in SPZ, SOG v3 and some trainers. A Preview at SH 0 or 1 loses view-dependent shine (specular, sheen) but keeps the diffuse look. Which degree a phone Preview needs is a quality call for [#46](https://github.com/Bene97Kiel/vimu_payload/issues/46).

---

## 3. Tools

### 3.1 Overview

| Tool | Licence | Runtime | GPU | Validate | Decimate / SH strip | Convert | Render image | Fit with the worker |
|---|---|---|---|---|---|---|---|---|
| **`@playcanvas/splat-transform`** 3.13.1 | MIT | Node ≥ 22, npm; library + CLI. Deps: `@adobe/spz` (SPZ WASM), `webgpu` (Dawn) | Optional, except image/voxel/floater features | `--info`, `--stats` (JSON), `-N` filter | `-d n\|n%`, `--decimate-adaptive`, `-H 0–4`, filters by box/sphere/value | All in-scope formats in; PLY, SOG, SPZ (v3/v4), GLB, HTML out | `.webp` via WebGPU: **GPU-only** | **Good**: pure npm, `-g cpu`, streaming chunked processing |
| **`nianticlabs/spz`** | MIT (npm WASM build `@adobe/spz` lists ISC) | C++ (CMake, libz + libzstd), Python (nanobind), WASM | No | `spz_info` CLI; load errors | No | `ply_to_spz`, `spz_to_ply` CLIs | No | Optional; would need a native build in the image. Not needed if splat-transform is used, which already embeds it |
| **Spark** 2.4.0 (World Labs) | MIT | Browser, THREE.js r180, WebGL2; Rust/WASM inside. LOD builder `build-lod` is a Rust CLI | WebGL2 (SwiftShader in headless Chromium) | Load errors only | LOD tree build (`.rad`), not decimation to a file | `.rad` out | Yes, in a page | Candidate Poster page if [#43](https://github.com/Bene97Kiel/vimu_payload/issues/43) picks Spark |
| **PlayCanvas engine** 2.24.3 | MIT | Browser, WebGL2 / WebGPU | WebGL2 (SwiftShader) | Load errors only | No | No | Yes, in a page | Candidate Poster page if [#43](https://github.com/Bene97Kiel/vimu_payload/issues/43) picks PlayCanvas / SuperSplat viewer |
| **gsplat / nerfstudio, original 3DGS code** | Apache-2.0 / non-commercial | Python + **CUDA** | **Required** | — | — | — | Yes (CUDA rasteriser) | **No**: training-oriented, needs an NVIDIA GPU, which the worker does not have |
| **GaussianSplats3D** | MIT | Browser | WebGL2 | — | — | `.ksplat` out (via its own tooling) | Yes | **No**: no longer developed |

### 3.2 splat-transform in detail

- **Reading untrusted uploads.** `--info json` reports format, Gaussian counts per LOD and extra columns; `--stats json` adds per-column min/max/mean/stdDev, `nanCount`, `infCount`, a histogram, a **`gaussian` verdict** ("`false` for a readable container that isn't splat data, such as a plain point-cloud PLY") and a **`fillRatio`**: "healthy scenes score in the ones-to-hundreds, while degenerate or adversarial scenes that would overwhelm a GPU with fill score orders of magnitude higher, making the value suitable for automated publish gating. A `+Infinity` scale propagates to an infinite ratio, which serializes as `null` in JSON — treat that as a reject" ([README][st-readme]). Use `null` as the output for an analysis-only run. This maps directly onto §3.6-style checks: reject if not `gaussian`, if NaN/Inf counts > 0 (or clean with `-N`), if Gaussian count or `fillRatio` exceeds a config limit.
- **Decimation.** `-d <n|n%>` "simplify at a uniform rate everywhere", `--decimate-adaptive` "allocates removal by local error … much better on mixed-scale content", both "memory-bounded and streaming: scales to scenes of 100M+ Gaussians". Constraints: decimation "must be the final action, and the output must be .ply", so a Preview takes **two invocations** (decimate → PLY, then PLY → SOG). Decimation merges Gaussians "without losing their mass", so merged opacity may exceed 1; the PLY then carries `opacity_linear`, which only splat-transform-aware tools read (`--ply-logit-opacity` clamps). SOG v3 stores opacity > 1; SOG v2 clamps ([README][st-readme]).
- **SH reduction.** `-H, --filter-harmonics <0|1|2|3|4>` "remove spherical harmonic bands > n".
- **SOG writing.** Options `--sog-version 2|3` (default 3; "2 is for older viewers"), `--sh-color-error`, `--sh-palette-size`, `--max-workers` (default 4), `--webp-effort`. SH palette compression uses WebGPU by default; `-g cpu` forces CPU, "often 5-10x slower". With `-H 0` there is no SH palette to compute, so the slow step disappears (inference from the format; *unmeasured*).
- **No GPU in Docker.** PlayCanvas' own CPU-only image is `node:22-slim` + `npm install -g @playcanvas/splat-transform`; GPU-only are "`--filter-cluster`, `--filter-floaters`, `.voxel.json` output, `--collision-mesh`, and `.webp` image output"; "decimation and SOG output use the GPU by default but can also run on the CPU" ([Docker guide][st-docker]).
- **Library use.** Exports `readFile`, `processSourceBridged`, `writeSource` and file-system abstractions; "resident memory is bounded by chunk size rather than scene size". Running it as a **child process** is still preferable in the worker so the 10-minute kill rule from §3.5 applies uniformly.
- **Collision mesh.** `--collision-mesh` emits a `.collision.glb` from a voxel grid — relevant to the map's "physics proxy mesh" open question, but GPU-only.

### 3.3 Poster rendering headlessly

- `<model-viewer>` (used for mesh Posters) has no splat support, so the Poster page must embed a splat renderer. Spark and the PlayCanvas engine both run on **WebGL2**, which headless Chromium provides through **SwiftShader** with the opt-in flag Playwright already sets (see `research/preview-generation.md`). Spark targets "98%+ WebGL2 support" ([repo][spark]).
- Splat rendering is fill-bound (many overlapping translucent quads) and needs a depth sort per view. On a CPU rasteriser this is far more expensive than a 50k-triangle mesh. Rendering one still frame from the decimated, SH-reduced **Preview** bounds the cost. *Unmeasured:* seconds per 1024² frame for, say, 200k–500k Gaussians on SwiftShader. The prototype should measure it before §3.5 is amended.
- Wait for the viewer's "loaded / sorted" signal before capturing (Spark and PlayCanvas sort asynchronously); otherwise the frame may be half-sorted.
- **Alternative:** `splat-transform preview.sog poster.webp --camera-pos … --resolution 1024x1024 --background …` is a one-line, deterministic renderer, but needs a WebGPU adapter. The `webgpu` package (Dawn node binding) points to running "with a software based Vulkan implementation such as lavapipe" ([node-webgpu][node-webgpu]); splat-transform does not document it. Worth one experiment (`apt install mesa-vulkan-drivers`), not a plan. It also outputs lossless WebP, so the worker would re-encode to JPEG with sharp.
- **Camera framing:** neither path auto-frames. Use the bounds from `--info` / `--stats` (position min/max, ideally p1–p99 to ignore floaters) to place the camera.

---

## 4. Fit with the Scan pipeline (`scan-storage-spec.md`)

- **Same keys, new extensions:** `game-asset-<revId>.ply`, `preview-<revId>.sog`, `poster-<revId>.jpg`. The Preview stays in `vimu-public` behind the immutable cache rule. A bundled `.sog` is a zip of WebP images, so "no compression on the files host" (§3.2) still fits; `.ply` is uncompressed and would benefit from transport compression, but it is a private presigned download and the Game asset, so this only matters for the game.
- **Range requests / streaming:** single-file PLY, SOG and SPZ are fetched whole by every viewer found. Streamed SOG and Spark's chunked `.rad` fetch **many files** per Scan, which would break the "one key per Rendition" scheme. Not needed for object Scans; note it as a later option.
- **Upload sizes:** a 1M-Gaussian PLY at SH 3 is about 248 MB; 2M ≈ 500 MB (own arithmetic), i.e. at the current 500 MB hard max. Limits for a splat Game asset belong to [#48](https://github.com/Bene97Kiel/vimu_payload/issues/48).
- **Worker image:** add `@playcanvas/splat-transform` to the npm dependencies; no apt packages, no GPU. Node ≥ 22 matches the spec's `^22.23.4`. Memory is chunk-bounded by design (*unmeasured* for decimation at 2M Gaussians, which keeps intermediate levels in memory unless `--scratch-dir` is set).

Proposed **splat Game asset job** (for [#48](https://github.com/Bene97Kiel/vimu_payload/issues/48) to refine):

1. `splat-transform incoming.<ext> --info json --stats json null` → reject on `gaussian: false`, NaN/Inf, `fillRatio` null or above limit, Gaussian count above limit.
2. If the upload is not PLY, normalise: `splat-transform -g cpu incoming.<ext> game-asset.ply` (consider `--ply-inria` so strict importers accept it).
3. `splat-transform -g cpu game-asset.ply -H <n> -d <target> tmp.ply`, then `splat-transform -g cpu --sog-version <2|3> tmp.ply preview.sog`.
4. Poster: Playwright page with the app's splat viewer loading `preview.sog`, framed from step 1's bounds, captured to JPEG.
5. Switch and clean up exactly as for meshes.

---

## 5. Open questions

- **Preview target** (Gaussian count, SH degree, SOG v2 vs v3) depends on the viewer chosen in [#43](https://github.com/Bene97Kiel/vimu_payload/issues/43) and phone measurements in [#46](https://github.com/Bene97Kiel/vimu_payload/issues/46).
- **Game asset format** depends on what Godot can read ([#44](https://github.com/Bene97Kiel/vimu_payload/issues/44)); PLY is the safe default, `.glb` + SPZ the likely long-term one.
- **Poster cost on SwiftShader** and whether lavapipe lets `splat-transform` render `.webp` CPU-only: both unmeasured.
- **`opacity_linear`** in decimated PLYs: only an issue if a decimated PLY is ever served; SOG v3 / SPZ outputs avoid it.
- **Floater removal** (`-F`, `-C`) is GPU-only; Provider uploads must already be clean, or the worker needs a GPU / software Vulkan.

---

## Sources

[st-readme]: https://github.com/playcanvas/splat-transform/blob/main/README.md
[st-pkg]: https://github.com/playcanvas/splat-transform/blob/main/package.json
[st-docker]: https://developer.playcanvas.com/user-manual/splat-transform/docker/
[pc-sog]: https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/sog/
[pc-ssog]: https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/streamed-sog/
[pc-ply]: https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/ply/
[pc-formats]: https://developer.playcanvas.com/user-manual/gaussian-splatting/formats/
[spz]: https://github.com/nianticlabs/spz
[khr]: https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_gaussian_splatting
[khr-commits]: https://github.com/KhronosGroup/glTF/commits/main/extensions/2.0/Khronos/KHR_gaussian_splatting
[khr-spz]: https://github.com/KhronosGroup/glTF/pull/2531
[rf-khr]: https://radiancefields.com/platforms/the-khronos-group
[gs3d]: https://github.com/mkkellogg/GaussianSplats3D
[a15]: https://github.com/antimatter15/splat
[a15-convert]: https://github.com/antimatter15/splat/blob/main/convert.py
[spark]: https://github.com/sparkjsdev/spark
[spark-lod]: https://sparkjs.dev/docs/lod-getting-started/
[babylon]: https://doc.babylonjs.com/features/featuresDeepDive/mesh/gaussianSplatting
[node-webgpu]: https://github.com/dawn-gpu/node-webgpu

- splat-transform: [README][st-readme], [package.json][st-pkg], [Docker backend guide][st-docker]
- PlayCanvas format specs: [SOG][pc-sog], [Streamed SOG][pc-ssog], [PLY][pc-ply], [formats overview][pc-formats]
- SPZ: [nianticlabs/spz][spz]
- glTF: [KHR_gaussian_splatting][khr], [its commit history][khr-commits], [KHR_gaussian_splatting_compression_spz_2 draft PR][khr-spz], [Radiance Fields on ratification][rf-khr] (secondary)
- Viewers: [Spark][spark], [Spark LoD guide][spark-lod], [Babylon.js Gaussian splatting][babylon], [GaussianSplats3D][gs3d], [antimatter15/splat][a15] and its [convert.py][a15-convert]
- WebGPU in Node: [dawn-gpu/node-webgpu][node-webgpu]
