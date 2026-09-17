import { stringifySetCookie } from 'cookie';
import statuses from 'statuses';

interface CookieOptions {
  domain?: string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: 'strict' | 'lax' | 'none';
  secure?: boolean;
}

interface ResCookie {
  get: (key: string) => string | string[] | undefined;
  set: (key: string, value: string, options?: CookieOptions) => void;
  append: (key: string, value: string, options?: CookieOptions) => void;
  // biome-ignore lint/suspicious/noExplicitAny: Index signature requires any for dynamic cookie access
  [key: string]: any;
}

export interface ResProps {
  // status related
  status: number;
  message: string;
  statusText: string; // alias for message

  // headers related
  headers: Headers;
  headersObject: Record<string, string>;
  type: string;

  // cookie related
  cookie: ResCookie;
  cookies: string[];

  // body related
  // biome-ignore lint/suspicious/noExplicitAny: Body can be any type
  body: any;
  bodyString: string;
}

export type Res = (() => Response) & ResProps;

const aliases: Record<string, string> = {
  statusText: 'message',
};

interface Validators {
  [key: string]: (value: unknown) => void;
}

const validateArgument: Validators = {
  status(value) {
    if (!Number.isInteger(value) || (value as number) < 100 || (value as number) > 599) {
      throw new Error('invalid status code');
    }
  },
  message(value) {
    if (typeof value !== 'string') {
      throw new Error('invalid status message');
    }
  },
  headers(value) {
    if (
      typeof value !== 'object' ||
      value === null ||
      Object.values(value).some((v) => !['number', 'string'].includes(typeof v))
    ) {
      throw new Error('invalid headers');
    }
  },
  type(value) {
    if (value !== undefined && typeof value !== 'string') {
      throw new Error('invalid type');
    }
  },
  all(value) {
    Object.entries(value as Record<string, unknown>).forEach(([key, val]) => {
      if (validateArgument[key]) {
        validateArgument[key](val);
      } else {
        console.warn(`${key} validator not found`);
      }
    });
  },
};

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
function checkBodyType(value: unknown) {
  return typeof value === 'object'
    ? ['[object Array]', '[object Object]'].includes(Object.prototype.toString.call(value))
      ? 'application/json'
      : value instanceof FormData
        ? 'multipart/form-data'
        : value instanceof URLSearchParams
          ? 'application/x-www-form-urlencoded'
          : value instanceof Blob
            ? value.type || 'application/octet-stream'
            : value instanceof ArrayBuffer ||
                (typeof Buffer !== 'undefined' && Buffer.isBuffer(value))
              ? 'application/octet-stream'
              : undefined
    : typeof value === 'string' && /<html|<!DOCTYPE HTML/i.test(value)
      ? 'text/html'
      : typeof value === 'string' && /^\s*<\?xml/.test(value)
        ? 'application/xml'
        : ['boolean', 'number', 'string'].includes(typeof value)
          ? 'text/plain'
          : undefined;
}

function getCookiesValue(cookies: string[], key: string) {
  const cookieValue = cookies.map((c) => c.split(';')[0].split('=')).filter((c) => c[0] === key);
  return cookieValue.length === 0
    ? undefined
    : cookieValue.length === 1
      ? cookieValue[0][1]
      : cookieValue.map((c) => c[1]);
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: frozen legacy debt, see docs.local size budget
function createResponse({
  status = 400,
  message = `${statuses(400)}`,
  headers = {},
  type,
  body,
}: {
  status?: number;
  message?: string;
  headers?: Headers | Record<string, string>;
  type?: string;
  // biome-ignore lint/suspicious/noExplicitAny: Body can be any type
  body?: any;
} = {}): Res {
  validateArgument.all({
    status,
    message,
    headers,
    type,
  });

  headers = headers instanceof Headers ? headers : new Headers(headers);

  if (type) {
    headers.set('Content-Type', type);
  }

  let headerProxy: unknown;
  let cookieProxy: unknown;

  return new Proxy(() => {}, {
    // biome-ignore lint/suspicious/noExplicitAny: Proxy target requires any for dynamic property access
    get(target: any, property) {
      if (typeof property === 'string') {
        property = aliases[property] || property;
      }

      switch (property) {
        case 'status': {
          return (target.status ??= status);
        }
        case 'message': {
          return (target.message ??= message);
        }
        case 'header': {
          return (headerProxy ??= new Proxy(
            {},
            {
              get(_, key) {
                return (target.headers ??= headers).get(key);
              },
              set(_, key, value) {
                (target.headers ??= headers).set(key, value);
                return true;
              },
            },
          ));
        }
        case 'headers': {
          return (target.headers ??= headers);
        }
        case 'headersObject': {
          return Object.fromEntries((target.headers ??= headers));
        }
        case 'type': {
          return (target.headers ??= headers).get('Content-Type');
        }
        case 'cookie': {
          return (cookieProxy ??= new Proxy(
            {},
            {
              get(_, key) {
                const cookies = (target.headers ??= headers).getSetCookie();

                switch (key) {
                  case 'get': {
                    return (k: string) => getCookiesValue(cookies, k);
                  }
                  case 'set': {
                    return (k: string, v: string, o?: CookieOptions) => {
                      (target.headers ??= headers).set(
                        'Set-Cookie',
                        stringifySetCookie({ name: k, value: v, ...o }),
                      );
                    };
                  }
                  case 'append': {
                    return (k: string, v: string, o?: CookieOptions) => {
                      (target.headers ??= headers).append(
                        'Set-Cookie',
                        stringifySetCookie({ name: k, value: v, ...o }),
                      );
                    };
                  }
                  default: {
                    return getCookiesValue(cookies, key as string);
                  }
                }
              },
              set(_, key: string, value: string) {
                (target.headers ??= headers).append(
                  'Set-Cookie',
                  stringifySetCookie({ name: key, value }),
                );
                return true;
              },
            },
          ));
        }
        case 'cookies': {
          return (target.headers ??= headers).getSetCookie();
        }
        case 'body': {
          return target.originalBody || target.body || body;
        }
        case 'bodyString': {
          return target.body;
        }
        default: {
          return target[property];
        }
      }
    },

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: frozen legacy debt, see docs.local size budget
    set(target, property, value) {
      if (typeof property === 'string') {
        property = aliases[property] || property;
      }

      switch (property) {
        case 'status': {
          validateArgument.status(value);
          if (!target.message || target.message === statuses(target.status || status)) {
            // check if the message is unset or default, then update it.
            target.message = statuses(value);
          }
          if (statuses.empty[value] && target.body !== undefined) {
            // check if the status code for empty body, then warning.
            console.warn('body not allowed for this status code');
            // target.body = undefined;
          }
          target.status = value;
          break;
        }
        case 'message': {
          validateArgument.message(value);
          target.message = value;
          break;
        }
        case 'headers': {
          validateArgument.headers(value);
          target.headers = value instanceof Headers ? value : new Headers(value);
          break;
        }
        case 'type': {
          validateArgument.type(value);
          (target.headers ??= headers).set('Content-Type', value);
          break;
        }
        case 'body': {
          if (statuses.empty[target.status || status]) {
            console.warn('body not allowed for this status code');
          }

          type = checkBodyType(value);

          // Content-Type, once set (by body or explicitly), locks the body type.
          // Reassigning body to a different type is a programming error and throws.
          const currentType = (target.headers ??= headers).get('Content-Type');
          if (currentType !== null && type !== currentType) {
            throw new Error(
              `body type "${type ?? 'unknown'}" does not match response Content-Type "${currentType}"`,
            );
          }

          target.status ??= 200;
          target.message ??= statuses(200);

          if (currentType === null) {
            target.headers.set('Content-Type', type);
          }

          if (type === 'application/json') {
            target.originalBody = value;
            target.body = JSON.stringify(value);

            break;
          }
          target.body = value;
          break;
        }
        default: {
          throw new Error('invalid response property');
        }
      }
      return value;
    },

    // biome-ignore lint/suspicious/noExplicitAny: Proxy target requires any for dynamic property access
    apply(target: any): Response {
      return new Response(target.body, {
        status: target.status || status,
        statusText: target.message || message,
        headers: target.headers || headers,
      });
    },
  }) as Res;
}

export default createResponse;

export { createResponse };
