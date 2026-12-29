# Rich-Markdown provider

Wave 0b · issue [kbexplorer-cli#133](https://github.com/anokye-labs/kbexplorer-cli/issues/133)

A loadable [`defineProvider()`](https://github.com/anokye-labs/kbexplorer-core)
module that ingests **one Markdown document** into a pure `KBGraph` fragment —
one node plus its typed edges — on top of the released
**`@anokye-labs/kbexplorer-core@v0.1.0`** identity + provider seams.

- Pure ingestion library: [`src/lib/rich-markdown.js`](../src/lib/rich-markdown.js)
- Provider wrapper: [`src/providers/rich-markdown.js`](../src/providers/rich-markdown.js)
- Deterministic fixture: [`docs/samples/rich-markdown-sample.md`](samples/rich-markdown-sample.md)
- Tests: [`tests/lib/rich-markdown.test.js`](../tests/lib/rich-markdown.test.js),
  [`tests/providers/rich-markdown.test.js`](../tests/providers/rich-markdown.test.js)

## What it captures

| Affordance | Where it lands | Notes |
|---|---|---|
| **Full frontmatter** | `node.data` | ARBITRARY keys preserved, not a known subset. Typed scalars, inline `[..]`/`{..}` flow, block sequences (incl. sequences of maps), nested maps and block scalars. |
| **Embedded blocks** | `node.data.richMarkdown.blocks[]` | Fenced `dot` / `mermaid` / `ics` / `canvas` only. Each carries `kind`, `source`, `hash` (`sha256:hex:…`) and `range` (char offsets), the shape renderers read, plus this package's own `lang`, `content`, `contentHash`, `span`, `contentSpan` and `lines`. |
| **Access label** | `node.access` | From frontmatter `access`. A label that can't be read becomes `unknown`, which hosts withhold by default. |
| **Cluster** | `node.cluster` | The configured cluster, else frontmatter `cluster`, else `default`. |
| **Typed edges** | `ProviderResult.edges` | From Markdown links and the annotated `[..](urn){rel=..}` form. Relations are mapped onto the core six-relation taxonomy via `mapRelation`. |
| **Links (all)** | `node.data.richMarkdown.links[]` | Every link is recorded for provenance; `emitEdge` flags which become edges. |

### Identity

Every node carries **two distinct identifiers** (kbexplorer-template#445 /
provider #4 — earlier releases collapsed them to one value):

- **`node.id`** — the stable, provider-local slug: the identity-address *body*
  itself (the frontmatter `id` verbatim or, absent that, a slug of the whole
  source path, or of the title when there is no path). It never varies with addressing config, and edges reference the
  node by it.
- **`node.identity`** — the canonical cross-provider address, minted with
  **`buildAddress(body, { scheme, authority })`** from that same body. The body
  is **opaque** — it never encodes the entity's type — so a node can be
  re-typed without its identifier changing. A declared type (`entityType` /
  `@type` in frontmatter) is carried as an attribute (`node.entityType` +
  `node.jsonld['@type']`), never in the identity. The identity address is
  always reused as the JSON-LD `@id`.

```
rich-markdown-sample                  # node.id (local slug = the opaque body)
kg://docs/rich-markdown-sample        # node.identity: scheme=kg, authority=docs
```

**Set an `id` in the frontmatter.** It is the only id that survives moving or
renaming the file. Without one, the id follows the path:

| Path | Fallback id |
|---|---|
| `README.md` | `readme` |
| `packages/a/README.md` | `packages-a-readme` |
| `docs/日本.md` | `docs-` and a short hash of the path |

The hash is added when a slug alone would drop part of the name: letters outside
a-z, `..` segments, or more than 80 characters. Paths that differ only in
punctuation, such as `a/b.md` and `a-b.md`, still get the same id.

Scheme/authority resolve from the provider `options`, then the KB's
`config.identity` block (`scheme`, `authority`, `sourceAuthorities`), then the
core defaults (`kg://`, no authority).

### Edge emission rule

An edge is emitted for a link when it carries an explicit `{rel=..}` **or** its
target is a `<scheme>://` address. `http`, `https`, `ftp` and `file` URLs don't
count as addresses here, unless one of them is the configured identity scheme. Plain relative/non-address links (e.g.
`./other.md`) are recorded under `data.richMarkdown.links` for provenance but are
**not** emitted as edges (they would otherwise dangle). Frontmatter
`connections:` entries are also emitted as edges (`source: 'frontmatter'`).

An edge keeps its target exactly as written, for example `kg://target`. This
package sees one file, so it can't tell which node an address names. The **host**
resolves it against the whole graph.

### Supported Markdown

Links are found in inline (`[a](b)`) and reference (`[a][b]`, `[a][]`, `[a]`)
form, and may hold images or brackets in their text. Code, HTML comments and
images are skipped. Blocks are found at the top level and inside list items. `content` and
`contentHash` preserve the raw inner source slice; `source` and `hash` render
that content with the opening fence indentation removed.

These forms are **not** recognized:

- autolinks (`<kg://target>`) and links written as HTML
- fenced blocks inside block quotes, or indented with tabs
- code marked only by a four-space indent, so links in it are still recorded

## Provenance — interim seam (core#23)

The released core (v0.1.0) shipped only **E1.P1** (identity + the `markdown`
source format). The formal **`SourceRef`** provenance contract is
[core#23](https://github.com/anokye-labs/kbexplorer-core/issues/23) — a later E1
child that is **not yet released**. Until it ships, every fact (the node, each
block, each link) carries an **interim** provenance pointer built by
`makeSourceRef()` — the information we already have:

```jsonc
{ "kind": "interim-source-ref", "source": "docs/…/x.md",
  "span": { "start": 1078, "end": 1148 },
  "contentHash": "sha256:hex:5b63…" }
```

These live under `node.data` (the node under `data.richMarkdown.source`, blocks +
links each carry their own `sourceRef`), so `KBEdge` stays contract-pure (it has
no `data` field). When core#23 lands, swap the single `makeSourceRef` helper for
the formal `SourceRef` type — the call sites are centralized for exactly that.

## Usage

The provider is a standard loadable module: a host points an
`ExternalProviderConfig` at it via `module` and runs the default export.

```jsonc
// config.yaml (providers section) — illustrative
{
  "type": "custom",
  "name": "Docs",
  "cluster": "docs",
  "module": "./src/providers/rich-markdown.js",
  "options": {
    "path": "docs/samples/rich-markdown-sample.md",
    "scheme": "kg",
    "authority": "docs"
  }
}
```

Programmatically:

```js
import provider from './src/providers/rich-markdown.js';

const p = provider({ name: 'Docs', cluster: 'docs', options: { path: 'docs/x.md' } });
const { nodes, edges } = await p.resolve({ config: { identity: { scheme: 'kg' } } });
```

`options.content` (inline Markdown) may be supplied instead of `options.path`
for hermetic, filesystem-free use; pair it with `options.sourcePath` for a
provenance label.

## Determinism

Line endings are normalized to LF up front, so every content hash and source
offset is reported against the LF-normalized document and is **byte-identical on
LF and CRLF checkouts**. Re-running the provider on an unchanged source yields
byte-identical output — the property the committed fixture and its tests pin.
