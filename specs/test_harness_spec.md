# Golden Test Harness Specification

## 1. Purpose

The golden test harness validates core behavior and model-specific behavior using
repeatable sequences of operations. It makes model behavior testable against a
particular core version and exposes behavior changes when the engine changes.

Models are input to the core engine and may be maintained separately from the
engine code. The harness therefore supports tests maintained with the code and
tests maintained with models, without treating them as different kinds of test
or requiring separate execution logic.

In the target [architecture](architecture.md), the harness tests the core and
session contracts independently of HTTP and UI deployment. Model authors can
run model-maintained suites against local or external model directories without
a running backend. A future authoring API or development UI may expose a test
workflow, but its API, authorization and execution model are not yet specified.

REST integration tests and browser end-to-end tests complement this harness;
they do not replace its deterministic model and session tests or change its
suite format.

## 2. Shared Test Format

Every test is a named case containing a sequence of operations and an
expectation. The same case format is used for tests under `tests/` and tests
under a model directory. The harness must not branch on labels such as
“developer test” or “operator test.”

Test suites may be run with different configuration, including fixture/model
location, expectation strategy, and selected operation registry. These are
runner configuration, not separate test formats.

### 2.1 Test suite file

A suite file is `<filename>.json` containing a `tests` array. Its golden file,
when used, is `<filename>.golden.json` in the same directory:

```json
{
  "tests": [
    {
      "name": "Max length exceeded",
      "description": "A blocker is reported when the maximum length is exceeded.",
      "model": "../desk.yaml",
      "when": {
        "steps": [
          {
            "operation": "evaluate",
            "args": { "inputs": { "length": 1000 } }
          }
        ]
      },
      "thenExpect": {
        "result": {
          "completion": {
            "canFinish": false,
            "blockers": [{ "kind": "conflict", "ref": "dim_length" }]
          }
        }
      }
    }
  ]
}
```

### 2.2 Test case fields

- `name` (required string): Unique name within the suite.
- `description` (optional string): Human-readable intent.
- `model` (optional string): Model file path relative to the suite file.
  Supports paths such as `model.yaml` and `../desk.yaml`. If omitted, resolve
  the model using the discovery rules in §4.
- `when.steps` (required array): Operations to execute in order.
- `thenExpect` (required object): Expectation descriptor interpreted according
  to the suite's configured expectation strategy.

Each step has:

- `operation` (required string): Name of the operation to execute.
- `args` (optional object): Operation arguments.

`operation` is deliberately descriptive and must be used consistently in test
definitions and recorded outcomes.

### 2.3 Expectation strategies

The suite configuration selects how expectations are obtained and compared.
The test case format and execution path remain the same for all suites.

- **Golden-file strategy:** `thenExpect` is
  `{ "fromGoldenFile": true }`. Compare all recorded step outcomes against the
  suite's separate golden file. For a suite file `<filename>.json`, the golden
  file is `<filename>.golden.json` in the same directory. This supports verbose,
  complete snapshots and allows multiple suite files in one folder.
  - If the suite has one test case, the golden file contains that case's outcome
    array.
  - If the suite has multiple test cases, the golden file contains an object keyed
    by test name, with each value containing that case's outcome array.
- **Inline partial strategy:** `thenExpect.result` contains the expected value
  from the final step. Compare it by recursive partial-object matching:
  specified object properties must match; unspecified properties are ignored.
  Arrays and scalar values are compared as values, not treated as partial
  objects.

The harness must report a clear error for a malformed expectation or a
strategy/expectation mismatch. It must not infer the strategy from whether a
test is maintained by a developer or operator.

## 3. Execution Semantics

1. Each test case receives a fresh execution context/session.
2. Its steps execute sequentially against that same context/session.
3. Each step receives only its declared `args`. Results from earlier steps are
   not implicitly interpolated into later arguments; tests do not provide
   variable storage or result-reference syntax.
4. Record each step as a successful outcome (`operation`, `ok: true`, `value`)
   or a failed outcome (`operation`, `ok: false`, `error`).
5. A failed operation does not prevent subsequent steps from running. Unknown
   operations and invalid test definitions are harness errors, not step
   outcomes.
6. Compare outcomes using the configured expectation strategy. A mismatch or
   invalid suite must fail the test run with a non-zero exit status.

Errors included in outcomes must preserve full stack information. The runner
may normalize environment-specific details only when that normalization is
documented and deterministic.

## 4. Models and Fixtures

### 4.1 Model resolution

Model lookup uses the same generic algorithm for every suite; the harness does
not infer path rules from who maintains the tests:

1. If a test case specifies `model`, resolve that path relative to the suite
   file's directory. If the path does not identify a supported model file,
   fail; do not fall back to discovery.
2. Otherwise, inspect the suite file's directory for YAML model files.
   - If exactly one is found, use it.
   - If more than one is found, use the file only if exactly one filename
     contains `model` (case-insensitive).
   - If none is found, inspect the suite file's immediate parent directory and
     apply the same selection rules there.
3. If no model is selected, or multiple candidates remain ambiguous, fail with
   an actionable error.

Do not search beyond the immediate parent directory. This supports model files
beside developer test files and model files in the parent directory of
operator test files, while allowing either author to choose an explicit
filename and relative path.

The selected model's sibling `i18n/` directory and other supported model
resources must be made available to operations that load the model. Fixture
paths exposed to operations use `/` separators, independent of the host
platform.

### 4.2 Developer-maintained test layout

Tests that exercise core functionality live with the project code. They should
use small purpose-built fixtures and golden-file expectations where full
outcomes are useful.

```text
tests/golden/
├── core/
│   └── <case>/
│       ├── <suite-name>.json
│       ├── <suite-name>.golden.json
│       ├── model.yaml
│       └── i18n/
└── sessions/
    └── <case>/
        ├── <suite-name>.json
        └── <suite-name>.golden.json
```

### 4.3 Model-maintained test layout

For the current repository, models live under `models/`; each model has its
own `tests/` directory. In production, the same layout may be supplied from an
external directory maintained by operators.

```text
<model-root>/
└── <model-name>/
    ├── <model-name>.yaml
    ├── i18n/
    │   └── en.yaml
    └── tests/
        └── <suite-name>.json
```

These suite files use the exact same schema as project-maintained test suites.
They may use inline partial expectations for concise model-specific assertions.

## 5. Operations

Operations are registered in a shared, flat-name registry available to test
suites. A suite configuration may select which registered operations it
exposes. Test files use operation names only; they do not declare or implement
operations.

The initial core operation set should cover the existing golden-test use cases:

- `engineVersion`
- `fixtureFiles`
- `loadModel`
- `validateModel`
- `hashModel`
- `evaluate`
- `buildResult`
- `nextOpenParameter`

Session-related operations may be added to the same registry. Any required
clock, identifier generator, store, model source or data source must be
injected through the test execution context so cases remain isolated and
deterministic. A session case must exercise the actual session contracts,
including pinned data, explicit refresh, model changes and finished snapshots
where relevant; it must not require a shared server or production store.

Operation names are not namespaced. Names must be unique in the shared
registry; registration of a duplicate name must fail clearly.

## 6. Golden Output

Golden serialization must be deterministic:

- Sort object keys.
- Use two-space JSON indentation and a trailing newline.
- Encode values not represented exactly by JSON with explicit tags:
  `BigInt`, `undefined`, negative zero, non-finite numbers, `Map`, and `Set`.
- Preserve array order.
- Include full error stack information in failed outcomes.

Golden updates must be explicit, for example through `UPDATE_GOLDEN=1`. Normal
test runs must never silently rewrite golden files. Updated `<filename>.golden.json`
files must be reviewable as ordinary source diffs.

## 7. Running Suites

The project must support both:

- Running project-maintained suites through the normal `pnpm` test workflow.
- Running model-maintained suites through a CLI command and a `pnpm` script.

The model-test entry points must accept either a specific model directory or a
root directory containing multiple model directories. They must also support
the external model-root layout described in §4.3. Exact command syntax is an
implementation decision, but both entry points must use the same test format,
operation registry, execution semantics, and expectation strategies.

Test selection and golden updates must be available without changing test
files. A run with any failing case must return a non-zero status and identify
the suite and case in its output.

## 7.1 Application integration coverage

Separate backend integration tests should cover REST-to-session mapping,
including notices, validation diagnostics, conflicts, finish blockers,
derivation, pinned data and refresh without redefining core semantics. They
should exercise model discovery and authorized local authoring separately from
ordinary end-user access, including rejected arbitrary paths, out-of-root and
symlink escapes, and unauthorized requests.

Test concurrent operations against the guarantees of each chosen store and
deployment; the existing file store provides no lost-update protection. If a
stronger concurrency contract is introduced, test it across the relevant
processes or backend instances. Browser tests should exercise both UIs against
the shared REST API, while preserving the distinct local-authoring workflow.
These are application tests, not new golden-suite operations or claims that
the proposed API or frontend already exists.

## 8. Validation and Diagnostics

The harness must validate suite files before or during execution and report
the suite path, test name, and relevant step index where applicable. At
minimum, validate:

- JSON syntax and top-level suite shape.
- Required case and step fields and their types.
- Unique test names within a suite.
- Existence of the selected model and required fixtures.
- Operation names against the configured registry.
- Expectation shape against the configured expectation strategy.

Do not silently skip malformed suites, missing models, unknown operations, or
missing golden files.

## 9. Scope Boundaries

- Developer-maintained and model-maintained suites are configurations and
  placements of the same test mechanism, not separate harness modes.
- Tests do not support implicit variable sharing or referencing earlier step
  results.
- Test files do not register custom executable operations.
- Authentication, HTTP behavior, browser rendering and deployment are tested
  separately from the model golden-suite format.
- Rich matcher syntax beyond recursive partial-object matching is out of scope
  for the initial specification.
