# Can Godot 4.7 load and render a splat at runtime?

Research for issue #44 (child of map #42, "Wayfinder: Gaussian splats as a Scan format").
Researched 2026-12-02. Builds on the mesh-side findings for #13 (`research/godot-runtime-gltf.md` on branch `research/godot-runtime-gltf`).

Scope: a Gaussian splat **Game asset** downloaded into `user://` by the exported Godot 4.7 game (official export templates), loaded and rendered at runtime, next to mesh Scans. Editor import is relevant only where it shows what code exists.

---

## Short answers

| Question | Answer |
|---|---|
| Engine support | **None in Godot 4.7 or 4.8.** No proposal or PR for Gaussian splats exists in `godotengine/godot-proposals` or `godotengine/godot` (GitHub search, 2026-12-02). Godot's own glTF importer does not know `KHR_gaussian_splatting`. No roadmap item. |
| Best addon | **GDGS** ([ReconWorldLab/godot-gaussian-splatting](https://github.com/ReconWorldLab/godot-gaussian-splatting)), MIT, v3.3.0 (2026-07-30), ~315 stars, actively maintained (last push 2026-08-25). Pure GDScript + GLSL/Godot shaders, **no native binaries**, so nothing to build per platform. |
| Formats it reads | Binary `.ply` (3DGS layout), `.compressed.ply`, legacy `.splat`, **SOG v2 only**, and on `main` (not yet released) uncompressed `.glb` with `KHR_gaussian_splatting` and NuRec `.usdz`. **No SPZ**, no SOG v3, no compressed glTF splats. |
| Renderers | **Compute** backend: Forward+ only (compute shaders + compositor). **Raster** backend (since 3.2.0-beta): Forward+, Mobile and Compatibility. Selected once at startup; `Auto` falls back to Raster. |
| Platforms | Desktop Forward+ is well verified. Raster on real mobile hardware is **"still in progress"** per the README; there are open/closed reports of trouble on Intel iGPU and macOS. Android and iOS are unverified by anyone. |
| Runtime load from `user://` | **Possible, but not a documented API.** The decoders and the resource builder are plain static GDScript that take a file path and use only runtime APIs (`FileAccess`, `ZIPReader`, `Image.load_webp_from_buffer`). The editor import plugin just calls them and saves the result. The game can call them itself and assign the `GaussianResource` to a `GaussianSplatNode`. Decode speed in GDScript is unmeasured. |
| Sorting and performance | Compute: GPU radix sort per frame, per-tile exact, ~240 B/splat plus tile/sort buffers (~2.8 GB VRAM at 6 M splats). Raster: threaded CPU counting sort, may lag the camera 1–3 frames (mild popping), 144 B/splat. Only third-party desktop numbers exist (see §4). Nothing on phones. |
| Mixing with mesh scenes | Depth-correct occlusion both ways: Compute composites against the scene depth buffer; Raster draws in Godot's transparent pass with the hardware depth test. |
| Lighting | Splats store baked radiance. GDGS 3.3.0 can relight them and cast shadows onto meshes through a **lighting proxy baked in the editor**; splats never **receive** shadows. |
| Does the game still need a mesh? | **Yes**, for collision/physics and for shadow casting. GDGS's collision and proxy bakes are editor tools, so for a downloaded splat the game needs a collision mesh shipped with it (or uses the mesh Rendition). |

**Recommendation:** splats are feasible in the Godot game with GDGS, on desktop with confidence and on phones only after measuring. Keep the mesh Game asset as the default and fallback (as the map already decided), and plan a splat Game asset as **SOG v2** (or `KHR_gaussian_splatting` GLB once GDGS releases it) **plus a collision GLB**. A small Godot prototype **is worth running**, mainly to measure runtime decode time and mobile frame rate (§7).

---

## 1. Engine support and roadmap

- Godot has no splat renderer, importer or glTF extension handler. GDGS's README says so directly: *"Godot does not currently provide built-in support for importing, rendering, and compositing 3D Gaussian Splatting content"* ([README §0x01](https://github.com/ReconWorldLab/godot-gaussian-splatting#0x01-why-this-plugin)).
- GitHub search of `godotengine/godot-proposals` and `godotengine/godot` for "gaussian splatting", "splat", "3DGS" and `KHR_gaussian_splatting` finds nothing relevant (only blur/shadow items). There is no accepted or open proposal, so nothing is on the engine roadmap.
- The glTF side is now standard: `KHR_gaussian_splatting` is **"Complete, Ratified by the Khronos Group"** in the registry (status line in the [extension README](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_gaussian_splatting/README.md); registry update commit 2026-09-03, a further fix 2026-10-13). It stores splats as attributes on a point primitive, so Godot's stock `GLTFDocument` would at best load such a file as a sparse point cloud, not render it as splats. Compression for this extension (SPZ-based) is still a separate draft, not ratified.
- A separate engine fork, **godotGS** ([klausi3D/godotGS](https://github.com/klausi3D/godotGS), MIT), puts a splat module into a Godot **4.5** fork. It is alpha, has "no promise" of API stability, ships nightly Windows/Linux editors only, and its own published benchmark is 12 FPS at 4.9 M visible splats on an RTX 3090 ([README "Current Public Evidence"](https://github.com/klausi3D/godotGS#current-public-evidence)). Switching the game to an engine fork on 4.5 is not compatible with our Godot 4.7 baseline. **Ruled out.**

## 2. Addons

| Project | Licence | State (2026-12-02) | Notes |
|---|---|---|---|
| **GDGS** (ReconWorldLab) | MIT | v3.3.0 2026-07-30; `main` pushed 2026-08-25; Asset Library listing. Responsive owner, merges community PRs. | The only maintained, feature-complete option. Details below. |
| [2Retr0/GodotGaussianSplatting](https://github.com/2Retr0/GodotGaussianSplatting) | MIT | Last push 2024-08 | Compute rasterizer, the origin of GDGS's shaders. Stale. |
| [haztro/godot-gaussian-splatting](https://github.com/haztro/godot-gaussian-splatting) | MIT | Last push 2026-03 | A Godot 4.6 viewer (compute preprocess + radix sort), `.ply` only, set by an export variable. Demo, not a library. |
| [FoveaCore](https://github.com/zedarvates/FoveaCore) | MIT | v0.3.1, 2 stars | Pre-release VR engine experiment for 4.7; native binaries for desktop only; GPU sorting "experimental". Not suitable. |

No GDExtension-based splat renderer of note exists; GDGS is script- and shader-based, which is an advantage for us (it ships on Android and iOS without native builds).

### GDGS in detail

Sources: [README](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/README.md), [docs/rendering-backends.md](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/docs/rendering-backends.md), [docs/relighting.md](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/docs/relighting.md), source on `main` and tag `v3.3.0`.

- **Requirements:** Godot 4.3 or newer. An earlier incompatibility with Godot 4.7 (push constant size, issue [#21](https://github.com/ReconWorldLab/godot-gaussian-splatting/issues/21)) was fixed by PR #23.
- **Formats** (README §0x07): standard binary little-endian 3DGS `.ply` (SH up to degree 3), `.compressed.ply` (PlayCanvas layout), legacy `.splat`, **SOG version 2 only** (`sog_decoder.gd` rejects other versions). On `main` only, committed 2026-08-13 and 2026-08-25 but not yet in a release: **uncompressed** `.glb`/`.gltf` with `KHR_gaussian_splatting` (`gltf_decoder.gd` reads float accessors directly) and NuRec `.usdz` (Scaniverse / Omniverse). **SPZ is not supported** (open request [#11](https://github.com/ReconWorldLab/godot-gaussian-splatting/issues/11)).
- **Version drift to watch:** PlayCanvas `splat-transform` now writes **SOG v3** and keeps v2 only behind `--sog-version 2` ("for older viewers") ([splat-transform README](https://github.com/playcanvas/splat-transform#readme)). A SOG produced with default settings will be rejected by GDGS today.
- **Collision:** editor-only generator (`addons/gdgs/collision`), a GDScript port of PlayCanvas splat-transform's voxel approach; produces `StaticBody3D` + `ConcavePolygonShape3D`, exportable as `.glb`.
- **Relighting (3.3.0):** editor bake of a lighting proxy (4 bytes per splat); up to eight movable lights at runtime; +4.7 % frame time for one light; casts shadows onto geometry through a shadow-only proxy mesh. Limits: cannot remove light baked into the capture, splats do not receive shadows, detail is capped by the proxy's voxel resolution.
- **Known issues:** glitches on 4K displays under VRAM pressure ([#3](https://github.com/ReconWorldLab/godot-gaussian-splatting/issues/3)); flicker at some angles/fast rotation (#22, #31); Intel Iris Xe on Wayland lost the device on Forward+ and stayed blank on Compatibility (#12); errors on macOS (#2); the radix sort shader assumes ≤ 16 subgroups and overruns on Intel SIMD8/16 and Mesa, per a contributor in [#32](https://github.com/ReconWorldLab/godot-gaussian-splatting/issues/32). Very large scenes have no LOD or paging yet (proposal #32).

## 3. Renderers and platforms

From [docs/rendering-backends.md](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/docs/rendering-backends.md):

| | Compute | Raster ("sticker") |
|---|---|---|
| Renderers | Forward+ only | Forward+, Mobile, Compatibility |
| Ordering | GPU radix sort of `(tile \| depth)` keys every frame, exact, no lag | Global back-to-front threaded CPU counting sort, re-runs when the view changes, may lag 1–3 frames |
| VRAM | 240 B/splat + per-frame tile/sort buffers (~2.8 GB at 6 M splats) | 144 B/splat in data textures (FP32 core + FP16 SH) + small order texture |
| Compositing | `CompositorEffect` on `WorldEnvironment`, depth test against scene depth with `depth_bias`/`alpha_cutoff` tuning | Standard transparent pass, hardware depth test, MSAA/VR/multiview work |

- **Desktop (Windows/Linux):** Compute or Raster on Forward+; verified by the maintainer and contributors on NVIDIA. Intel iGPUs are shaky (see §2).
- **Android / iOS:** only through Raster on the Mobile or Compatibility renderer. The README states Raster is verified on desktop Forward+ and Compatibility and that *"coverage on real mobile hardware is still in progress"*. I found no report of GDGS running on a phone. Note the CPU sort: a phone has to counting-sort every splat on a worker thread whenever the camera moves, and the result can lag a few frames.
- **Web:** not relevant for the game.

## 4. Performance numbers that exist

None of these are on our hardware or our assets, and none are on phones.

- GDGS showcase: ~6 M splats rendered in a real-time game scene (no frame rate stated) ([README showcase](https://github.com/ReconWorldLab/godot-gaussian-splatting#showcase)).
- GDGS Compute on an RTX 3060 Ti at 1080p, 43 splat instances: raster pass p99 19.6 ms, whole viewport GPU p99 27.3 ms, peak VRAM 3,895 MiB; a contributor's load-balancing prototype cut that to 4.0 ms / 10.7 ms ([#32](https://github.com/ReconWorldLab/godot-gaussian-splatting/issues/32), not merged).
- GDGS relighting: +4.7 % frame time with one light (README §0x03).
- godotGS (different renderer, for scale): depth sorting is 64–87 % of GPU frame time; 12 FPS at 4.9 M visible splats, 129 FPS at 160 K, on an RTX 3090.

**Unmeasured:** frame time and memory on a mid-range Android or an iPhone; Raster CPU sort cost per splat count on a phone; GDScript decode time for a SOG/PLY at runtime.

## 5. Runtime loading from `user://`

GDGS does not document runtime loading; its Quick Start assumes the editor imports the asset into a `.res`. Reading the source shows a workable path:

- `gaussian_import_plugin.gd` (an `EditorImportPlugin`) only dispatches by extension to `StandardPlyDecoder`, `CompressedPlyDecoder`, `SplatDecoder`, `SogDecoder`, `GltfDecoder` or `NurecDecoder`, each with `static func decode(path: String) -> Dictionary`, then calls `GaussianResourceBuilder.build(canonical)` and saves the resource.
- Those decoders and the builder are `RefCounted` scripts using only runtime APIs: `FileAccess`, `ZIPReader` + `Image.load_webp_from_buffer` for SOG (WebP decode works in export templates, see #13 research), `PackedByteArray.decode_float` for glTF. The `@tool` annotation does not stop them running in a game.
- `GaussianSplatNode.gaussian` is an exported property with a setter that registers the resource with the active backend, so it can be assigned at runtime.

So the game can do roughly: download → verify `sha256` (spec §3.10) → `SogDecoder.decode("user://scans/<id>/<sha>.sog")` → `GaussianResourceBuilder.build(...)` → assign to a `GaussianSplatNode`, and optionally `ResourceSaver.save` the built resource into the `user://` cache so later launches skip decoding. **Caveats:** this uses internal scripts that may change between GDGS versions (pin a version, vendor the addon); decoding loops over every splat in GDScript, which could take seconds for millions of splats and should run on a thread; nothing here has been run yet.

The editor-only parts (collision bake, lighting-proxy bake in `addons/gdgs/collision` and `addons/gdgs/lighting`) are not designed for runtime and were not checked for it. A downloaded splat therefore arrives **unlit by scene lights, without collision and without shadow casting** unless those artefacts are produced elsewhere and shipped with it.

## 6. Does the game still need a mesh?

Yes:

- **Collision/physics:** splats have no surfaces. The proven route is a voxel-derived collision mesh. PlayCanvas `splat-transform` (MIT, Node.js, actively maintained) can emit one server-side: `--collision-mesh [smooth|faces]` writes a `.collision.glb` next to a `.voxel.json` ([README](https://github.com/playcanvas/splat-transform#readme), [guide](https://developer.playcanvas.com/user-manual/splat-transform/collision/)). That GLB loads at runtime through `GLTFDocument` like any mesh (subject to #13's limits: no Draco/meshopt/quantization). Alternatively the mesh Rendition of the same Scan can serve as collision, since the map keeps a mesh fallback anyway.
- **Shadows:** splats never receive shadows; they cast them only through GDGS's baked proxy mesh. A low-poly mesh can be used as a shadow-only caster instead.
- **Relighting:** GDGS needs its baked lighting proxy; without it splats show the lighting of the capture, which can clash with a lit game scene.
- **Fallback:** devices where splats are too slow (likely older phones) need the mesh Game asset, consistent with the map's standing decision.

## 7. Recommendation and prototype

1. **Feasible, with GDGS as the renderer.** It is MIT, maintained, platform-neutral (no native code), depth-composites with mesh scenes, and its decoders can run at runtime on files in `user://`. There is no engine-native alternative and none planned.
2. **Splat Game asset format:** plan for **SOG v2** now (compact WebP-in-ZIP, supported by GDGS and writable by splat-transform with `--sog-version 2`). Keep `KHR_gaussian_splatting` GLB as the standards-based option once GDGS releases its glTF decoder, noting it is uncompressed and therefore much larger. Do not plan on SPZ or SOG v3 for Godot today.
3. **Ship a collision GLB with every splat Game asset** (server-generated with splat-transform), or reuse the mesh Rendition. The mesh fallback stays mandatory.
4. **Phones are the open risk.** Mobile/Compatibility support exists only through the beta Raster backend with a CPU sort, and nobody has published phone results.

**A Godot prototype is worth running**, scoped small:
- Godot 4.7.2, GDGS v3.3.0 vendored, exported (not editor) builds for Windows and one mid-range Android device (plus an iPhone if available).
- Load a SOG v2 from `user://` through the decoder path in §5; measure decode time and peak RAM for ~0.5 M, 1 M and 3 M splats; check that a cached built `.res` reloads faster.
- Measure frame time and VRAM with Compute (desktop) and Raster (desktop + phone), with a mesh scene around the splat to confirm depth mixing.
- Load a splat-transform `.collision.glb` with `GLTFDocument` and walk a character on it.

Its results would set size limits for a splat Game asset (map: "Not yet specified") and decide whether phones get splats or the mesh fallback.

## Sources

- GDGS: [repository](https://github.com/ReconWorldLab/godot-gaussian-splatting), [README](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/README.md), [rendering backends](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/docs/rendering-backends.md), [relighting](https://github.com/ReconWorldLab/godot-gaussian-splatting/blob/main/docs/relighting.md), [releases](https://github.com/ReconWorldLab/godot-gaussian-splatting/releases), [issues](https://github.com/ReconWorldLab/godot-gaussian-splatting/issues), source files `addons/gdgs/importers/*`, `addons/gdgs/runtime/nodes/gaussian_splat_node.gd`, `addons/gdgs/runtime/resources/gaussian_resource.gd`; [Asset Library entry](https://godotengine.org/asset-library/asset/5076).
- [KHR_gaussian_splatting](https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_gaussian_splatting/README.md) (Khronos glTF registry).
- [PlayCanvas splat-transform](https://github.com/playcanvas/splat-transform) and its [collision guide](https://developer.playcanvas.com/user-manual/splat-transform/collision/).
- [klausi3D/godotGS](https://github.com/klausi3D/godotGS), [2Retr0/GodotGaussianSplatting](https://github.com/2Retr0/GodotGaussianSplatting), [haztro/godot-gaussian-splatting](https://github.com/haztro/godot-gaussian-splatting), [zedarvates/FoveaCore](https://github.com/zedarvates/FoveaCore).
- GitHub search of `godotengine/godot-proposals` and `godotengine/godot` (2026-12-02).
- Prior research: `research/godot-runtime-gltf.md` (#13) on branch `research/godot-runtime-gltf`.
