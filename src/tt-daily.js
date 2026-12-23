// Only the TT native extension-store host runs these experiments.
export const ttDaily = () => Boolean(globalThis.__TAURITAVERN__?.api?.extension?.store);

// A single generation of display-only parsing results. Never reuse a computed
// summary time: manual overrides and the effective memory are read on each load.
export function clockPass(previous, scope, force) {
  const current = { scope, rows: new Map() };
  const prior = !force && previous?.scope === scope ? previous.rows : null;
  let remaining = 4 * 1024 * 1024; // UTF-16 units, including the selected body
  function parse(id, inputs, compute) {
    const old = prior?.get(id);
    const hit = old && inputs.length === old.inputs.length && inputs.every((value, i) => value === old.inputs[i]);
    const text = hit ? old.text : compute();
    if (current.rows.size < 8192) {
      const size = inputs.reduce((n, value) => n + (typeof value === 'string' ? value.length : 0), text.length);
      if (size <= remaining) {
        current.rows.set(id, hit ? old : { inputs, text });
        remaining -= size;
      }
    }
    return text;
  }
  return { current, parse };
}
