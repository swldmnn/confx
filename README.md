# <img src="assets/confx_logo.svg" alt="confX" width="160">

confX is a generic, embeddable evaluation engine for **configurable products** (CPQ: configure, price, quote).

All product logic lives in a declarative YAML **model**: parameters the user chooses, rules that compute values and constraints, and items that become order lines. The engine has no domain knowledge. Whenever a parameter changes, it re-evaluates the whole model and returns a consistent state: values, constraints, conflicts, errors, the next open question, and a priced list of order lines.

## Contents

- [Why confX](#why-confx)
- [Core concepts](#core-concepts)
- [A model at a glance](#a-model-at-a-glance)
- [Evaluation in brief](#evaluation-in-brief)
- [Architecture](#architecture)
- [Core API](#core-api)
- [CLI](#cli)
- [Development](#development)
- [Project layout](#project-layout)
- [Testing](#testing)
- [Documentation](#documentation)

## Why confX

- **Declarative models.** Product experts write YAML and [CEL](https://cel.dev) expressions. They don't write code.
- **Deterministic.** Evaluation is a pure function of model and inputs. Unfinished session state is recomputed on every call.
- **Never silently wrong.** A value that violates a constraint is kept and reported as a conflict, not dropped. Undecidable values are `unknown`, errors are reported per target, and nothing can be finished while conflicts or relevant errors remain.
- **Exact prices.** Unit prices are rounded first, then multiplied and summed in integer minor units. The result total is the single source of truth for the price.
- **Auditable.** Finishing a session stores a self-contained snapshot: the final state, the order lines, the inputs, and the full model and translations.
- **Embeddable.** The core has no I/O, so it can run in the browser. A session layer and a JSON CLI sit on top.

**Not in v1:** production UI, quote documents, tax, multiple currencies, user management, a database, an HTTP server, and session locking.

## Core concepts

| Concept | Meaning |
|---|---|
| **Model** | YAML file with variables, rules and items. Immutable at runtime. |
| **Parameter** | A value the user provides (e.g. width, material). Can be mandatory, have a default, and carry constraints (`min`, `max`, `format`, choices, availability). |
| **Internal** | A helper value: either a **constant** (its default, which can be overridden once when a session starts) or **calculated** by rules. |
| **Output** | A calculated value (e.g. area). Never set directly. |
| **Rule** | A CEL expression that assigns a value or changes an attribute (`min`, `max`, `available`, per-choice availability). Optional `when:` guards, first match wins. |
| **Item** | A template for one order line: article, quantity, unit price and extra data, optionally conditional. |
| **Session** | One configuration run. Stores inputs and, on finish, a snapshot of the result. |
| **Result** | The export for external systems such as an e-shop: order lines plus the total. |

Text files are validated separately from model logic. State and results contain translation ids rather than localized text.

## A model at a glance

A minimal desk (the full example is in [`specs/CORE_SPEC.md` §10.1](specs/CORE_SPEC.md) and in `tests/golden/core/desk/`):

```yaml
schemaVersion: 1
model: desk
modelVersion: "1.0"
defaultLocale: en
translations: {en: i18n/en.yaml, de: i18n/de.yaml}
variables:
  - {id: material, kind: parameter, type: choice, mandatory: true, choices: [{id: oak}, {id: steel}]}
  - {id: width, kind: parameter, type: int, min: 60, max: 200, mandatory: true}
  - {id: pricePerCm, kind: internal, type: float, default: 1.5}
  - {id: deskArticle, kind: internal, type: string, default: "DSK-100"}
rules:
  - {id: max_steel, target: width.max, when: 'material == "steel"', expr: '160'}
pricing: {currency: EUR, pricePrecision: 2}
items:
  - {id: desk, article: deskArticle, price: 'double(width) * pricePerCm'}
```

```yaml
# i18n/en.yaml
material.name: Material
material.choices.oak: Oak
material.choices.steel: Steel
width.name: Width
desk.name: Desk
```

What happens:
- With nothing set, the price is `unknown`, the `desk` line is `incomplete`, and the total is `null`.
- With `material: steel`, the maximum width becomes 160. A width of 180 is then an `out_of_range` conflict caused by rule `max_steel`, and the session can't be finished.
- With `material: oak` and `width: 120`, the desk line costs 180.00 EUR.

Expressions use strict CEL typing: `int` and `float` don't mix without explicit conversion (`double(width)`).

The [cut-to-size panels example](models/cutToSizePanels/cutToSizePanels.yaml) loads products and edge-band prices from tables. For applicable panels, edge banding can be selected per side: front and back follow the panel length; left and right follow its width. The matching edge-band article and availability come from the table data.

## Model reference

### Top-level structure

A model is one YAML file. Required and optional top-level keys:

| Key | Required | Type | Meaning |
|---|---|---|---|
| `schemaVersion` | yes | int | Version of the model format (currently `1`). Read first, selects the schema. |
| `model` | no | string | Short model id, pattern `[A-Za-z][A-Za-z0-9_]*`. Informational only; shown in session states and snapshots, never interpreted. |
| `modelVersion` | yes | string | Free-form version label set by the author (e.g. `"1.0"`, `"2024-12-20"`). Informational only. |
| `nameKey` / `descriptionKey` | no | string | Translation keys for the model name and optional description; default to `model.name` and `model.description`. |
| `defaultLocale` | if `translations` present | string | Fallback locale (e.g. `"en"`). Must match a key in `translations`. |
| `translations` | no | map | Locale to translation file mapping, relative to the model file. Without it, the model has no localized text and all ids fall back to themselves. |
| `sections` | no | list | List of section objects for grouping variables in the UI. |
| `variables` | yes | list | List of variable objects. At least one required. |
| `rules` | no | list | List of rule objects to compute values and enforce constraints. |
| `pricing` | if `items` present | object | Price settings: `{currency: string, pricePrecision?: int}`. Required only if `items` is declared. |
| `items` | no | list | List of item/position templates to generate order lines. |
| `tables` | no | list | List of table declarations for reference data. Table row data is supplied at session time. |

Ids are unique within their namespace: variables, sections, items, and tables share one namespace and cannot have duplicate ids. Reserved identifier `set` cannot be used as a variable, section, item or table id.

### Variables

Each variable represents a parameter, internal value, or output. Minimal example:

```yaml
variables:
  - id: width
    kind: parameter
    type: int
    min: 60
    max: 200
    mandatory: true
```

**Variable fields:**

| Field | Allowed kinds | Type | Meaning |
|---|---|---|---|
| `id` | all | string | Unique id: `[A-Za-z][A-Za-z0-9_]*`. Cannot be a reserved identifier. |
| `kind` | all | enum | `parameter` (user input), `internal` (helper value), or `output` (computed result). |
| `type` | all | enum | `int` (64-bit signed), `float` (IEEE double), `string`, `bool`, or `choice`. |
| `section` | all | string | Optional id of a section this variable belongs to. |
| `nameKey` | all | string | Optional translation id for the display name (defaults to `{id}.name`). |
| `descriptionKey` | all | string | Optional translation id for the description (defaults to `{id}.description`). |
| `default` | all | varies | Constant value for parameters and constant internals; selection fallback for calculated internals. |
| `order` | parameter | int | Optional sort order among siblings in the same section or top level. Without `order`, declaration order applies. |
| `mandatory` | parameter | bool | Default `false`. If `true`, the user must set a value before finishing. |
| `min`, `max` | int/float parameter | int/float | Optional bounds. Applied to user input; can be changed by rules. |
| `format` | string parameter | string | Optional regex pattern. String must match exactly (anchors added automatically). E.g. `^[A-Z]{3}$` becomes `^(?:^[A-Z]{3}$)(?![\s\S])`. Violations reported as `pattern_mismatch` conflicts. |
| `precision` | float | int (0–12) | Optional. Rounds calculated values to N decimals (half away from zero). Does not round user inputs or constant defaults. |
| `choices` | choice | list | List of `{id, nameKey?}` choice objects. Mutually exclusive with `choicesFrom`. |
| `choicesFrom` | choice parameter | object | `{table, when?, textColumn?}`. Derives choices from a table. Mutually exclusive with `choices`. |
| `multiple` | choice | bool | Default `false`. If `true`, the value is a list of choice ids. Empty list means unset. |

**Kind and type matrix—allowed fields:**

|  | parameter | internal | output |
|---|---|---|---|
| `id`, `kind`, `type`, `section` | ✓ | ✓ | ✓ |
| `nameKey`, `descriptionKey` | ✓ | ✓ | ✓ |
| `default` | optional | required if no rules | ✗ |
| `order` | ✓ | ✗ | ✗ |
| `mandatory` | ✓ | ✗ | ✗ |
| `min`, `max` | int/float only | ✗ | ✗ |
| `format` | string only | ✗ | ✗ |
| `precision` | float only | float only | float only |
| `choices`, `choicesFrom`, `multiple` | choice only | choice only | choice only |

**Key constraints:**

- **Parameters** are user inputs. Only parameters can have constraints (`min`, `max`, `format`) and availability rules.
- **Internals** are helper values. A constant internal has a fixed `default`. A calculated internal is assigned by rules and uses `default` as the fallback when no rule matches.
- **Outputs** are computed results, always assigned by rules. At least one rule must target each output id.
- **Choice variables** declare one of `choices` (static list) or `choicesFrom` (table-driven). Cannot declare both.
- **String parameters** accept empty strings as valid input. Use `format: ".+"` to require non-empty.
- **Multiple choice** values are lists. Empty `[]` counts as unset. Setting `multiple: true` defaults to `multiple: false` in parsing (not coerced); declare it explicitly.

### Rules

Rules compute values and enforce constraints. Each rule targets one aspect of one variable.

```yaml
rules:
  - id: price_rule
    target: price
    expr: width * pricePerUnit
  - target: width.max
    when: material == "steel"
    expr: '160'
  - target: color.available
    expr: material != "wood"
  - target: finish.choices.glossy.available
    when: material == "steel"
    expr: 'true'
```

**Rule fields:**

| Field | Required | Type | Meaning |
|---|---|---|---|
| `id` | no | string | Optional explicit rule id: `[A-Za-z][A-Za-z0-9_]*`, globally unique. If omitted, generated as `<target>#<n>` (position among rules of that target). Cannot contain `#` to avoid collision with generated ids. |
| `target` | yes | string | Variable or attribute to assign: `{id}`, `{id}.min`, `{id}.max`, `{id}.available`, or `{id}.choices.{choiceId}.available`. |
| `expr` | yes | string | CEL expression (strict CEL syntax). Result type must match the target. For `min`/`max`, must be int/float. For others, must be bool (availability) or the variable's type (value). |
| `when` | no | string | Optional guard: a CEL bool expression. If false, this rule is skipped; the next matching rule is tried. If `unknown` (depends on unset input), fallback is used (default value for internals, static value for attributes, `unknown` for outputs). |

**Evaluation semantics:**

1. Rules for one target are tried in declaration order.
2. The first rule whose `when` guard is true (or absent) is active; only its `expr` is evaluated.
3. No guard ever evaluates to `unknown`: if a guard needs an unset variable, that variable is absent from the CEL context and the guard throws, triggering fallback.
4. A rule without `when` is the default fallback and must come last for its target. A rule after an unguarded rule is unreachable (validator error).
5. If no rule matches, the target falls back to the static declaration: a parameter's constraint/availability, an internal's default, or `unknown` for an output without a default fallback.
6. Rule expression errors and type mismatches are reported but do not crash; the target becomes `error`.

**Allowed targets:**

| Target form | Variable kinds | Meaning |
|---|---|---|
| `{id}` | internal, output | Assign the variable a calculated value. |
| `{id}.min`, `{id}.max` | parameter (int/float) | Constrain numeric bounds. Result must be int (for int) or float (for float). |
| `{id}.available` | parameter | Control availability: bool expression. `true` = available, `false` = unavailable. Unknown guard makes the parameter status `undecided`. |
| `{id}.choices.{choiceId}.available` | parameter (choice with static `choices` only) | Control per-choice availability for static choice lists. Not supported with `choicesFrom`. |
| `{id}.choices` (row filter) | parameter (choicesFrom only) | Advanced: filters table rows via a `when:` condition (3.12 in CORE_SPEC). |

### Items (order lines)

Items define the order lines returned in the result. Each item is a template for one line and can be conditional.

```yaml
items:
  - id: desk_item
    article: deskArticle
    nameKey: desk_item.name
    descriptionKey: desk_item.description
    when: has(set.material)
    quantity: 1
    price: 'width * pricePerCm'
    data:
      taxClass: standard
```

**Item fields:**

| Field | Required | Type | Meaning |
|---|---|---|---|
| `id` | yes | string | Unique item id: `[A-Za-z][A-Za-z0-9_]*`. |
| `nameKey` | yes | string | Translation id for the item name. |
| `descriptionKey` | yes | string | Translation id for the item description. |
| `when` | no | string | Optional guard (CEL bool). If `false`, the item is omitted. If `unknown` or `error`, the item is listed but marked incomplete/error and blocks finishing. |
| `article` | yes | string or expr | Item article code. Can be a string literal or a CEL expression resolving to a string (e.g. `deskArticle` variable). |
| `quantity` | yes | int or expr | Quantity to order. Must resolve to a positive integer. Can be a literal or expression. |
| `price` | yes | float or expr | Unit price (not total). Result is rounded to `pricePrecision` decimals before line-total calculation. Expression, e.g. `width * 1.5`. |
| `data` | no | map | Additional data fields (string/number/bool or textKey references). Used for attributes like tax class, custom fields, etc. Unknown data alone does not block finishing. |

**Item semantics:**

- **Order:** items appear in the result in declaration order.
- **Conditional inclusion:** a `false` guard omits the item entirely (no line in result). `Unknown` or `error` guards make the item incomplete/error and block finishing. Unknown optional data alone does not block.
- **Pricing:** line total = quantity × unit price (after rounding unit price to `pricePrecision`). All arithmetic is in integer minor units for exact results. Result total is the sum of all line totals.
- **Origin:** automatically derived from dependencies. It lists all parameters the item (guard, article, quantity, price, data) transitively depends on.
- **Taint:** an item is marked `tainted` if its guard or any field statically depends on a conflicting parameter value.

### Sections

Sections group related variables for UI organization.

```yaml
sections:
  - id: dimensions
    nameKey: dimensions.name
    descriptionKey: dimensions.description
  - id: options
    parent: dimensions
    nameKey: options.name
```

**Section fields:**

| Field | Required | Type | Meaning |
|---|---|---|---|
| `id` | yes | string | Unique section id: `[A-Za-z][A-Za-z0-9_]*`. |
| `nameKey` | yes | string | Translation id for the section name. |
| `descriptionKey` | yes | string | Translation id for the section description. |
| `parent` | no | string | Optional parent section id for nesting. Creates a tree structure. |

Sections are purely organizational and do not affect evaluation logic.

### Tables

Tables declare reference data (e.g. product catalog, pricing tables) whose rows are supplied externally at session time, not in the model.

```yaml
tables:
  - id: products
    source: data/products.json
    columns:
      - {id: productId, type: string}
      - {id: name, type: string}
      - {id: price, type: float}
```

**Table fields:**

| Field | Required | Type | Meaning |
|---|---|---|---|
| `id` | yes | string | Unique table id: `[A-Za-z][A-Za-z0-9_]*`. Can be referenced in `choicesFrom` or as CEL `tables.{id}`. |
| `source` | no | string | Relative path to a JSON file for local testing (session loads from external data, not this file). |
| `version` | no | string | Informational version label (e.g. `"2024-12-20"`) for auditing table changes. |
| `columns` | yes | list | List of column definitions: `{id: string, type: string, nameKey?: string}`. Type is `string`, `int`, `float`, or `bool`. |
| `keyColumn` | no | string | Column id used as the row key (defaults to first column). Row keys must be unique. |
| `textColumn` | no | string | Column id for choice labels when used in `choicesFrom`. |

**Using tables in rules:**

Tables can be referenced directly in expressions as `tables.{tableId}` (a list of row objects with typed columns) or indirectly via `choicesFrom`:

```yaml
# Direct reference
- target: totalPrice
  expr: 'sum(tables.products.map(r, r.price))'

# Choice parameter
- id: productParam
  kind: parameter
  type: choice
  choicesFrom:
    table: products
    textColumn: name       # row[name] becomes the choice label in localized output
```

### Pricing

The `pricing` object configures result formatting and rounding.

```yaml
pricing:
  currency: EUR
  pricePrecision: 2
```

**Pricing fields:**

| Field | Required | Type | Meaning |
|---|---|---|---|
| `currency` | yes | string | Currency code (e.g. `"EUR"`, `"USD"`). Included in results but not interpreted by the engine. |
| `pricePrecision` | no | int (0–12) | Decimal places for rounding unit prices (default `2`). Applied to all price expressions before line-total calculation. |

## Evaluation in brief

The normative rules are in [`specs/CORE_SPEC.md` §3–4](specs/CORE_SPEC.md). The essentials:

1. **Dependency graph.** Rules form a graph of targets (values and attributes). It is evaluated in topological order, and cycles are model errors.
2. **First match.** Rules for one target are tried in order, and the first rule whose `when` is true is used. A rule without `when` is the fallback and must come last.
3. **Unknown.** A rule that needs an unset value gives `unknown`. That is not an error, and CEL short-circuiting still applies (`false && x` is `false`). `has(set.x)` tests whether `x` has a value.
4. **Conflicts.** User inputs that violate constraints are kept and reported with their cause. Values that depend on a conflict are marked `tainted`.
5. **Errors.** Division by zero, integer overflow and similar failures are reported per target and never crash a session.
6. **Completion.** A session can be finished only when all available mandatory parameters have values, there are no conflicts or relevant errors, and every listed order line is complete.

Numbers: `int` is exact signed 64-bit (`bigint`), with overflow as an error. `float` is an IEEE double with optional `precision` rounding (half away from zero). There is no decimal type in v1.

## Architecture

Three layers, with the boundary enforced by lint:

| Layer | Entry point | Responsibility |
|---|---|---|
| **Core** | `confx/core` | Pure functions: load, validate, evaluate, build the result and hash. No files, clock or random ids. Works in the browser. |
| **Session** | `confx` | Sessions as atomic JSON files, model sources, version and change checks, snapshots. |
| **CLI** | `confx` bin | Argument parsing, JSON on stdout, exit codes. No logic of its own. |

Tech stack: TypeScript, Node.js ≥ 24, ESM only. Libraries: [`@marcbachmann/cel-js`](https://github.com/marcbachmann/cel-js) for expressions, [`yaml`](https://eemeli.org/yaml/) for parsing, [`zod`](https://zod.dev) for schemas (the source of truth for all public contracts), and [`@noble/hashes`](https://github.com/paulmillr/noble-hashes) for SHA-256.

## Core API

Signatures follow [`specs/CORE_SPEC.md` §6](specs/CORE_SPEC.md).

**Core (pure):**

```ts
import { loadModel, validateModel, evaluate, buildResult, localize } from "confx/core";

const model = loadModel(yamlText, { en: enYaml, de: deYaml });
const diagnostics = validateModel(model);
const evaluation = evaluate(model, { material: "oak", width: 120 });
const result = buildResult(model, evaluation, "provisional");
const localized = localize(model, result, "de");
```

**Sessions:** every command returns `{ data, notices }`.

```ts
import { startSession, setParameter, getNextOpenParameter, getOrderLines, finishSession, deriveSession } from "confx";

const { data: { sessionId } } = await startSession("desk/model.yaml");
await setParameter(sessionId, "material", "oak");
const next = await getNextOpenParameter(sessionId);       // e.g. the "width" parameter
await setParameter(sessionId, "width", 120);
const lines = await getOrderLines(sessionId);
const finished = await finishSession(sessionId);          // { finished: true, state, result } or blockers
const derived = await deriveSession(sessionId, { initialValues: { width: 140 } });
```

Other commands: `resetParameter`, `getState`, and `validateModelFile`. Derivation creates a new unfinished session and returns dropped inputs plus state/result diffs. Failures throw `ConfxError` with a stable `code`.

## CLI

From the repository, build once and use the development shortcut:

```sh
pnpm build
pnpm run conf --help
pnpm run conf set --help
pnpm run conf start tests/golden/core/desk/model.yaml
```

Rebuild after changing source files. Use `pnpm --silent run conf ...` to suppress pnpm's script banner when piping JSON. The `confx` executable is also available when the package is installed or linked.

```sh
confx validate desk/model.yaml
confx start desk/model.yaml --initial-values '{"width":120}'
confx set   --session <id> material oak
confx next  --session <id>
confx lines --session <id>
confx finish --session <id>
confx derive --session <id> --initial-values '{"width":140}'
```

Command output is JSON on stdout (`{data, notices}` or `{error}`); `--help` prints human-readable text instead. Exit codes: `0` success, `1` usage or value error, `2` invalid model or data, `3` not found or a version mismatch that needs `--force`, `4` finish refused, `5` session already finished. Sessions are stored in `--store`, `$CONFX_STORE`, or `./.confx/`.

`set` parses values according to the parameter type. Pass multiple choices as a comma-separated list (for example `red,blue`); an empty value resets the selection.
For string values that look like options, use `--` before the positional arguments, for example `confx set --session <id> -- label --force`.
Use `next --include-optional` to include unset optional parameters.

Core state and results are locale-free. Use `--locale <locale>` to add localized names and
descriptions to session state and order lines, for example:
`confx state --session <id> --locale de` or `confx lines --session <id> --locale de`.

## Development

Requirements: **Node.js ≥ 24** and **pnpm** (the version is pinned in `package.json` and selected via Corepack).

```sh
corepack enable
pnpm install
pnpm check        # typecheck, lint, test and build
```

| Script | Purpose |
|---|---|
| `pnpm typecheck` | TypeScript, no output |
| `pnpm lint` | ESLint, including the core boundary rule |
| `pnpm test` | All tests (Vitest) |
| `pnpm test:update` | Regenerate `<filename>.golden.json` files (`UPDATE_GOLDEN=1`) |
| `pnpm test:model [path]` | Run model suites from a model directory or suite file |
| `pnpm build` | Compile `src/` to `dist/` with type declarations |
| `pnpm check` | All of the above |
| `pnpm dev:ui` | Build and start the local development UI |

### Development UI

Run `pnpm dev:ui` and open `http://127.0.0.1:3000/`. Enter a model file path or use **Choose
file**, then click **New session**. Alternatively, choose a stored session JSON file and click
**Load session**. The clone icon beside **Refresh state** derives a new editable session from
the active session; it loads fresh table data and leaves the original unchanged. A loaded or
cloned session remains in its selected store directory. The choosers browse the server's
filesystem; relative paths are resolved from the server's working directory. Expand **Model YAML
at session start** to inspect the loaded source.
Set `CONFX_DEV_PORT` to change the port and `CONFX_STORE` to change the session store
(default: `.confx/`).

The standalone [`dev-ui/`](dev-ui/) is a localhost-only testing tool, not a production HTTP
API. It uses model IDs instead of localized labels.
Parameters are grouped by model section; unavailable parameters are muted but can still be reset.
Finish is enabled only when the session can be finished. The light/dark switch persists per browser.
Its server serializes its own requests; other processes accessing the same store do not share
that protection. Rebuild and restart it after engine changes.

Conventions:
- **Exact versions.** `.npmrc` sets `save-exact=true`. Add dependencies with `pnpm add -E`.
- **Core boundary.** Code in `src/core/` must not import Node built-ins (`fs`, `node:path`, …), use `process` or `Buffer`, or import the session layer or CLI. Lint enforces this, and `tests/boundary.test.ts` tests the rule itself.
- **Patched dependency.** `@marcbachmann/cel-js` 8.0.0 has a local patch (`patches/`, registered in `pnpm-workspace.yaml`) that fixes three signed-64-bit overflow gaps. See [`specs/cel-verification.md`](specs/cel-verification.md). The patch applies only in this repository, so it must be upstreamed or bundled before the first release.
- **TypeScript 6.** typescript-eslint doesn't support TypeScript 7 yet.

## Project layout

```
specs/
  CORE_SPEC.md            Normative specification (concepts, model format, evaluation, API, CLI)
  PROGRESS.md             Implementation status and milestone history
  cel-verification.md     Findings and patch for the CEL library
src/
  core/                   Pure core (confx/core)
    contracts/            Zod schemas for all public outputs: state, result, audit, sessions
    evaluation.ts         Dependency graph, variable-stage evaluation and next-open-parameter
    errors.ts             ConfxError with typed codes and details
    expression.ts         CEL environment, unknown handling, numeric helpers and typed tables
    model.ts              Model schemas, loader and model/text hashes
    version.ts            engineVersion, supported schema versions
  session/                Session and JSON store implementation
  cli/main.ts             JSON CLI entry point
tests/
  golden/
    harness.ts            Golden-file test harness
    core/                 Core golden cases, one folder each (desk/, …)
  cel/                    Tests pinning CEL library behavior
  contracts.test.ts       Schema tests
  boundary.test.ts        Core boundary lint tests
patches/                  pnpm patches for dependencies
```

## Testing

**Golden-file tests** are the main test type. A suite file is JSON:

```
tests/golden/core/<case>/
  model.yaml, i18n/*.yaml, data.json …   fixture and model files
  <suite-name>.json                      named cases and ordered operations
  <suite-name>.golden.json               generated output, reviewed in the diff
```

- For `<filename>.json`, the golden file is `<filename>.golden.json` in the same folder. Multiple suite files may share a folder.
- The harness runs each step, records `{operation, ok, value}` or `{operation, ok: false, error}`, and compares with the suite golden file.
- Output is JSON with sorted keys. Values JSON can't represent exactly (`bigint`, `-0`, `NaN`, `Infinity`, `undefined`) are tagged, e.g. `{"$bigint": "42"}`, so they never match by accident.
- Generate or update expectations with `pnpm test:update`, then **review the diff**. Never edit a `.golden.json` file by hand. A missing golden file fails unless you run the update.
- New operations are registered in `tests/golden/core/core.golden.test.ts`. Session cases use isolated stores and injected clock/id behavior.

Other suites cover library pinning (`tests/cel/`), contract schemas, lint boundaries, and CLI argument parsing and exit codes.

Model-maintained suites run with `pnpm test:model models/cutToSizePanels`. For table-backed models,
pass `data: {tableId: [rows...]}` in the `evaluate`, `buildResult` or `nextOpenParameter` step's
`args`; supplied rows are validated against the model. The runner does not load table `source` files.

## Documentation

- [`specs/CORE_SPEC.md`](specs/CORE_SPEC.md): the full normative specification, including the model format (§3), evaluation semantics (§4), sessions and versioning (§5), API and CLI (§6), validation checks (§7), and examples (§11).
- [`specs/PROGRESS.md`](specs/PROGRESS.md): implementation progress and milestone history.
- [`specs/cel-verification.md`](specs/cel-verification.md): pinned CEL library behavior, the local patch, and open questions.
