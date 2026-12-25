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

// A single bounded pass per live, verified projection root. Weak keys let the
// snapshot and its strings go together on invalidation. Never cache bindings,
// exclusion decisions, the chosen swipe, or the final coverage result.
const coverageRows = new WeakMap();
export function coveragePass(root, chatId, options) {
  if (!root || typeof root !== 'object' || !chatId || root.chatId !== chatId) return null;
  const keep = options.keepTags ?? 'content', extra = options.extraTags ?? '';
  if (typeof keep !== 'string' || typeof extra !== 'string') return null;
  const previous = coverageRows.get(root);
  const prior = previous?.keep === keep && previous.extra === extra ? previous.rows : null;
  const rows = new Map();
  let remaining = 4 * 1024 * 1024;
  return {
    get(index, raw) {
      const row = prior?.get(index);
      return row?.raw === raw ? row : null;
    },
    save(index, raw, canonical, rawFingerprint, canonicalFingerprint, proofInput, proof) {
      const size = raw.length + (raw === canonical ? 0 : canonical.length) + (proofInput?.length ?? 0);
      if (rows.size >= 8192 || size > remaining) return;
      remaining -= size;
      rows.set(index, { raw, canonical, rawFingerprint, canonicalFingerprint, proofInput, proof });
    },
    finish() {
      if (coverageRows.get(root) === previous) coverageRows.set(root, { keep, extra, rows });
    },
  };
}
