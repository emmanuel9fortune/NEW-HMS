// LAN installs use plain HTTP on a private IP, which is not a secure context.
// Keep browser APIs used by the app available on those Android clients.
if (typeof String.prototype.replaceAll !== 'function') {
  Object.defineProperty(String.prototype, 'replaceAll', {
    configurable: true,
    writable: true,
    value(search: string | RegExp, replacement: string) {
      const source = String(this);
      if (search instanceof RegExp) {
        if (!search.global) throw new TypeError('replaceAll requires a global RegExp');
        return source.replace(search, replacement);
      }
      const needle = String(search);
      return needle ? source.split(needle).join(replacement) : [...source].join(replacement);
    },
  });
}

if (globalThis.crypto && typeof globalThis.crypto.randomUUID !== 'function') {
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value() {
      const bytes = new Uint8Array(16);
      if (typeof globalThis.crypto.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes);
      else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256);
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
}
