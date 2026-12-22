# DepVitals JSON report formats

## Report v5 semantic contract

Every completed scan and explanation on the v0.9.0 branch uses [v5](report-v5.schema.json). See [examples](examples/v5/README.md) and the [reader migration](../docs/examples/ci/README.md). The closed `analysis` object contains `mode`. Static mode omits `typescriptResolution` and compiler claims. TypeScript mode requires the v2 artifact version, compiler identity, config and input digest even with zero claims. Regenerate v1 evidence with the matching collector.

The existing findings, package status precedence and query-local exit rules continue to apply. A `vue-script-src` reference counts as direct usage. A `framework` row credits only its declared owner. It records the rule, origin, provider and selector. Locations carry either a UTF-16 position and token or an RFC 6901 pointer and decoded value. Framework rows follow existing evidence kinds and sort by rule, owner, origin location, provider location, selector and remaining proof details. Only exact tuples collapse. Invalid or conflicting proofs invalidate the report.

With `--diagnostics`, ordered `framework-input-skipped` notices follow the existing strings, one per rejected optional input with its relative file and reason. They do not change exit status. For v1–v4 use the matching archived schema and reader.

## Historical changes

Starting in 0.8.5, reports v3 and v4 append `jsdoc-import` to the source
reference order. The position identifies the opening quote. Config detector order
appends `style` and `primevue` after `nodemon`. For these hints the file is the
application source. The pointer uses `/style/<zero-based block index>/lang` or
`/import/<UTF-16 quote offset>`. ESLint engine hints use `/` for the selected file.

In 0.8.6, v3 and v4 append `html` and `grunt` to the config detector order.
Pointers use `/asset/<offset>` (HTML tag or JS quote), `/loadNpmTasks/<offset>`
or `/task/<line>/<item>`. All indices and UTF-16 offsets are zero-based.
Diagnostics append `bower-project`, `grunt-project`, `grunt-ambiguous` and
`grunt-jit` in that order. Fixed directory exclusions now include `bower_components`.
Update the copied schema and verifier together when upgrading.

Starting in 0.8.7, v3 and v4 can include an optional top-level `legacyHints`
array. Each entry carries `packageName`, `file`, `value` and `reason`. Values are
browser paths (`bower-asset`, `bower-duplicate`), a guarded require name
(`bower-umd`), a command (`grunt-command`), a task (`grunt-task`) or the JIT
option name (`grunt-jit`). Explanations include only the queried name.
Hints describe browser ownership and ambiguous tooling. npm status, evidence and
query membership still refer to the npm inventory. A Bower-only query can have
`known: false` and still include browser hints.

In 0.8.8 the v3 and v4 package status enums add `externally-used` (a matching
`bower-duplicate` hint) and `needs-review` (a competing Grunt CLI or plugin,
a JIT option, or `grunt-alias` for an invoked alias with an unconfirmed loader).
Both require a dependency or devDependency with empty npm evidence and empty
underlying and visible findings. Bower ownership takes precedence over Grunt
uncertainty. An excluded record still reports `excluded`. Counts and exit codes
use the same three finding arrays. Update copied schemas and verifiers together
before upgrading the CLI. Older readers with closed status enums can reject
affected reports. The 0.8.8 verifiers also accept older unused records with hints.

## Report v4 semantic contract

[Report v4](report-v4.schema.json) describes the explicit TypeScript evidence
workflow in DepVitals v0.8.0. See the [v4 examples](examples/v4/README.md).
Static scans and explanations use v3. Valid automatic or explicit compiler evidence yields v4, including when it contains zero claims. The collector writes a separate
artifact with `artifactVersion: 1`. Select the report schema with `schemaVersion` and use
`tool.version` to identify the producing CLI.

See the [collector workflow](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#compiler-backed-typescript-evidence-in-v080)
for configuration, freshness and trust requirements. An invalid selected artifact produces
an operational diagnostic with exit 1 and empty stdout.

The closed `typescriptResolution` header records the evidence artifact version,
name and version of the selected compiler, compiler entry SHA-256, exact root
config name, and project input SHA-256. Each `typescript-resolution` occurrence
records the original UTF-16 source position, reference and specifier, exact
declared `@types` owner, and the declaration path relative to that owner.
The compiler's installed resolution is attested by the selected artifact.
Since 0.8.4, automatic scans may also report TypeScript 5.8.3 and 5.9.2 and use
`reference: "symbol"` with the source identifier as specifier. Saved artifacts
retain their original reference set and compiler version.
Use the v0.8.4 schema for automatic evidence. For a sibling base config,
`compilerOptions.types` evidence names the file that supplied the effective list.
The report verifier checks the document and its internal consistency.

The v3 findings, counts, status and query semantics below also apply to v4.
Consumers ignore unknown properties on inherited source, script and config
evidence, including ordinary source positions. The TypeScript resolution
header, compiler metadata, evidence rows and their positions are closed.
TypeScript evidence follows source, script and config evidence. Within that
kind, order rows by project-relative path, numeric offset, reference,
specifier, owner and declaration path, all strings in UTF-16 code-unit order.
Keep distinct declaration paths for one occurrence and owner. Reject
duplicate rows and conflicting owners across packages. TypeScript evidence
can establish usage for its declared owner. Ordinary source evidence
establishes missing findings. Exact dependency exclusions filter final
findings, and excluded packages can retain genuine evidence.

Use the separately selected [v4 verifier](../docs/examples/ci/verify-report-v4.mjs)
with Ajv 6.15.0 and the installed schema. It accepts scan artifacts and preserves
status 0 for clean outcomes and 1 for findings or operational failure.
Malformed, cross-version and inconsistent artifacts return 2.
Validate explanation documents against their selected schema.

## Report v3 semantic contract

The [Draft 7 report v3 schema](report-v3.schema.json) and its
[examples](examples/v3/README.md) describe the format for `schemaVersion: 3`.
Static JSON commands and the default CI recipe use report v3. Vue evidence uses the
ordinary source shape with positions in the original component. V3 inherits the v2 envelope,
diagnostics, findings, ordering and evidence identity rules.

Both TypeScript evidence variants use `kind: "config"`, `detector: "typescript"`
and the exact file `tsconfig.json`. The pointer determines the selector shape
and the rule for checking the owning package.

| Pointer                          | Value                                                                                                                                              | Required owner                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `/extends` or `/extends/<index>` | Exact decoded package selector, including any supported subpath                                                                                    | The selector's exact declared package root |
| `/compilerOptions/types/<index>` | Exact decoded unscoped selector, 1–207 ASCII characters, starting with an alphanumeric and followed by alphanumerics, dots, underscores or hyphens | Exact declared `@types/<value>`            |

Array indices use their original zero-based position in canonical decimal form.
Evidence at distinct pointers remains distinct even when the values match. The
detector credits eligible explicit root type lists and checks for a same-name
bare declaration before emitting a type fact. With a declared `@types/node`,
`"types": ["node"]` can yield a `typescript` config record at
`tsconfig.json#/compilerOptions/types/0`, with `value: "node"`. See the
[example explanations](examples/v3/README.md). Exclusions retain eligible evidence
while suppressing visible findings under the existing policy.

Apply the schema to the report shape and perform declaration and ownership
checks as cross-field validation. The reader can validate those fields from
the artifact. The producer establishes configuration selection and provenance.
Select the schema by `schemaVersion` and read `tool.version` as the producer
identity. The versioned [v0.6.1 recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.6.1/docs/examples/ci)
remains the matching reader for the pinned v0.6.1 producer. Install the v3 producer and matching
reader together with a regenerated lockfile. The v3 reader returns 2 for v2 scan artifacts, and
the v0.6.1 reader returns 2 for v3 scan artifacts. Genuine operational failures can still return
1 from either reader because their report file is empty. See the
[upgrade and status matrix](https://github.com/MatiasRicardi/depvitals/blob/main/docs/examples/ci/README.md#keep-v2-or-upgrade-to-v3).

## Report v2 semantic contract

The [Draft 7 report v2 schema](report-v2.schema.json) and its [examples](examples/v2/README.md)
describe the v0.6.0 format. V2 inherits the v1 envelope, counts, status and finding
consistency, ordering, duplicate identity, provenance and diagnostic rules documented below,
with these additions:

- **TypeScript configuration evidence.** The `typescript` detector records a selector from the
  selected root's exact `tsconfig.json` entry. Its file is `tsconfig.json`, its pointer is
  `/extends` for a scalar or `/extends/<index>` for an array using its original zero-based index,
  and its value is the exact decoded selector, including any subpath. It credits only an exact,
  case-sensitive package root declared by the selected manifest. The evidence can suppress unused
  findings and remains visible for excluded packages. After the shared kind and file keys, config
  evidence sorts by `pointer`, detector rank (`eslint`, `jest`, `typescript`), then `value`.
  Config identity is inherited from v1, so selectors at distinct pointers remain distinct.
- **Skipped root TypeScript configuration.** On a completed scan with diagnostics, emit
  `tsconfig-skipped` if the exact root entry was present in the directory snapshot and was skipped.
  This covers links, non-regular entries, disappearance after selection, inspection or read errors,
  invalid UTF-8, malformed JSONC, a non-object root, duplicate decoded top-level `extends` keys,
  and an `extends` value other than a string or an array of strings. An absent exact entry, an
  object without `extends`, an empty array and unsupported selector strings in an otherwise
  valid document produce no skipped-config notice. When applicable, the notice appears exactly
  once, after all other applicable notices. It records a producer observation. Consumers check
  its representation and ordering from the report. The notice leaves exit status and source counts unchanged.

Validate every completed scan and explanation from DepVitals v0.6.0 with the v2
schema, then apply the inherited cross-field and provenance checks. Read `schemaVersion` to
select the wire contract and `tool.version` to identify the producer. The v2 CI verifier accepts
scan mode only. Upgrade the pinned producer, recipe files and lockfile together. For v1, keep
the exact `depvitals@0.5.0` pin and its
[tagged recipe](https://github.com/MatiasRicardi/depvitals/tree/v0.5.0/docs/examples/ci).

## Report v1 and inherited semantics

[report-v1.schema.json](report-v1.schema.json) is the Draft 7 schema for dependency scans and exact-package explanations. It is a data artifact, not a JavaScript API or a runtime validation dependency. The schema version is independent of the CLI release version; `tool.version` identifies the actual producing version.

A report is one UTF-8 JSON document, indented by two spaces, followed by one LF. Its fields are `schemaVersion`, `tool`, `mode`, `project`, `scope`, `findings`, `counts`, `packages` and `query`, in that order. Diagnostic scans append the optional `diagnostics` object after `query`. There are no timestamps, durations, banners or error-shaped documents. An operational failure produces no report.

`project.root` is the absolute native-platform root. Evidence filenames are relative paths using `/` separators, preserving casing and literal filename characters. JSON escaping preserves the original strings, including control characters and backslashes; terminal display escaping is separate. Changing the checkout root changes document identity.

`scope` contains the actual source extensions, fixed excluded directory names and effective normalized `ignorePaths` and `ignoreDependencies`. It describes supported discovery, not proof that a package can safely be removed. Source evidence can suppress unused findings and produce missing findings. Script/config evidence only credits eligible declared packages. Exclusions are policy, not evidence.

A package retains all four declaration memberships, status, dependency exclusion, underlying findings before exclusions, visible findings after exclusions and genuine source/script/config evidence. Unused dependencies and devDependencies remain separate, including when a name occurs in both. Peer/optional-only declarations are not unused candidates. Exclusion preserves evidence and underlying findings while hiding visible findings.

In scan mode, `query` is null. In explanation mode, exactly one package and its visible findings/counts are reported, with `{ "packageName": "...", "known": true }` or false. An absent valid query is a completed unknown record; exclusion-only names are known. Unrelated findings are omitted, but unrelated retained-input errors still prevent completion of the scan.

For reports produced by DepVitals 0.8.1 or later, v3 and v4 config evidence also supports
detector `nodemon`, after `typescript` in detector order. The file is `package.json`,
the pointer is `/nodemonConfig/exec` and the value matches the declared owning
package name. Update schema and verifier together when adopting this producer.

Consumers should ignore unknown object properties. In addition to schema validation, check that counts equal corresponding visible array lengths, packages agree with findings/status, query identity matches its single record and all prescribed sorting/identity rules hold. Schema validation alone cannot prove these relationships or the correctness of source locations.

## Ordering and duplicate identity

All string comparisons use case-sensitive ECMAScript lexicographic order over UTF-16 code units, independent of locale. Do not lowercase or Unicode-normalize strings. Findings and each scope array are sorted and duplicate-free. Packages are unique by exact `name` and sorted by that string; an empty scanned name remains valid data.

Declaration groups always follow `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`. Finding identifiers in package `underlyingFindings` and `findings` always follow `unusedDependencies`, `unusedDevDependencies`, `missingDependencies`. These arrays have no duplicates. The three fields in the envelope's findings/counts objects follow that same category order. Count each category independently: a name unused in both dependency groups contributes one to each corresponding count.

Within each package, evidence is ordered by kind (source, script, config), then by `file` using the string comparison above, then by these kind-specific fields, in order:

| Kind   | Remaining sort keys                                                                                                                                                                                               |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| source | Numeric `position.offset`; reference rank `import`, `export-from`, `dynamic-import`, `require`; `specifier`; numeric `position.line`; numeric `position.column`. The final two keys break ties deterministically. |
| script | `pointer`; numeric `occurrence`; via rank `direct`, `mapping`, `runner`, `node-preload`; `command`.                                                                                                               |
| config | `pointer`; detector rank `eslint`, `jest`; `value`.                                                                                                                                                               |

Deduplicate only complete semantic records of the same kind. Source identity includes `kind`, `file`, `reference`, `specifier` and all three position fields. Script identity includes `kind`, `file`, `pointer`, `command`, `via` and `occurrence`. Config identity includes `kind`, `file`, `pointer`, `value` and `detector`. Object-property insertion order and unrecognized additive properties do not change these identities. Distinct offsets, script ordinals, config pointers or kinds remain distinct even when they name the same package or selector. Do not deduplicate solely by package name or specifier.

## Evidence meaning and position units

Source records have fields `kind`, `file`, `reference`, `specifier`, `position`, in that order; position has `offset`, `line`, `column`. The specifier is the decoded recognized string before package-root normalization. A subpath may therefore differ from the owning package name.

`position.offset` is the zero-based UTF-16 code-unit offset of the opening quote of the specifier literal in the original source text decoded as UTF-8. It points to the quote, not the import/require keyword. Lines and columns are one-based; columns count UTF-16 code units, not bytes, Unicode scalar values or display width. A tab adds one column and a surrogate pair adds two. LF, CR, CRLF, U+2028 and U+2029 end a line, with CRLF counted once. Do not normalize line endings or strip a BOM before measuring: both CRLF code units participate in offsets, and a BOM participates in offsets/columns. Escapes are decoded in `specifier` but positions still refer to the original source spelling. No end position or JSON-config character position is implied.

Evidence filenames are lexical project-relative paths with `/` separators and no leading slash, empty component, `.` or `..` component. Preserve actual casing; a literal backslash in a POSIX filename remains data. Do not resolve filesystem targets to interpret a display path.

Script fields are `kind`, `file`, `pointer`, `command`, `via`, `occurrence`. The file is `package.json`; the pointer identifies the actual script key. `command` is the dequoted semantic selector: executable for direct/mapped commands, immediate package argument for a supported runner, or module selector without the option prefix for a supported Node preload. It is not the complete script text or an installed executable path. `occurrence` is a zero-based ordinal of accepted external candidate events across the whole script, before declaration filtering, deduplication or dependency exclusions; it resets per script key. Undeclared external candidates consume ordinals; internal/builtin/unsupported selectors and discarded candidates do not. Repeated accepted selectors keep distinct ordinals. Script credit remains gated to dependencies/devDependencies and never creates missing findings.

Config fields are `kind`, `file`, `pointer`, `value`, `detector`. The filename preserves the actual selected configuration filename's casing. `value` is the exact recognized string, not inferred source usage. The detector is `eslint` or `jest`; only eligible declared packages gain config evidence. Neither config nor script records claim source line/column positions.

Pointers are RFC 6901 data pointers, not URL fragments: escape each object-key token's `~` as `~0` and `/` as `~1`; array indices are zero-based decimal without leading zeroes. A pointer identifies the exact string field/array element, not a config object or transformer options. Preserve original pointer strings through JSON escaping; do not percent-encode them or interpret literal escape text as a control character.

The [normative examples](examples/README.md) illustrate target-release documents. They are not evidence of release publication or feature availability in an earlier installed CLI. No package JavaScript entrypoint is introduced.

## Optional scan diagnostics

Optional scan diagnostics are available since DepVitals v0.5.0.
`depvitals ./project --format json --diagnostics` requests the full-scan projection, which appends `diagnostics` with
`sourceFilesScanned`, `nestedPackageSourceFiles` and `notices`, in that order.
The counts are integers from 0 through 9007199254740991. They describe successfully processed
supported sources within the effective discovery scope. Nested sources retain the selected
root's dependency inventory. Explanations omit this object.

The notice list contains applicable codes once each in the following order.

| Code                    | Meaning                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-supported-sources`  | Zero supported source files were scanned. Script and config evidence can still contribute.                                                  |
| `nested-package-inputs` | At least one scanned source belongs to a manifest below the selected root.                                                                  |
| `workspace-declared`    | The root manifest declares a nonempty string array in `workspaces` or `workspaces.packages`. Patterns are descriptive and are not expanded. |

Consumers check that the nested count does not exceed the total, that the first notice appears
exactly when the total is zero, and that the second appears exactly when the nested count is
positive. They also check notice order. Draft 7 validates structure, ranges, known codes and
uniqueness. The diagnostics object accepts future optional properties. Existing v1 consumers
can ignore this added top-level property; the exact v0.4.1 CI verifier reads complete diagnostic
scans without editing their artifacts. Notice-only clean reports exit 0; findings exit 1.
Fatal errors exit 1 with empty stdout, stderr diagnostic text and no partial counts. Diagnostic
scans bypass the optional notifier in terminal and JSON. See the
[scope examples and argument rules](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#scan-scope-diagnostics).

[scan-diagnostics.json](examples/scan-diagnostics.json) shows a clean workspace declaration with
zero sources and illustrative tool version 0.5.0. Actual reports use their package metadata version.
The query schema accepts existing scoped names such as `@scope/_demo` and `@scope/-demo`,
with the same 214-character bound and exact-root grammar already accepted by the v0.4.1 CLI.
This repairs schema acceptance and does not change runtime queries or findings.

## Project configuration editor schema

[depvitals-config.schema.json](depvitals-config.schema.json) describes the two optional
`depvitals.config.json` exclusion arrays. It is included in the package since v0.5.0.

With DepVitals installed in the workspace, add this filename association to
`.vscode/settings.json`. Merge it into an existing `json.schemas` array when applicable.

```json
{
  "json.schemas": [
    {
      "fileMatch": ["/depvitals.config.json"],
      "url": "./node_modules/depvitals/schemas/depvitals-config.schema.json"
    }
  ]
}
```

The URL resolves from the workspace root and the file match selects its root configuration.
The supported keys are `ignorePaths`, `ignoreDependencies` and, since v0.8.4, `typescript` (auto, off or strict). An instance-level
`$schema` field is rejected. The editor schema checks structure and dependency identifiers.
The CLI also checks complete literal path rules and normalization.
[VS Code JSON schema settings](https://code.visualstudio.com/docs/languages/json#_json-schemas-and-settings)

After the v0.8.4 release, the same workspace mapping can pin the schema to
`https://raw.githubusercontent.com/MatiasRicardi/depvitals/v0.8.4/schemas/depvitals-config.schema.json`.
Use the local installed asset for offline editing. For accepted config examples and CLI-only
path limits, see the
[editor guide](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#editor-validation).
Names are case-sensitive exact roots of at most 214 characters. Unscoped names and scope segments
start with an ASCII letter/digit; the package component after `@scope/` may also start with `_` or
`-`. Continuations allow ASCII letters/digits, dot, underscore and hyphen. Subpaths, versions,
wildcards and trailing line terminators are rejected. This is CLI grammar, not npm naming policy.
