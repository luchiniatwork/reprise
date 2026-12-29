// Match the sandbox's binary spawnSync pipes. No diagnostics leave this boundary.
const bounded = stream => Buffer.isBuffer(stream) && Number.isSafeInteger(stream.length) &&
  stream.length >= 0 && stream.length === stream.byteLength && stream.length <= 16 * 1024 * 1024;

function classify(stage, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) ||
      !Object.hasOwn(result, 'status') || !Object.hasOwn(result, 'stdout') || !Object.hasOwn(result, 'stderr')) return;
  const { error, signal, status, stdout, stderr } = result;
  if (error != null || signal != null || !Number.isInteger(status) || status < 0 || status > 255 ||
      !bounded(stdout) || !bounded(stderr)) return;

  // The launcher writes an object only after child success. A nonzero
  // exit without stdout remains ambiguous, NOT a certified rejection.
  if (status !== 0 && !stdout.length) {
    return { unknown: { status: 'Unknown', reason: `${stage.toLowerCase()}-build-failed` } };
  }
  if (status === 0 && stdout.length && !stderr.length) return { object: stdout };
}

export function compilerOutcome(stage, launch) {
  if (stage === 'Statement' || stage === 'Proof') {
    try {
      const outcome = classify(stage, launch());
      if (outcome) return outcome;
    } catch {
      // Also redact thrown spawn errors; never attach the original error as cause.
    }
  }
  throw new Error('Isolation or tools unavailable');
}
