# CogCore Minimal Demo

This demo verifies CogCore as a public npm dependency instead of a local workspace reference.

It intentionally follows the package usage shown in CogCore's README and developer tutorial:

```bash
npm install
npm run build
npm run smoke
npm run build:api-specs
```

`package.json` pins `cog-core` to a concrete version. To refresh it to the newest published package, run:

```bash
npm install cog-core
```
