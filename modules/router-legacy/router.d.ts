import type { Step } from '#lib/types';

export interface Route {
  method: string;
  path: string;
  steps: Step[];
}
