// Simulate only the device-local preference. Preserve the host for other tests.
export function mockWindowsTt(t) {
  const storage = new Map();
  const globals = {
    navigator: { platform: 'Win32' },
    __TAURITAVERN__: { api: { extension: { store: {} } } },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else delete globalThis[key];
    });
  }
  return globals;
}
