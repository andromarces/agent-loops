// The `modelChanges` and `cliChanges` entries that role set-model and a continuation write.
export function recordModelChange(state, role, from, to, at = new Date().toISOString()) {
  if (from === to) return;
  if (!Array.isArray(state.modelChanges)) state.modelChanges = [];
  state.modelChanges.push({ role, from, to, at });
}

export function recordCliChange(state, role, from, to, at = new Date().toISOString()) {
  if (from === to) return;
  if (!Array.isArray(state.cliChanges)) state.cliChanges = [];
  state.cliChanges.push({ role, from, to, at });
}
