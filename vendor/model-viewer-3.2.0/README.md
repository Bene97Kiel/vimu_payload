# model-viewer 3.2.0 (vendored)

`model-viewer.min.js` and `LICENSE` from the npm package `@google/model-viewer@3.2.0`
(`https://registry.npmjs.org/@google/model-viewer/-/model-viewer-3.2.0.tgz`,
integrity `sha512-MUWIAGjA5OEf1iVkNWs7istq6I3S0hftz3s1V5kPVma2jfK7wvNIHWHbBizWX8+OI8yD3VFjNhj8POlMmfb/SA==`),
unchanged. SHA-256 of `model-viewer.min.js`: `04135f18ff8d10dbdd295d6c8377c3075f8bf01f6029dca0d0d1de420d64de17`.

The worker renders Posters with it in headless Chromium (`src/lib/poster.ts`). 3.2.0 is the version the
collector app ships (`model_viewer_plus` 1.7.2), so a Poster looks like the Preview does in the app.

Why vendored and not an npm dependency: the package's `postinstall` runs `node ../../scripts/postinstall.js`,
a file that only exists in model-viewer's own repository, so `npm ci` fails with it in `package.json`.
It also wants `three` as a peer dependency; this bundle already contains three.js.

The Draco decoder it needs comes from the `draco3dgltf` npm package (see `src/lib/poster.ts`), not from
Google's CDN.
