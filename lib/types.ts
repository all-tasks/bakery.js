import type { ServeOptions } from 'bun';

import type { Route } from '#modules/router';

import type { BodyType, Req } from './request';
import type { Res } from './response';

export type { BodyType, Req, Res };

export interface Cookies {
  [key: string]: string;
}

export type BakeryOptions = Partial<ServeOptions>;

export interface Context {
  req: Request;
  request: Req;
  response: Res;
  route?: Route;
  steps: {
    readonly length: number;
    readonly value: Step[];
    readonly index: number;
    readonly current: Step;
    insertStep: (...steps: Step[]) => void;
    insert: (...steps: Step[]) => void;
    after: (...steps: Step[]) => void;
    nextStep: () => Promise<void>;
    next: () => Promise<void>;
  };
  throw: (error: Error) => never;
  next: () => Promise<void>;
}

export type Step = (context: Context) => Promise<void> | void;

export type ErrorHandler = Record<string, never>;
