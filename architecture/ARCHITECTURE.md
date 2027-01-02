# ViMu — System Architecture (as-is)

> **Snapshot:** 2026-11-15
> **Backend:** `vimu_payload` @ `dev` (`8997dbc`)
> **App:** `Collector_App/vimu_collector_app/collector_app` @ `develop` (`0dad6b0`)
> **Diagrams:** [`vimu-system-overview.excalidraw`](./vimu-system-overview.excalidraw) shows the big picture: the collector app, the Payload backend, the worker and the data stores, and who talks to whom. [`vimu-system-architecture.excalidraw`](./vimu-system-architecture.excalidraw) shows the components, endpoints and flows. Open them at [excalidraw.com](https://excalidraw.com) (File → Open) or with the VS Code *Excalidraw* extension.
> **Built so far for Scan storage:** the object store (Garage behind Caddy) runs in docker compose (§4.1, #28); ordinary images live in it (#29); the `scans` collection exists (§3.4, #30); Providers upload a Game asset into `vimu-private/incoming/` from the Scan panel (§3.5, #31); the `worker` container checks it is a GLB and makes it live, with a Grant for the Provider (§3.6, #32), together with a generated Preview and Poster in `vimu-public/scans/`, and sets the Valuable's `scanReady` (§3.6, #34). The app doesn't show Previews yet (#35).
> **Planned, not implemented:** the rest of Scan storage and delivery. See §9, [`scan-storage-spec.md`](./scan-storage-spec.md) and the ADRs in [`docs/adr/`](../docs/adr/).

This document describes the system **as it is implemented today**. It is not a target design. Use it as the starting point for planning further work. When the architecture changes, update this file and the diagrams in the same PR.

---

## 1. Overview

ViMu has three parts:

1. **Flutter Collector App.** The mobile client for end users ("collectors"). Users find valuables (artefacts and sights) near their location, look at them (including a 3D model), and "collect" them.
2. **Payload CMS backend.** A Next.js app with Payload 3 embedded. It provides the REST API, custom geo endpoints, the admin UI for content editors, and the web pages that email links point to.
3. **Storage.** MongoDB holds all structured data. The object store (Garage, bucket `vimu-public` under `media/`) holds all uploaded files (images and `.glb` 3D models), served from the files address. Gmail sends the transactional emails.

**Firebase / Cloud Storage is no longer part of any live data path.** Before the Payload refactor (app commit `7c7e43d`, Jul 2026), the app loaded `.glb` models from the Firebase Storage bucket `collectclient.firebasestorage.app`. That code was removed. All media now comes from Payload. What remains of Firebase in the app is inert: the startup init call, an unused helper, unused packages and a template scaffold (see §6).

```mermaid
flowchart LR
  subgraph Actors
    C[Collector<br/>mobile user]
    E[Provider / Admin<br/>browser]
    M[Registered user<br/>mail inbox]
  end

  subgraph App["Flutter Collector App"]
    V[Views] --> H[flutter_hooks<br/>useFetch*]
    V --> G[GetX controllers]
    H --> R[Repositories]
    G --> R
    R --> AC[ApiClient<br/>JWT + refresh]
    AC <--> TS[TokenStorage<br/>secure storage]
    P3D[ObjectPreviewPage<br/>model_viewer_plus]
    FB[Firebase SDK<br/>legacy, inert]
  end

  subgraph Payload["Payload CMS backend (Next.js, :3000)"]
    REST["/api/* REST (auto)"]
    GEO["/api/geo/* custom routes"]
    ADM["/admin UI"]
    WEB["/verify-email, /reset-password"]
    CORE[Collections + access control + hooks]
    REST --> CORE
    GEO --> CORE
    ADM --> CORE
    WEB --> CORE
  end

  WK[worker container<br/>payload jobs:run --queue scans<br/>gltfpack + Playwright Chromium]
  DB[(MongoDB)]
  FS[(Garage behind Caddy<br/>vimu-public/media + scans, vimu-private)]
  SMTP[Gmail SMTP]
  OSM[OSM tile server]
  FBS[(Firebase Storage bucket<br/>orphaned)]

  C --> V
  AC -- "JSON + Authorization: JWT" --> REST
  AC -- "GET ?latitude&longitude" --> GEO
  P3D -- "GET <files address>/media/*" --> FS
  E --> ADM
  CORE --> DB
  CORE --> FS
  E -- "PUT Game asset into incoming/" --> FS
  WK --> DB
  WK -- "S3 API via Caddy" --> FS
  CORE --> SMTP --> M --> WEB
  App -- tiles --> OSM
  FB -. unused .-> FBS
```

---

## 2. Flutter Collector App

**Location:** `C:\Users\Bene\Documents\ViMu\Collector_App\vimu_collector_app\collector_app`
**Stack:** Flutter / Dart ≥ 3.3, GetX (routing, DI, controllers), `flutter_hooks` (data fetching), `http`, `flutter_secure_storage`, `flutter_map` (OpenStreetMap), `geolocator`, `model_viewer_plus`, `cached_network_image`.

### 2.1 Layers

| Layer | Path | Responsibility |
|---|---|---|
| Views | `lib/views/**` | Screens. `entrypoint.dart` has 4 bottom tabs: Home, Search, Map, Profile. Detail pages: Site, Valuable, Category, Collect, Collected ("Vault"), ObjectPreview (3D). Auth: Login, Register, Forgot password, LoginRedirect. |
| Data hooks | `lib/hooks/*.dart` | 11 `useFetch*()` hooks. Each one calls `determinePosition()` (GPS), then a repository, and returns `FetchHook{data,isLoading,error,refetch}`. |
| Controllers | `lib/controllers/*.dart` | GetX controllers. `AuthController` keeps the session in memory (loaded once in `main()` via `bootstrap()`). Login / Registration / ForgotPassword / Collect / SearchValuable call repositories. TabIndex / Category / Valuable / UserLocation hold UI state. |
| Repositories | `lib/repositories/*.dart` | One class per backend resource. Each one maps Payload JSON to `lib/models/*`. `ProvidersRepository` exists but nothing calls it. |
| Services | `lib/services/*.dart` | `ApiClient` (HTTP, JWT, refresh, error normalisation), `TokenStorage` (secure storage), `location_service` (GPS, fallbacks, `openMaps()`), `tile_provider` (OSM layer), `glb_downloader` (legacy Firebase, unused). |
| Models | `lib/models/*.dart` | `ValuableModel`, `SiteModel`, `CategoryModel`, `ProviderModel`, `MediaModel`, `UserValuable`, `AppUser`, `AuthSession`, `ApiError`. |

### 2.2 Networking: `ApiClient`

- **Base URL:** `appBaseUrl` in `lib/constants/constants.dart`. It is hard-coded to a LAN IP (`http://192.168.0.193:3000`). There are no build flavors or environments.
- **Auth header:** `Authorization: JWT <token>`. The app does not use cookies.
- **Refresh before expiry:** before every non-auth request, if the token expires in less than 5 minutes, the client calls `POST /api/users/refresh-token`.
- **Refresh after rejection:** on a `401`/`403`, the client refreshes once and retries. If the refresh fails, it clears the session and sends the user to `LoginRedirect` (Payload returns 403 for both "unauthenticated" and "forbidden", so a failed refresh is the only reliable sign of an expired session).
- **Errors:** Payload's `{errors:[{message}]}` and `{message}` shapes become `ApiException(ApiError)`.
- Android has `usesCleartextTraffic="true"`, so plain HTTP to the LAN dev server is allowed.

### 2.3 Session storage: `TokenStorage`

`flutter_secure_storage` (iOS Keychain / Android Keystore) stores three keys: `auth_token`, `auth_token_exp` and `auth_user` (JSON). It replaced the older plaintext `GetStorage`. `GetStorage.init()` still runs in `main()`.

### 2.4 Media and 3D

- Media URLs are absolute URLs on the files address (`S3_PUBLIC_BASE_URL`, e.g. `http://<LAN IP>:3902/media/<filename>`), and `MediaModel.fullUrl` uses them as they are. It still rebuilds URLs whose path starts with `/api/` against `appBaseUrl`, because Payload anchors those to its own `serverURL` (e.g. `localhost`), which a device can't reach.
- Images load through `cached_network_image` straight from the files address; Payload isn't involved.
- 3D: `ObjectPreviewPage` uses `model_viewer_plus` with `src = valuable.mediaFiles[0].fullUrl`. The `.glb` file is stored in Payload media, so it also comes from the files address. The WebView serves its bundle from a random localhost port, so the `.glb` request is cross-origin. This is why the backend sets `cors: '*'`.

### 2.5 Maps and location

- The map uses `flutter_map` with OpenStreetMap tiles from `tile.openstreetmap.org` and the user agent `com.vimu.collector_app`. `google_maps_flutter` is a dependency but is not used.
- `geolocator` provides GPS. If the device reports the emulator's default location, the app uses a Kiel location instead. If GPS fails, `UserLocationController` falls back to London.
- Directions open Google Maps or Apple Maps through `url_launcher` deep links.

### 2.6 Tests

`test/` covers `ApiClient`, `AuthRepository`, `ValuablesRepository`, `UserValuablesRepository` and `MediaModel` (with mocktail).

---

## 3. Payload CMS backend

**Location:** this repo (`vimu_payload`)
**Stack:** Node 22.23.5 (pinned in `package.json` `engines`, the `Dockerfile` and `docker-compose.yml`), Next.js 16.4 (App Router), Payload 3.94.2 (every `@payloadcms/*` package on the same version), TypeScript, `@payloadcms/db-mongodb`, `@payloadcms/email-nodemailer`, `@payloadcms/richtext-lexical`, `sharp`. Everything runs as one Node process on port 3000. The Scan worker (§3.6) runs the same code and adds glTF Transform, `draco3dgltf`, Playwright and the native gltfpack.

### 3.1 HTTP surface

| Surface | Source | Used by |
|---|---|---|
| REST API (auto-generated, full CRUD per collection) | `src/app/(payload)/api/[...slug]/route.ts` | App (auth, user-valuables, providers, media files), admin UI |
| Custom geo routes `/api/geo/*` | `src/app/(payload)/api/geo/**/route.ts` | App (all discovery screens) |
| Scan upload endpoints `POST /api/scans/upload-url`, `POST /api/scans/commit` (§3.5) | `src/lib/scanUploads.ts`, registered on the `scans` collection | Scan panel in `/admin` |
| Admin UI `/admin` | `src/app/(payload)/admin/**` | Providers and admins (browser) |
| Web pages `/verify-email`, `/reset-password` | `src/app/(frontend)/**` | Users clicking email links |
| GraphQL `/api/graphql`, `/api/graphql-playground` | `src/app/(payload)/api/graphql*` | Nobody (on by default) |
| `/my-route` | `src/app/my-route/route.ts` | Nobody (left over from the template) |

### 3.2 Endpoints the app calls

| App call | Endpoint | Handler | Auth |
|---|---|---|---|
| `AuthRepository.register` | `POST /api/users` | Payload REST | public |
| `AuthRepository.login` | `POST /api/users/login` | Payload REST | public |
| `AuthRepository.refreshToken`, `ApiClient._refresh` | `POST /api/users/refresh-token` | Payload REST | JWT |
| `AuthRepository.logout` | `POST /api/users/logout` | Payload REST | JWT |
| `AuthRepository.forgotPassword` | `POST /api/users/forgot-password` | Payload REST | public |
| `CategoriesRepository.all` / `top` | `GET /api/geo/categories`, `/api/geo/categories/top` | `geo/categories/**` | public |
| `SitesRepository.random` / `closest` / `byId` | `GET /api/geo/sites/{random,closest,by-id/:id}` | `geo/sites/**` | public |
| `ValuablesRepository.random` / `closest` / `byId` | `GET /api/geo/valuables/{random,closest,by-id/:id}` | `geo/valuables/**` | public |
| `ValuablesRepository.bySite` / `byProvider` / `byCategory` / `byTag` | `GET /api/geo/valuables/by-{site,provider,category,tag}/:x` | `geo/valuables/**` | public |
| `UserValuablesRepository.collect` | `POST /api/user-valuables?depth=3` | Payload REST + `beforeChange` hook | JWT |
| `UserValuablesRepository.listMine` | `GET /api/user-valuables?depth=3` | Payload REST (access returns only the user's own records) | JWT |
| `ProvidersRepository.byId` (not called) | `GET /api/providers/:id?depth=1` | Payload REST | public |
| Images / 3D | `GET <S3_PUBLIC_BASE_URL>/media/:filename` | Garage's website endpoint behind Caddy (not Payload) | public |

All geo routes except `categories` require `?latitude=&longitude=` and return `400` without them. `random` takes an optional `limit` (default 5 for sites, 15 for valuables). `closest` and the `by-*` list routes are not paginated and return every match sorted by distance.

### 3.3 How the geo routes work (`src/lib/geo.ts`)

1. `parseLatLng` / `parseLimit` read the query params.
2. `geoNearIds` runs a `$geoNear` aggregation directly on the underlying mongoose model (`payload.db.collections[...]`). It returns `{_id, distance}` (distance in metres) and can add a `$sample` stage (for `random`) and an extra match (`relationEqualsFilter` for site/provider/category, `tags.tag` for tag).
3. `hydrateGeoMatches` loads the full documents with `payload.find({ where: { id: { in } }, depth: 2 })`, so access control, hooks and population all apply. It then restores the distance order and adds the `distance` field.
4. The `by-id` routes use `payload.findByID` and compute `haversineDistance` in JS.

Point fields are stored as `[lng, lat]`. Payload creates the `2dsphere` index that `$geoNear` needs.

### 3.4 Collections and data model

All collections also have `id`, `createdAt` and `updatedAt`. Relationships are stored as ObjectIds and populated through `?depth=N`.

| Collection | Key fields | Relations | Access |
|---|---|---|---|
| `users` (auth) | email, password, `_verified`, name, surname, nickname?, lastname?, **role** `client\|provider\|admin` (default `client`, `saveToJWT`) | — | create: public · read/update: self, or admin for all · delete: admin · `role` field create/update: admin only (others get the default `client`) |
| `media` (upload, stored in `vimu-public/media/` by `@payloadcms/storage-s3`) | alt, filename, mimeType, filesize, **url** (on the files address), width/height, prefix (`media`) | `user? → users` | read: public · write: provider or admin |
| `providers` | name | `user → users` | read: public · write: provider or admin |
| `sites` | title, time, address, isAvailable, location (point) | `provider → providers`, `image? → media`, `logo? → media` | read: public · write: provider or admin |
| `valuables` | title, type `Artefact\|Sight`, subtype? (14 values), data{title, artist?, year?, description?}, tags[]{tag}, price, location (point), **scanReady** (default false, indexed; set by the worker, §3.6), `scanPanel` (a `ui` field, not stored: the Scan panel, §3.5) | `site → sites`, `provider → providers`, `publisher → users`, `category → categories`, `images[].image → media`, `mediaFiles[].file → media` (the app treats `[0]` as the `.glb`), **`scan? → scans`** | read: public · write: provider or admin · `scan` and `scanReady`: set only by the server (field access `serverOnly`; read-only in `/admin`) |
| `scans` (plain collection, not an upload collection, [ADR 0002](../docs/adr/0002-scans-bypass-payload-upload-collections.md)) | One group per Rendition: `gameAsset` {key, size, sha256, triangles, textures[]{width, height}, warnings[]}, `source` {key, size, filename}, `preview` {key, url, size, triangles, replacedByAdmin}, `poster` {key, url}; `url` is virtual (not stored): the public URL built from `key` with `publicFileUrl` on every read; plus `pending` {uploadId, rendition `game-asset\|source\|preview`, state `queued\|processing\|failed` (indexed), step, startedAt, warnings[], problems[]{message, hint}} | `valuable → valuables` (required, **unique**: one Scan per Valuable) | read: public, but a logged-in provider sees only the Scans of their own Valuables (`valuable.provider.user`) · `gameAsset`, `source`, `pending` fields: admins and the Valuable's Provider only (`canReadPrivateScanFields`, also when populated through a Valuable) · create/update/delete: nobody through the API; the server writes with the Local API and `overrideAccess` · hidden from the `/admin` nav for clients |
| `categories` | name (`"More"` is a special catch-all that `/top` always appends) | `icon → media` | read: public · write: provider or admin |
| `user-valuables` | origin `acquired\|granted` (server-set, clients always get `acquired`; the worker creates Grants, §3.6), price and paymentStatus `Pending\|Completed\|Failed` (server-set, admin-only to change), paymentMethod `Stripe\|Paypal` (required for paid acquisitions) | `user → users` (set from `req.user` by the `beforeChange` hook), `valuable → valuables` | read: own records (admin: all) · create: any logged-in user · update/delete: admin |

Access helpers are in `src/access/roles.ts`: `isProviderOrAdmin`, `isAdmin`, `isAdminField`. Scan helpers are in `src/access/scans.ts`: `canReadPrivateScanFields`, `mayUploadScan`, `providerUserOfValuable` (cached per request on `req.context`) and `serverOnly`.

The first upload request creates a Valuable's Scan (§3.5); the worker makes its Game asset, Preview and Poster live together and then sets the Valuable's `scanReady` (§3.6). `scanReady` doesn't filter the geo routes yet (#35).

### 3.5 Scan uploads

Built in [#31](https://github.com/Bene97Kiel/vimu_payload/issues/31) (spec §3.4, §3.6, §3.7). Only the Game asset can be uploaded so far; Source and the admin Preview replacement come later.

- **Scan panel** (`src/components/ScanPanel.tsx`): a `ui` field on the Valuable's edit view, hidden for AUDIO and MOVIE (and asking to save first on a new Valuable). It shows the live Renditions (Game asset size, triangles and SHA-256; the Preview's size and triangles with a link to its `.glb`; the Poster as a thumbnail linking to the image, both on the files address, #34) and the pending upload (state, step, warnings, problems), reloads every 5 s while an upload is queued or processing, and gives admins and providers a `.glb` file picker with a progress bar.
- **`POST /api/scans/upload-url`** `{ valuableId, rendition: 'game-asset', filename, size }` → `{ uploadId, url, expiresAt, scanId }`. Checks, in order: admin or provider role (else 403), the Valuable exists (404), the caller is an admin or the user of the Valuable's Provider (`mayUploadScan`, else 403), the subtype has a Scan (400 `no_scan`), the Rendition is `game-asset` (400), the filename ends in `.glb` (400 `wrong_type`), the size is 1 byte to 500 MB (MiB, 400 `too_large`). Then it creates the Scan if there is none and links it (`valuables.scan`), and signs one `PUT` to `vimu-private/incoming/<uploadId>`, valid 15 minutes, with `content-length` signed, so the store refuses any other size.
- **The browser `PUT`s the file straight to the S3 address** (CORS: the admin origin `NEXT_PUBLIC_SERVER_URL`, §4.1). Payload never receives the bytes.
- **`POST /api/scans/commit`** `{ uploadId }` → `{ scanId, pending }`. Checks the role and the caller's right to the Scan's Valuable (403), that the file is in `incoming/` (409 `not_uploaded`), then sets `pending` to `{ uploadId, rendition, state: queued }`, clearing step, warnings and problems, and queues the Game asset job (§3.6). The newest commit wins; committing the same upload again changes nothing.
- **Upload ids** are `<scanId>.<rendition>.<uuid>`. Only Payload's key can write into `incoming/`, so an object there proves the server signed that id for that Scan and Rendition; nothing is stored between sign and commit.
- Errors are `{ errors: [{ message, code }] }`. Anonymous callers get 403 too, like the rest of Payload.
- Payload's S3 client for this is `storeClient()` in `src/lib/storage.ts`, with the same settings as the `media` plugin.

### 3.6 Scan processing (worker)

Built in [#32](https://github.com/Bene97Kiel/vimu_payload/issues/32) (spec §3.1, §3.5 steps 1–3 and 6–7, ADR 0003) and [#34](https://github.com/Bene97Kiel/vimu_payload/issues/34) (spec §3.5 steps 4–7: Preview, Poster, `scanReady`). The Game asset limits (#33), retries with the 10-minute kill of gltfpack and Chromium (#36) and the admin Preview replacement (#40) are not built yet.

- **Payload Jobs.** `jobs` in `payload.config.ts` registers one task, `processGameAsset` (`src/jobs/processGameAsset.ts`), with `enableConcurrencyControl` and the concurrency key `scan:<scanId>` (exclusive): one job at a time per Scan. Commit queues it on the `scans` queue with `{ scanId, uploadId }`. Payload itself never runs jobs (no `autoRun`).
- **`worker` service** in `docker-compose.yml`: built from `docker/worker.Dockerfile`: `node:22.23.5-bookworm-slim` (glibc; `npm ci` with the repo's `.npmrc`), plus the **native gltfpack 1.3** (meshoptimizer's `gltfpack-ubuntu.zip` release asset, SHA-256 checked, in `/usr/local/bin`) and **Playwright's Chromium headless shell** with its system libraries (`npx playwright install --with-deps --only-shell chromium`, the build that matches the pinned `playwright` package, in `/ms-playwright`). This keeps the Node pin instead of the Playwright Ubuntu image spec §3.1 names. The image is about 1.9 GB. It runs `npm run worker`, which is `payload jobs:run --queue scans --cron "*/10 * * * * *"`: the same code and config as Payload, checking the queue every 10 s. `./src` is mounted read-only, so it runs the checkout's code; rebuild after package changes (`docker compose up -d --build worker`). `.env` comes in as `env_file`; `WORKER_DATABASE_URL` overrides `DATABASE_URL` when Mongo is reached differently from inside Docker (for example `mongodb://host.docker.internal:27017/<db>` when Mongo runs on the host), and compose sets `GLTFPACK_PATH` to the image's own binary. Limits: `mem_limit: 4g` (the 2.2 M-triangle amphora peaked at about 2.4 GB RSS for Node, gltfpack and Chromium together) and `shm_size: 1gb` for Chromium. `npm run worker` also works on the host, with gltfpack and Chromium installed there (§3.9).
- **The job**, while `pending.uploadId` is still its upload. Each step is shown in the panel as `processing: <step>`:
  1. `download`: streams `incoming/<uploadId>` to the container's temp disk, computing the SHA-256 on the way.
  2. `validate`: checks it is a GLB (`src/lib/glb.ts`: magic, glTF version 2, declared length, a readable JSON chunk with `asset.version`) and counts its triangles from the JSON chunk (`glbTriangles`: each mesh once, triangle strips and fans included, points and lines not). A GLB without triangles is a file problem.
  3. `copy`: server-side copy to `vimu-private/scans/<scanId>/game-asset-<revId>.glb`, with `revId` a fresh ULID (`src/lib/ulid.ts`), shared by the three files of this upload, and `x-amz-copy-source-if-match` set to the ETag it hashed.
  4. `preview` (`src/lib/preview.ts`, recipe from #18): the native gltfpack runs on the Game asset as uploaded with `-si <50 000 ÷ source triangles, at most 1> -sp -noq` (permissive simplification that keeps the export's normals, no quantization; no weld, no regenerated normals). glTF Transform then turns the base colour into a JPEG of at most 2048² (quality 85), only scales other textures down to 2048² in their own format, prunes (a single-colour texture becomes the material's colour), dedups and Draco-compresses (edgebreaker). The result is uploaded to `vimu-public/scans/<scanId>/preview-<revId>.glb`. gltfpack is `GLTFPACK_PATH`, or `gltfpack` on the PATH; if it is missing the job fails with a message that says so.
  5. `poster` (`src/lib/poster.ts`): headless Chromium (software WebGL: `--use-angle=swiftshader --enable-unsafe-swiftshader`) opens a page with model-viewer 3.2.0, the app's version (vendored in `vendor/model-viewer-3.2.0/`, because the npm package's `postinstall` breaks `npm ci`), at 1024 × 1024 with `minimumRenderScale = 1`. Every request is answered by Playwright's router from local files: the page, model-viewer, the Preview, and the Draco decoder from the `draco3dgltf` package (model-viewer would otherwise fetch it from Google's CDN); anything else is refused and reported. The page waits for model-viewer's `load` event, then for frames that show the model (no fixed sleep), takes `toBlob({ idealAspect: true })` as PNG and retries until it has a non-transparent pixel (up to 2 minutes). sharp fits it into 1024² on white and writes a JPEG (quality 85) to `vimu-public/scans/<scanId>/poster-<revId>.jpg`. The browser is closed in `finally`.
  6. `switch`: one atomic update sets `gameAsset` {key, size, sha256, triangles}, `preview` {key, size, triangles, `replacedByAdmin: false`} and `poster` {key}, and clears `pending`, only if the upload is still the pending one. The first time a Scan has a live Game asset, the user of the Valuable's Provider gets a **Grant** (UserValuable `origin: granted`, price 0, Completed, no payment method), unless they already have one for this Valuable. Then the Valuable's `scanReady` becomes true if it isn't yet (written to the model directly, like the switch).
  7. Clean up: deletes the incoming file and the previous revision's Game asset, Preview and Poster, in both buckets.
- **Superseded uploads.** Every step checks that the upload is still the pending one (a newer commit won, or the Scan is gone). If not, or if the switch finds it replaced, the job deletes everything it stored so far (the Game asset copy, the Preview and the Poster, in both buckets) and its incoming file, and stops.
- **File problems** (not a GLB, damaged, no triangles, the incoming file gone, or uploaded again during processing): `pending.state = failed` with a message and a hint, the incoming file is deleted, the live version is untouched, no retry.
- **Our problems** (store, database, gltfpack or Chromium failing, crash): `pending.state = failed` with "Processing failed on our side; an admin will look at it.", everything the job stored is deleted, the incoming file is kept, and the job fails in `payload-jobs` (`retries: 0` until #36). gltfpack refusing a broken file counts as ours until #33's glTF-Validator check rejects such files first.
- The job's writes to `pending`, the switch and `scanReady` go straight to the mongoose models (`payload.db.collections.*`), the Scan's with `pending.uploadId` in the filter, because Payload's update can't make a write conditional. The Grant is created with the Local API. `src/lib/preview.ts` and `src/lib/poster.ts` are imported only when a job runs; `next.config.ts` keeps glTF Transform and `draco3dgltf` out of Payload's server bundle.
- **Measured** on the amphora test Scan (240 MB, 2.2 M triangles) in the worker image: Preview 58 920 triangles and 1 019 404 bytes (0.97 MiB), Poster 100 KB; download 3 s, check and copy 1 s, Preview 22 s, Poster 4.5 s; peak about 2.4 GB RSS.

### 3.7 Auth and email

- Payload's built-in auth on `users` signs JWTs with `PAYLOAD_SECRET`. `role` is included in the JWT.
- `auth.verify` is on, so a new account has to verify its email before it can log in. `auth.forgotPassword` is on too. Email HTML comes from `src/collections/Users/emails.ts`, and the links are built from `serverURL` (`NEXT_PUBLIC_SERVER_URL`).
- `/verify-email` calls `payload.verifyEmail()` on the server. `/reset-password` is a client form that posts to `/api/users/reset-password`.
- **Admins.** An admin is any user with `role: admin`. The first admin comes from `ADMIN_EMAIL` / `ADMIN_PASSWORD` at startup when the database has no admin (see §3.8). After that, admins manage roles in `/admin`; only admins can set `role`. Any logged-in user can open `/admin` (no `access.admin` rule), which is intended for the planned provider self-onboarding.
- Email goes through nodemailer with Gmail (`AUTH_EMAIL` / `AUTH_PASSWORD`, an app password). `skipVerify: true` skips the SMTP check at boot.

### 3.8 Configuration (`.env`)

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | MongoDB connection string (local, or the `mongo` service in `docker-compose.yml`) |
| `PAYLOAD_SECRET` | JWT signing and encryption secret |
| `AUTH_EMAIL`, `AUTH_PASSWORD` | Gmail SMTP sender |
| `NEXT_PUBLIC_SERVER_URL` | Payload `serverURL`: base for email links |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` (+ optional `ADMIN_NAME`, `ADMIN_SURNAME`) | First admin, created at startup by `src/lib/bootstrapAdmin.ts` (`onInit`) **only if no admin exists**. If the email already belongs to a user, that user is promoted. Never re-applied after that. |
| `S3_ENDPOINT`, `S3_HOST`, `S3_PUBLIC_BASE_URL`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Object store addresses and Payload's S3 key (§4.1). Store-neutral names. Payload uses them for `media` (`src/lib/storage.ts`) and logs an error at startup if one is missing. |
| `GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN` | Garage's own secrets, used by `garage` and `garage-init` only (§4.1). |
| `WORKER_DATABASE_URL` (optional) | `DATABASE_URL` for the `worker` container, when Mongo is reached differently from inside Docker (§3.6). |
| `GLTFPACK_PATH` (optional) | The native gltfpack binary for jobs run on this machine (`npm run test:int`, `npm run worker`); empty means `gltfpack` on the PATH. The `worker` container ignores it and uses its own (§3.6, §3.9). |

`cors: '*'` is set on purpose (see §2.4). The JSDoc in `payload.config.ts` explains why.

### 3.9 Tests

- `tests/int/`: Vitest integration tests for access control, geo endpoints, user-valuables ownership, Scan access (`scans.int.spec.ts`), Scan upload access and size rules (`scan-uploads.int.spec.ts`), the Game asset job with its Preview, Poster, joint switch, `scanReady`, Grants, clean-up of old revisions and of superseded uploads in both buckets, the GLB check and the triangle count (`scan-processing.int.spec.ts`, which runs the jobs in-process on GLBs made by `tests/helpers/meshGlb.ts`), media in the object store (`media-storage.int.spec.ts`) and a basic API check.
- Every test that uploads media or Scan files needs the store running: `docker compose up -d garage garage-init caddy`, with the `.env` addresses pointing at this machine's current LAN IP.
- Jobs run in-process need what the worker image has, on this machine:
  - the **native gltfpack 1.3**: the `gltfpack-windows.zip` (or `-macos`/`-ubuntu`) asset of [meshoptimizer's v1.3 release](https://github.com/zeux/meshoptimizer/releases/tag/v1.3), unpacked anywhere, with `GLTFPACK_PATH` in `.env` pointing at the binary (or the binary on the PATH). Without it the job fails with "gltfpack not found";
  - **Playwright's Chromium**: `npx playwright install chromium` (the same install the e2e tests use).
- Each Scan job takes a few seconds (gltfpack, then Chromium rendering in software), so `scan-processing.int.spec.ts` allows 2 minutes per test.
- The tests share the database in `DATABASE_URL`. Stop the worker container (`docker compose stop worker`) while running `npm run test:int`, or point `DATABASE_URL` at a database of its own: the worker would process the uploads `scan-uploads.int.spec.ts` commits while that file still checks them.
- `tests/e2e/`: Playwright tests for the admin and frontend, including an upload from the Scan panel through to a live Game asset, Preview and Poster with the panel's links (`scan-upload.e2e.spec.ts`, which needs the store and the admin at `http://localhost:3000`, the origin the private bucket's CORS allows; it runs the job itself, so the worker container is optional, but gltfpack is needed as above).

---

## 4. Storage

| Store | What lives there | Accessed by | Notes |
|---|---|---|---|
| **MongoDB** | All collection documents | Payload (mongoose adapter); `lib/geo.ts` also aggregates on the raw models | `src/migrations/` has 2 empty placeholder migrations |
| **Garage** (object store, §4.1) | `vimu-public/media/`: every upload (site images and logos, category icons, valuable images, `.glb` models). `vimu-public/scans/<scanId>/preview-<revId>.glb` and `poster-<revId>.jpg`: live Previews and Posters (§3.6). `vimu-private/incoming/`: Game assets uploaded from the Scan panel (§3.5), waiting for the worker. `vimu-private/scans/<scanId>/game-asset-<revId>.glb`: live Game assets (§3.6) | Payload through `@payloadcms/storage-s3` (`src/lib/storage.ts`) and `storeClient()` for Scan uploads and the worker; clients read `media/*` and `scans/*` from the files address; the admin's browser `PUT`s into `incoming/` | Runs in docker compose behind Caddy. One copy on one node; no backups yet. |
| **Firebase Storage** `collectclient.firebasestorage.app` | Older 3D models (`models/*.glb`) | Nothing at runtime | Orphaned. The app's `cors.json` allows GET from any origin. See §6. |

The local `./media` folder is no longer used (#29). `scripts/upload-local-media.ts` copied the old test images into the store once; the folder can be deleted.

> **Planned:** Sources in the store. See §9.

### 4.1 Object store in docker compose

Built in [#28](https://github.com/Bene97Kiel/vimu_payload/issues/28) (spec §3.1, §3.2, §3.8, §3.9). `docker compose up` gives a ready store; the same compose file is meant for dev and the server.

| Service | What it is |
|---|---|
| `garage` | `dxflrs/garage:v2.5.0`, `garage server --single-node`. Config `docker/garage.toml` (no secrets): `replication_factor = 1`, sqlite metadata, snapshots every 6 h, `s3_region = "garage"`, website root domain `.web.garage.localhost`. Named volumes `garage-meta` and `garage-data`. **No ports published**: RPC 3901 and admin 3903 never leave the container, S3 3900 and web 3902 are reached only through Caddy. Admin work: `docker compose exec garage /garage …`. |
| `garage-init` | One-shot `node:22.23.5-alpine` running `scripts/garage-init.mjs` against Garage's admin API v2 (no dependencies). Safe to run again (`docker compose run --rm garage-init`). Imports Payload's key from `.env` (fails if the key exists with another secret), denies it bucket creation, creates both buckets, gives the key read + write (never owner), and sets website access, CORS and lifecycle rules. |
| `caddy` | `caddy:2.10.2-alpine`, config `docker/Caddyfile`. The only way in. Its two sites are `S3_ENDPOINT` (proxied to Garage S3, `Host` untouched because SigV4 signs it) and `S3_PUBLIC_BASE_URL` (proxied to Garage's website endpoint with `Host` rewritten to `vimu-public.web.garage.localhost`). Dev: `http://<LAN IP>:3900` and `:3902`; server: `https://s3.<domain>` and `https://files.<domain>` with automatic TLS. Publishes 80, 443, 3900, 3902. Has `S3_HOST` as a network alias, so containers resolve the S3 hostname to Caddy. |

**Buckets and rules** (set by `garage-init`):
- `vimu-public`: website access on. CORS `GET`/`HEAD` from `*`, exposing `Content-Length`, `Content-Range`, `ETag`. Unfinished multipart uploads aborted after 1 day.
- `vimu-private`: no website. CORS `PUT` from `NEXT_PUBLIC_SERVER_URL` only, allowing `content-type` and `if-none-match`. `incoming/` expires after 2 days; unfinished multipart uploads aborted after 1 day.
- Garage compares CORS header names case-sensitively, so the allowed headers are written in lowercase, as browsers send them.

**Files address headers** (Caddy): `scans/*` `public, max-age=31536000, immutable`; `media/*` `public, max-age=3600`; no compression.

**Check:** `npx tsx scripts/check-object-store.ts [file.glb]` proves the paths later tickets rely on: presigned `PUT` with signed `content-length` and `requestChecksumCalculation: 'WHEN_REQUIRED'`, the private CORS preflight, a Range `GET` on a presigned link, private objects refused anonymously, the key unable to create buckets, a copy from `vimu-private/incoming/` to `vimu-public`, a public `GET` and Range `GET` on the files address with CORS `*` and cache headers, and a container on the compose network reaching both dev addresses. With a GLB path it leaves the file at `scans/phone-check/preview.glb` for a manual phone check.

**Media** (#29): `media` uploads go through Payload (sharp, no `clientUploads`, spec §3.3) into `vimu-public/media/<filename>`. `disablePayloadAccessControl: true`, so each doc's `url` is `S3_PUBLIC_BASE_URL/media/<encoded filename>` and Payload never serves the file. Deleting a media doc deletes its object.

**Scan uploads** (#31): the browser `PUT`s Game assets into `vimu-private/incoming/<uploadId>` with a link Payload signed (§3.5). They expire there after 2 days.

**Scan files** (#32, #34): the worker copies a valid Game asset to `vimu-private/scans/<scanId>/game-asset-<revId>.glb` and writes its Preview and Poster to `vimu-public/scans/<scanId>/preview-<revId>.glb` and `poster-<revId>.jpg` (one fresh `revId` per upload, never overwritten), then deletes the incoming file and the previous revision's three files (§3.6). Previews and Posters are public on the files address (`scans.preview.url`, `scans.poster.url`), with the `scans/*` cache headers above.

**Not yet:** no Sources, no backups.

---

## 5. Key runtime flows

The numbers match the `[n]` labels in the diagram.

1. **Register.** The app sends `POST /api/users {name, surname, nickname?, email, password}`. Payload creates the user with `role=client` and sends a verify email through Gmail. The user opens `/verify-email?token=…` in a browser, the account is verified, and the user can log in in the app.
2. **Login / session.** The app sends `POST /api/users/login`, gets `{token, exp, user}`, saves it in `TokenStorage` and updates `AuthController`. Every later request sends `Authorization: JWT …`. The client refreshes the token before it expires or once after a 401/403, and logs the user out if the refresh fails.
3. **Discover.** A hook or controller gets the GPS position and calls `GET /api/geo/...?latitude&longitude`. The handler runs `$geoNear` on MongoDB, hydrates the documents (depth 2), adds `distance`, and the app turns them into models and renders them.
4. **Media / 3D.** The app takes the absolute `url` of a media doc (`MediaModel.fullUrl`) and loads it from the files address (images, or `.glb` in `ObjectPreviewPage`). Caddy serves it from Garage's website endpoint; Payload isn't involved. No auth is needed.
5. **Collect.** `CollectController` sends `POST /api/user-valuables?depth=3 {valuable, price, paymentMethod}`. Field access drops client values for `origin`, `price` and `paymentStatus`. The `beforeValidate` hook sets `origin = acquired`, copies `price` from the Valuable and derives `paymentStatus` (`Completed` when free, else `Pending`). The `beforeChange` hook forces `user = req.user.id`. The app navigates to the Vault. **No payment provider is connected.**
6. **Password reset.** The app sends `POST /api/users/forgot-password`. Payload sends the email, the user opens `/reset-password?token=…`, and the form posts to `/api/users/reset-password`.
7. **Content management.** A provider or admin logs into `/admin` and manages providers, sites, valuables, categories and media. Data goes to MongoDB and files to `vimu-public/media/`.
8. **Upload a Game asset.** On a Valuable's page, the Provider (or an admin) picks a `.glb` in the Scan panel. The panel asks `POST /api/scans/upload-url` for a link (the first request creates the Scan), `PUT`s the file to the S3 address with a progress bar, then calls `POST /api/scans/commit`. The Scan's pending upload is now `queued` and the panel shows it (§3.5). Within about 10 s the `worker` picks up the job: the panel shows `processing` with the current step (downloading, checking, copying, generating the Preview, rendering the Poster, going live), then the live Game asset, Preview and Poster together, with links to the Preview and Poster on the files address. The first time, the Provider gets a Grant, and the Valuable's `scanReady` becomes true (§3.6).

---

## 6. Firebase: what is left

| Item | Where | Status |
|---|---|---|
| `Firebase.initializeApp()` | `lib/main.dart` | Still runs at every app start, with nothing that needs it |
| `google-services.json`, `GoogleService-Info.plist` | `android/app`, `ios/Runner` | Project `collectclient`. Package names include `com.example.app` and `de.bentor.collector_client_app`. |
| `getGlbDownloadUrl()` | `lib/services/glb_downloader.dart` | Defined but never called (hard-coded `models/your_model.glb`) |
| `firebase_storage`, `firebase_auth`, `firebase_app_check` | `pubspec.yaml` | Only `firebase_storage` is imported, and only in the unused helper |
| `dataconnect/` | app repo root | Firebase Data Connect template (movie-review sample, all commented out). Not deployed and not used. |
| `cors.json`, `storage.rules` | app repo root | Bucket CORS config. `storage.rules` contains CLI error output, not real rules. |

**Decided ([#10](https://github.com/Bene97Kiel/vimu_payload/issues/10)):** Firebase Storage is not part of the architecture. ViMu uses its own S3-compatible store (§9). Removing the leftovers from the app is a separate cleanup.

---

## 7. Known risks and technical debt

Ordered roughly by priority. Each item was found by reading the code and has not been exploited or tested at runtime unless stated otherwise.

### Security / correctness

> **Fixed after the snapshot:** registration could set `role: "admin"` (the `role` field had no `create` guard), and any logged-in user could upload, overwrite or delete media (no write rules on `Media`). Both are now closed and covered in `tests/int/access-control.int.spec.ts`.

1. **No ownership checks for providers.** Any provider can update or delete any other provider's sites, valuables, categories and provider record. `valuables.publisher` and `provider` are set by the client, not derived from `req.user`.
2. **`user-valuables` has no payment integration.** Clients cannot set `price` or `paymentStatus` (the server derives them), but a paid collect still completes as `Pending` with no payment provider. There is no duplicate-collect guard.
3. **Transport.** The app's base URL is a hard-coded LAN IP over cleartext HTTP. The JWT travels unencrypted on the local network. There is no build-flavor or environment config.
4. **`cors: '*'`.** Acceptable for now because the app authenticates with a header, not cookies. Revisit if cookie auth is ever used from a browser.

### Scalability / operations

5. **Uploads on local disk.** This blocks horizontal scaling and ephemeral or serverless hosting, and there is no backup or CDN.
6. **No deployment setup.** The `Dockerfile` expects `output: 'standalone'`, which `next.config.ts` does not set. `docker-compose.yml` is for development only.
7. **Unbounded geo queries.** `closest` and `by-*` have no `limit` or `maxDistance`, and every result is hydrated at depth 2. The cost grows linearly with the data.
8. **Heavy population.** `user-valuables` uses depth 3, so every collected item embeds the full valuable → site → provider tree.
9. **Placeholder migrations.** Both files in `src/migrations` are empty.

### Code hygiene

10. Unused app dependencies: `google_maps_flutter`, `flutter_cube`, `firebase_auth`, `firebase_app_check`, `phone_otp_verification`, `country_picker`, `device_preview`, and `get_storage` (only `init()` is called).
11. Unused backend surfaces: GraphQL, `/my-route`, and the template landing page at `/`.
12. `ProvidersRepository` is never called.
13. The `"More"` category is a magic name that both the backend (`/categories`, `/categories/top`) and the app depend on.
14. `subtype` and `type` enums exist only in `Valuables.ts`. The app treats them as plain strings.

---

## 8. Suggested next steps

These are starting points for planning, not decisions:

1. **Finish access control** (risk 1): ownership checks for providers, with a test. (Server-side price/status for `user-valuables` is done, #27.)
2. **Move uploads to object storage.** Decided and specified: see §9 and [`scan-storage-spec.md`](./scan-storage-spec.md).
3. **Remove the Firebase leftovers** from the app: the SDK, packages, `dataconnect/` and the config files. Firebase Storage isn't used (§6).
4. **Environment config in the app.** Use `--dart-define` or flavors for `appBaseUrl`, use HTTPS outside development, and limit cleartext traffic to debug builds.
5. **Payments.** Design the real collect/payment flow (Stripe or PayPal webhooks set `paymentStatus` on the server) before `user-valuables` holds anything of value.
6. **Deployment.** The hosting target is decided ([#10](https://github.com/Bene97Kiel/vimu_payload/issues/10)): one Linux server running docker compose with Payload, the worker, MongoDB, Garage and Caddy, with the same compose file for dev (§9). Garage and Caddy are in compose (§4.1). Still to do: set `output: 'standalone'`, put Payload behind Caddy, and set up secrets.
7. **Geo endpoints.** Add `limit` / `maxDistance` and pagination, and consider a lighter depth for list views.

---

## 9. Planned: Scan storage and delivery

> **Not implemented yet.** This section summarises the target design from the map [#9](https://github.com/Bene97Kiel/vimu_payload/issues/9). The full spec is [`scan-storage-spec.md`](./scan-storage-spec.md); the hard-to-reverse choices are in [`docs/adr/`](../docs/adr/). As each part lands, move its description from here into the as-is sections above and update the diagram.

**What changes compared with today:**

- **Storage:** the store itself is built (§4.1), and so is most of its use.
  - `vimu-public`: Previews, Posters and ordinary images.
  - `vimu-private`: Game assets, Sources and incoming uploads.
  
  Ordinary images (§4.1, #29), Game assets (#32), Previews and Posters (#34) are already there. Still planned: Sources. The fallback store is SeaweedFS.
- **New service:** `worker` (Payload Jobs on the `scans` queue): built, with the native gltfpack and Playwright's Chromium (§3.6, #32, #34).
- **Data model:** the `scans` collection and `valuables.scan` / `scanReady` are built (§3.4, #30), and the worker sets `scanReady` (#34). Still planned: the geo routes showing a Valuable only once its Scan is live (#35).
- **Uploads:**
  - Providers upload a Game asset on the Valuable's page into `incoming/`, as one presigned `PUT` straight to the store: built (§3.5, #31). Still planned: Source uploads and the admin Preview replacement.
  - A worker job validates it, generates the Preview and Poster, and switches it live in one update ([ADR 0002](../docs/adr/0002-scans-bypass-payload-upload-collections.md)). Built: the GLB check, SHA-256, copy, the Preview and Poster, the switch with the Grant and `scanReady`, and clean-up (§3.6, #32, #34). Still planned: the Game asset limits (#33), and retries with the 10-minute kill and an admin re-run (#36).
- **Downloads:**
  - The collector app loads Previews and Posters from public URLs (`scans.preview.url`, `scans.poster.url` exist; the app uses them with #35).
  - The Godot game lists its owned Game assets (`GET /api/game/assets`) and gets 15-minute presigned links (`GET /api/game/assets/:scanId/link`) after an ownership check ([ADR 0001](../docs/adr/0001-payload-is-the-only-api-for-scans.md)).
  - Providers own their Valuables through Grants ([ADR 0003](../docs/adr/0003-providers-own-their-valuables-through-grants.md)). The worker already creates them (§3.6).

---

## 10. File index

**Docs**
- `GLOSSARY.md`: domain vocabulary (Scan, Rendition, Game asset, Preview, Poster, UserValuable, Grant, Owner)
- `architecture/scan-storage-spec.md`: planned Scan storage and delivery (§9)
- `docs/adr/`: architecture decision records

**Backend (`vimu_payload`)**
- `docker-compose.yml`: Payload, MongoDB, `garage`, `garage-init`, `caddy`, `worker`
- `docker/worker.Dockerfile`: the worker image (gltfpack, Playwright's Chromium); `.dockerignore`: keeps host files and secrets out of image builds
- `docker/garage.toml`, `docker/Caddyfile`: store and proxy config (no secrets)
- `scripts/garage-init.mjs`: store setup; `scripts/check-object-store.ts`: end-to-end store check; `scripts/upload-local-media.ts`: one-off copy of old local media into the store
- `src/lib/storage.ts`: `media` storage in the object store, public file URLs, and Payload's S3 client (`storeClient()`)
- `src/lib/scanUploads.ts`: Scan upload endpoints (sign and commit) and their rules
- `src/components/ScanPanel.tsx`: the Scan panel on a Valuable's edit view
- `src/jobs/processGameAsset.ts`: the Game asset job (worker); `src/lib/glb.ts`: GLB check and triangle count; `src/lib/ulid.ts`: revision ids
- `src/lib/preview.ts`: Preview generation (gltfpack, glTF Transform); `src/lib/poster.ts`: Poster rendering (model-viewer in headless Chromium); `vendor/model-viewer-3.2.0/`: the vendored model-viewer bundle it serves
- `src/payload.config.ts`: collections, adapters, CORS, email, jobs
- `src/collections/*.ts`: data model and access rules; `src/collections/Users/emails.ts`: email templates
- `src/access/roles.ts`: role helpers; `src/access/scans.ts`: Scan field access, upload access (`mayUploadScan`) and server-only fields
- `src/lib/geo.ts`: `$geoNear` helpers
- `src/app/(payload)/api/geo/**/route.ts`: custom geo endpoints
- `src/app/(frontend)/{verify-email,reset-password}/page.tsx`: email link pages
- `src/payload-types.ts`: generated types (`pnpm generate:types`)
- `tests/int/*.int.spec.ts`: integration tests; `tests/helpers/meshGlb.ts`: small textured GLBs for the Scan job tests

**App (`collector_app`)**
- `lib/main.dart`: bootstrap (Firebase init, GetStorage, AuthController)
- `lib/constants/constants.dart`: `appBaseUrl`
- `lib/services/api_client.dart`, `lib/services/token_storage.dart`: networking and session
- `lib/repositories/*.dart`: endpoint mapping
- `lib/hooks/*.dart`, `lib/controllers/*.dart`: state and data loading
- `lib/models/media_model.dart`: media URLs (absolute files-address URLs kept, `/api/` URLs rebuilt on `appBaseUrl`)
- `lib/views/valuable/object_preview_page.dart`: 3D viewer
- `lib/services/glb_downloader.dart`, `dataconnect/`, `cors.json`, `storage.rules`: Firebase leftovers
