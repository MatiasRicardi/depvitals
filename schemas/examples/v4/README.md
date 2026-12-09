# Report v4 examples

These modeled documents illustrate the upcoming opt-in TypeScript evidence
workflow. Their report version is 4 and their artifact format version is 1.
The project root and fingerprint values are illustrative. The source behind
the finding and explanation examples is `src/main.ts`.

```ts
import type { Demo } from 'demo';
process.cwd();
import 'missing';
```

The clean scan models just the first line. The example declaration facts
show a type-only import backed by `@types/demo` and a global `process` backed
by two declarations under `@types/node`.

| Document                                                             | Scenario                                                                              | Expected exit |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------- |
| [scan-clean.json](scan-clean.json)                                   | Source usage and one declaration attribution                                          | 0             |
| [scan-findings.json](scan-findings.json)                             | TypeScript owners used, an unused dev dependency and a source-derived missing package | 1             |
| [scan-diagnostics.json](scan-diagnostics.json)                       | The same finding scan with scope observations                                         | 1             |
| [explain-typescript-used.json](explain-typescript-used.json)         | Query the exact declared Node owner                                                   | 0             |
| [explain-typescript-excluded.json](explain-typescript-excluded.json) | Exclude the Node owner from findings while retaining both declaration records         | 0             |

See the [schema](../../report-v4.schema.json) and the
[semantic contract](../../README.md#report-v4-semantic-contract).
