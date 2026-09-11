export function normalizeEndpointKey(method: unknown, path: unknown): string {
  if (typeof method !== 'string' || !method.trim()) {
    throw new TypeError('method must be a non-empty string');
  }
  if (typeof path !== 'string') {
    throw new TypeError('path must start with "/"');
  }
  const routePath = path.replace(/^[A-Z-]+:/, '');
  if (!routePath.startsWith('/')) throw new TypeError('path must start with "/"');
  const segments = routePath
    .split('/')
    .filter(Boolean)
    .map((segment) => (segment.startsWith(':') ? ':param' : segment));
  return `${method.toUpperCase()}:/${segments.join('/')}`;
}

export function canonicalizeEndpointKey(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('endpoint key must be a string');
  const match = /^([A-Za-z]+):(\/.*)$/.exec(value.trim());
  if (!match) throw new TypeError('endpoint key must use METHOD:/path');
  return normalizeEndpointKey(match[1], match[2]);
}

export function isDynamicEndpointKey(key: string): boolean {
  const separator = key.indexOf(':');
  if (separator === -1) return false;
  if (key.slice(0, separator) === 'ALL') return true;
  const path = key.slice(separator + 1);
  return path.split('/').some((segment) => segment === ':param' || segment === '*');
}
