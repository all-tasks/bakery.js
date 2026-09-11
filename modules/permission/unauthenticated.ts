const unauthenticated = Symbol('permission.unauthenticated');

export function markUnauthenticated(context: object): void {
  Object.defineProperty(context, unauthenticated, { configurable: true, value: true });
}

export function isUnauthenticated(context: object): boolean {
  return Reflect.get(context, unauthenticated) === true;
}
