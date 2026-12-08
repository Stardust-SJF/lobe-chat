/** Engine rollout is opt-in on both ends of the device callback. */
export function isDeviceBuiltinEngineEnabled(
  engine: string | undefined,
  allowed: string | undefined,
) {
  return (
    (engine === 'antigravity' || engine === 'codex') &&
    !!allowed?.split(',').some((value) => value.trim() === engine)
  );
}
