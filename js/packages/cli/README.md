# @iforevents/cli

Uploads what makes error stack traces readable in IForevents: the source
maps of a web or Node build, and the debug symbols of Flutter, iOS and
Android builds. Run it in CI after each build.

```bash
export IFOREVENTS_PROJECT_KEY=pk_...
export IFOREVENTS_PROJECT_SECRET=...      # a CI secret; never ship it in an app
# export IFOREVENTS_URL=https://your-self-hosted-api

# Web: every .map under dist, named after the file it maps (~/assets/app.js).
npx @iforevents/cli sourcemaps upload dist --release shop@2.1.0

# Flutter: flutter build apk --obfuscate --split-debug-info=build/symbols \
#                --extra-gen-snapshot-options=--save-obfuscation-map=build/obfuscation.json
npx @iforevents/cli debug-files upload build/symbols build/obfuscation.json --release 2.1.0+45

# iOS dSYMs and Android R8 mapping.
npx @iforevents/cli debug-files upload build/ios/archive/Runner.xcarchive/dSYMs
npx @iforevents/cli debug-files upload build/app/outputs/mapping/release/mapping.txt --release 2.1.0+45
```

`--release` must be the release your app reports (the `release` option of
the SDK). Source maps are matched by release and URL path, so pass
`--url-prefix` when the files are served under a path or another origin
(`--url-prefix ~/static/` or `--url-prefix https://cdn.example.com/`).
Native symbols are matched by their build id and need no release.

Folders are searched for ELF and Mach-O files with debug information; a
file named on the command line is uploaded with the kind its name or first
bytes say (`--kind` overrides). Uploads are streamed, up to 512 MB each,
four at a time, and the command exits with 1 when any of them failed.

MIT
