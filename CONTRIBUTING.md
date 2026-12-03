# Contributing to Hydrogène

Use Node.js 24 or later. Clone the repository and run the test suite from the root.

```powershell
node --test outils/*.test.mjs
```

The tests use synthetic sessions and do not require API credentials or model calls. For panel changes, follow the [synthetic demo instructions](README.md#try-the-synthetic-demo). Add a synthetic reproduction when changing event parsing, quota handling, or data redaction.

Use [GitHub Issues](https://github.com/iugmojk/Hydrogene/issues) for reproducible bugs and feature requests. Include the release or commit, operating system, runtime, CLI versions, and expected and actual behavior. Do not attach real transcripts, session identifiers, quota snapshots, or workspace paths.

Open a pull request against `main` with a focused change and the checks you ran. See [SECURITY.md](SECURITY.md) for private vulnerability reporting.
