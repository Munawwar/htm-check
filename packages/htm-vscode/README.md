# htm-vscode

VS Code extension for **`htm-tools`** (Preact + `htm` tagged templates), compatible with **TypeScript 7+** (and TS 5/6) via a standalone LSP server (`htm-tools lsp --stdio`) rather than legacy `tsserver` plugins.

## Features

- Syntax highlighting inside `html\`...\`` templates (including `<${Component}>`, `<//>`, `...${spread}`, and embedded `${...}` expressions) as well as `/* html */ \`...\`` comment-hinted HTML template strings.
- Live HTML5 / `htm` / Preact structural validation squiggles (24 rules).
- Live Preact component prop & intrinsic attribute type-checking and autocompletion.
- Hover tooltips on HTML tags and component props.

## Install

Install the prebuilt `.vsix` directly:

```bash
code --install-extension packages/htm-vscode/htm-vscode.vsix
```

Or rebuild & install locally from the repo root:

```bash
npm run vscode:package
npm run vscode:install
```
