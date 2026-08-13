# VS Code Workspace Settings Design

## Goal

Improve the repository's VS Code workspace settings from the referenced project
while keeping the configuration aligned with this project's Biome and TypeScript
toolchain.

## Decisions

- Use Biome as the default formatter for CSS, JavaScript, JSON, JSONC,
  TypeScript, and TypeScript React files.
- Keep format-on-save and explicitly run Biome fixes and import organization on
  save.
- Disable the Prettier extension for this workspace. No Prettier formatter is
  configured.
- Standardize editor indentation at two spaces and trim trailing whitespace and
  excess final newlines on save.
- Exclude `dist` and `node_modules` from file watching and search.
- Keep the existing workspace TypeScript SDK and add TypeScript import and quote
  preferences compatible with the project's subpath-import convention.

## Scope

Only `.vscode/settings.json` changes. This design deliberately excludes
extension-specific preferences such as GitLens and debugger display settings.
