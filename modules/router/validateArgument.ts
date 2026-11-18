import http from 'node:http';

// `ALL` is a router sentinel (matches every method), not an HTTP method, but it is a valid route
// key and must not warn.
const validMethods = new Set([...http.METHODS, 'ALL']);

interface Validators {
  [key: string]: (value: unknown) => void;
}

const validateArgument: Validators = {
  method(value) {
    if (typeof value !== 'string' || !value.match(/^[A-Z-]+$/)) {
      throw new TypeError('method must be an uppercase string, like "GET" or "POST"');
    }
    if (!validMethods.has(value)) {
      console.warn(`method "${value}" is not a valid HTTP method`);
    }
  },
  status(value) {
    if (typeof value !== 'number' || value < 100 || value > 599) {
      throw new TypeError('status must be a number between 100 and 599');
    }
  },
  // path(value) {
  //   if (typeof value !== 'string' || !value.match(/^[\w*-./:]*$/)) {
  //     throw new TypeError('path must be a string, like "/api/resources/:id"');
  //   }
  // },
  routePath(value) {
    if (typeof value !== 'string' || !value.match(/^[A-Z-]+:\/[\w*-./:]*$/)) {
      throw new TypeError('routePath must be a string, like "GET:/api/resources/:id"');
    }
  },
  segment(value) {
    if (typeof value !== 'string' || !value.match(/^(?:\*|:?[\w-.]+)$/)) {
      throw new TypeError('segment must be a string, like "resources" or ":id"');
    }
  },
  steps(value) {
    if (!Array.isArray(value) || value.some((step) => typeof step !== 'function')) {
      throw new TypeError('steps must be an array of functions');
    }
  },
  prefix(value) {
    if (typeof value !== 'string' || !value.match(/^[\w-./:]*$/)) {
      throw new TypeError('prefix must be a string, like "/api"');
    }
  },
  methodSteps(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TypeError('methodSteps must be an object');
    }
    Object.entries(value).forEach(([key, val]) => {
      validateArgument.method(key);
      validateArgument.steps(val);
    });
  },

  statusSteps(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new TypeError('statusSteps must be an object');
    }
    Object.entries(value).forEach(([key, val]) => {
      const status = Number(key);

      if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw new TypeError('statusSteps keys must be status codes between 100 and 599');
      }

      validateArgument.steps(val);
    });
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

export default validateArgument;
