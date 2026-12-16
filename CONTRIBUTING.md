# Contributing

Issues and pull requests are welcome, in English or Japanese.

## Development

```bash
npm ci
npx playwright install chromium chrome
npm test
```

Node.js 20 or later (CI runs on Node.js 24 on Linux). The full test run takes several minutes because it drives a real browser.

The runtime dependencies are `@playwright/mcp`, the MCP SDK and `dotenv`. Please discuss before adding another.

## Guidelines

- Keep changes small, and add a test for behavior you change.
- A feature that lowers safety must be a start-up option that is off by default.
- Passwords and one-time codes must never appear in tool results, logs or files.
- Do not include personal data, real accounts, real host names, notification topics or keys in code, tests, screenshots or issues.
- Text shown to users lives in `src/i18n.mjs`. All four languages must have the same keys (the tests check this). Corrections to the Chinese and Korean translations are especially welcome.
- Add notable changes to `CHANGELOG.md`, in Japanese or English.

## Releasing

For maintainers. Publishing a GitHub release also publishes the package to npm (`.github/workflows/publish.yml`, using [Trusted Publishing](https://docs.npmjs.com/trusted-publishers), so there is no npm token).

1. Update the docs the changes affect, in all four README languages.
2. Set the new version with `npm version <x.y.z> --no-git-tag-version` and add it to `CHANGELOG.md`.
3. Commit and push to `main`.
4. Publish a GitHub release with the tag `v<x.y.z>`. The tag must match `package.json`, and pre-releases are not published.
5. Check that the `publish` workflow passed and that `npm view playwright-mcp-dualhead version` shows the new version.

A published version number cannot be reused. If the workflow fails before publishing, fix the cause and release again, or re-run the job if the cause was outside the repository.

For security problems, do not open an issue: see [SECURITY.md](SECURITY.md).
