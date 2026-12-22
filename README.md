# htm-check

HTML structural linter and zero-build TypeScript type-checker for [`htm`](https://github.com/developit/htm) + [Preact](https://preactjs.com/).

Designed for **plain `.js` (with JSDoc) and `.ts` files** with **no build step**, **no generated files on disk**, and full support for **TypeScript 7.1+** (`typescript/sync` + `typescript/fs`) as well as **TypeScript 5/6**.

## Usage

Run both HTML/`htm` linting and TypeScript type-checking in one command:

```bash
npx htm-check
```

Or run either tool independently:

```bash
# HTML / htm structural linter only (instant, zero TypeScript dependency)
npx htm-check lint

# TypeScript type-checking only (replaces `tsc --noEmit`)
npx htm-check typecheck
```

When installed as a devDependency (`npm i -D htm-check`), convenience binaries are also available:

```json
{
  "scripts": {
    "check": "htm-check",
    "lint:html": "htm-lint",
    "typecheck": "htm-typecheck"
  }
}
```

### CLI Options

```text
htm-check [options] [files...]            Run both HTML/htm linting and TypeScript type-checking
htm-check lint [options] [files...]       Run HTML/htm structural linter only
htm-check typecheck [options] [files...]  Run TypeScript type-checking only

Options:
  -p, --project <path>        Path to tsconfig.json or jsconfig.json
  --lint-only                 Run HTML/htm linting only
  --typecheck-only            Run TypeScript type-checking only
  --tag <name>                Additional htm tag identifier (repeatable, default: html)
  --disable-rule <ruleId>     Disable a specific htm/* lint rule (repeatable)
  --format <text|json>        Output format (default: text; json is ideal for CI & AI agents)
  -h, --help                  Show help
```

## How It Works

1. **`packages/htm-parser`** *(pure JS, zero TS dependency)*: Lexes JS/TS files for `htm` tagged templates and parses them using `htm`'s real syntax semantics while recording exact source spans.
2. **`packages/htm-lint`** *(pure JS, zero TS dependency)*: Validates 24 `htm`, HTML5 structural/SSR-hydration, and Preact template rules—catching silent runtime bugs that neither JSX nor TypeScript catch.
3. **`packages/htm-typecheck`**: Lowers `html\`...\`` templates **in memory** to Virtual Typed-JS calls (`__htmEl` / `__htmComp`) while keeping `.js` file paths unchanged (so relative ESM imports like `import './Counter.js'` work untouched). Runs TypeScript's real type-checker over a layered virtual filesystem (TS 7.1 `typescript/sync` + `typescript/fs`, or TS 5/6 `CompilerHost`), giving you:
   - Full Preact `JSX.IntrinsicElements` checking (`class`, `className`, SVG, `data-*`, `aria-*`, custom elements)
   - Full `@preact/signals` (`Signalish<T>`) attribute and child checking out of the box
   - Component prop type-checking (wrong types, missing required props, excess props, `children`, class components, spreads)
   - Contextual event handler typing (`onClick=${e => e.currentTarget.disabled}`) without manual JSDoc `@param` annotations
   - Exact error positions mapped back to your original `.js` / `.ts` lines and columns

## Lint Rules (24 Rules)

### `htm`-Specific & JSX-Accident Rules
| Rule | Catches |
| :--- | :--- |
| `htm/void-element-not-self-closed` | `<input>`, `<br>`, `<img>`, `<hr>`, etc. missing `/>` (in `htm`, unclosed void elements nest all following tags inside them) |
| `htm/uninterpolated-component` | `<Counter />` instead of `<${Counter} />` (renders a literal `<counter>` DOM tag) |
| `htm/jsx-curly-syntax` | `onClick={fn}`, `{...props}`, `{/* comment */}` (missing `$` / JSX comments treated as literal strings in `htm`) |
| `htm/jsx-fragment-syntax` | `<>...</>` (calls `h("", null)` in `htm`; use multi-root templates or `<${Fragment}>`) |
| `htm/stray-attribute-interpolation` | `<div ${props}>` or `<div class=a ${b}>` (silently dropped by `htm`) |
| `htm/spread-whitespace` | `<div ... ${props}>` (space after `...` sets boolean prop `"..."` and drops `props`) |
| `htm/unquoted-attr-slash` | `<a href=https://example.com/>` (`/>` self-closes `<a>` and strips trailing `/`) |
| `htm/comment-interpolation` | `<!-- ${x} -->` (evaluated at runtime, discarded by `htm`) |

### Tag Balance & Syntax Integrity
| Rule | Catches |
| :--- | :--- |
| `htm/missing-closing-tag` | Unclosed element or component tag |
| `htm/mismatched-closing-tag` | `<div></span>` or `<${Alpha}>...</${Bravo}>` (`<//>` and matching `</${Alpha}>` are valid) |
| `htm/extra-closing-tag` | Closing tag with no matching open element (throws at runtime in `htm`) |
| `htm/void-content` | Explicit closing tag (`</input>`) on a void element |
| `htm/close-tag-attribute` | Attributes on a closing tag (`</div class="x">`) |
| `htm/duplicate-attribute` | Duplicate attributes on the same element |

### HTML5 Structural & SSR-Hydration Rules
| Rule | Catches |
| :--- | :--- |
| `htm/implicit-tbody` | `<tr>` directly inside `<table>` (browsers insert `<tbody>`, breaking SSR hydration) |
| `htm/invalid-table-structure` | `<td>`/`<th>` outside `<tr>`; `<tr>` outside `<thead>`/`<tbody>`/`<tfoot>`; invalid table section children |
| `htm/invalid-nesting` | Block elements inside `<p>` (including nested `<p>`), and invalid direct children of `<ul>`, `<ol>`, `<dl>`, `<select>`, `<optgroup>`, `<datalist>`, `<picture>`, `<html>`, `<head>` |
| `htm/invalid-interactive-nesting` | Nested `<a>`, nested `<button>`, interactive controls inside `<button>`/`<a>`, nested `<form>`, nested `<label>` |
| `htm/invalid-raw-or-option-children` | Nested elements inside `<option>` or `<textarea>` |
| `htm/invalid-element-name` | Unknown HTML, SVG, or MathML element names (custom elements with `-` are allowed) |
| `htm/invalid-element-parent` | HTML `<title>` outside `<head>` (`<svg><title>` is allowed) |

### Preact Template Pitfalls
| Rule | Catches |
| :--- | :--- |
| `htm/conflicting-class-attr` | Both `class` and `className` on the same element |
| `htm/string-event-handler` | String event handlers (`onClick="save()"`) instead of `onClick=${save}` |
| `htm/dangerously-set-inner-html-with-children` | Setting both `dangerouslySetInnerHTML` and child content |

## Known Upstream `htm` Typing Quirks

`htm-check` intentionally does not monkey-patch `node_modules/htm`:
- Import `render` from `'preact'` and hooks from `'preact/hooks'` (upstream `htm/preact/index.d.ts` narrows `render` to `VNode` + `HTMLElement` and falsely re-exports `preact/hooks`).
- If using `htm.bind(h)` directly, prefer `import { html } from 'htm/preact'` or `"moduleResolution": "Bundler"` (upstream `htm@3.1.1` has a CJS/ESM dual-package `.d.ts` mismatch under `NodeNext`).
