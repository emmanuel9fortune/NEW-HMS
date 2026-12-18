// Node's os.userInfo() fails in some managed Windows sessions. tsx uses
// process.geteuid() when present to name its cache directory, so provide a
// harmless Windows-only UID value before tsx initializes.
if (process.platform === 'win32' && typeof process.geteuid !== 'function') {
  Object.defineProperty(process, 'geteuid', { value: () => 0, configurable: true });
}
