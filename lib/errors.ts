interface HttpErrorOptions {
  expose?: boolean;
  details?: unknown;
}

class HttpError extends Error {
  readonly status: number;
  readonly expose: boolean;
  readonly details?: unknown;

  constructor(status: number, message?: string, options: HttpErrorOptions = {}) {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new TypeError('status must be an integer between 100 and 599');
    }

    super(message ?? `HTTP Error ${status}`);

    this.name = 'HttpError';
    this.status = status;
    this.expose = options.expose ?? status < 500;
    this.details = options.details;
  }
}

export default HttpError;

export { HttpError };
