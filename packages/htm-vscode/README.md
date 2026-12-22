# htm-vscode

VS Code extension for **`htm-check`** (Preact + `htm` tagged templates), compatible with **TypeScript 7+** (and TS 5/6) via a standalone LSP server (`htm-lsp`) rather than legacy `tsserver` plugins.

## Features

- Syntax highlighting inside `html\`...\`` templates (including `<${Component}>`, `<//>`, `...${spread}`, and embedded `${...}` expressions).
- Live HTML5 / `htm` / Preact structural validation squiggles (24 rules).
- Live Preact component prop & intrinsic attribute type-checking and autocompletion via `htm-lsp`.
- Hover tooltips on HTML tags and component props.

## Packaging Locally

```bash
# Bundle htm-lsp into packages/htm-vscode/server
npm run vscode:prepare

# Build .vsix using vsce
cd packages/htm-vscode && npx @vscode/vsce package
```
