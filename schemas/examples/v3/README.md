# Report format v3 examples

These authored examples illustrate the [Draft 7 v3 schema](../../report-v3.schema.json)
and its [semantic contract](../../README.md#report-v3-semantic-contract). They use the
conceptual root `/example/project` and an illustrative producer version of
`0.7.0`. The current CLI and active CI recipe use report v3.

| Document                                                             | Scenario and intended exit                                                                                                                                                                                     |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [scan-clean.json](scan-clean.json)                                   | Empty manifest and no source. The ordinary scan exits 0.                                                                                                                                                       |
| [scan-findings.json](scan-findings.json)                             | Root list `["node"]` credits dev dependency `@types/node`. The unused dependency `legacy-pkg` and the undeclared import `missing-pkg` keep the scan at exit 1.                                                 |
| [scan-diagnostics.json](scan-diagnostics.json)                       | A root with workspaces and no supported source declares peer dependency `@scope/shared`. The root extends list `["./local.json", "@scope/shared/node22.json"]` supplies evidence at index 1. The scan exits 0. |
| [explain-typescript-used.json](explain-typescript-used.json)         | Dev dependency `@types/node` is used by list `["*", "node", "vite/client", "node"]`. The explanation retains pointers 1 and 3 and exits 0.                                                                     |
| [explain-typescript-excluded.json](explain-typescript-excluded.json) | An exact exclusion for `@types/node` preserves the fact from list `["node"]`. The explanation exits 0.                                                                                                         |

In the findings example, `src/index.ts` contains `import 'missing-pkg';` and a
final LF. The opening quote is at zero-based UTF-16 offset 7, line 1, column 8.
The diagnostic example shows the preserved `extends` variant. Both explanation
examples use `/compilerOptions/types/<index>` for the new variant.
The [installed CLI walkthrough](https://github.com/MatiasRicardi/depvitals/blob/main/docs/reference.md#walkthrough-explicit-node-types)
shows how to reproduce a scan and an explanation with that evidence. The example
version `0.7.0` describes the intended release. A development build reports its own
installed package version.
