/** Worker entry for a single compiler-backed scan. Only encoded evidence goes to stdout. */
import { encodeTypeScriptEvidence } from './artifact.js';
import { collectGraphEvidence, collectFromInputs } from './collect.js';
import { readTypeScriptInputs } from './inputs.js';

try {
  const root = process.argv[2];
  if (!root) throw new Error('Missing project');
  if (process.argv[3] === '2') {
    const { text, verifySources } = await collectGraphEvidence(root, undefined, true);
    await verifySources();
    process.stdout.write(text);
  } else {
    const inputs = await readTypeScriptInputs(root, undefined, undefined, true);
    const { collection, verifySources } = await collectFromInputs(inputs, undefined, true);
    const encoded = encodeTypeScriptEvidence(collection, inputs.inputSha256);
    await verifySources();
    process.stdout.write(encoded);
  }
} catch (cause) {
  process.stderr.write(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
}
