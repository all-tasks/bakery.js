import Bakery from '#lib';

export default Bakery;

export { Bakery, errorBoundary, HttpError, jsonErrorHandler } from '#lib';
export type {
  BakeryOptions,
  BodyType,
  Context,
  Cookies,
  ErrorHandler,
  ProvideHandle,
  Req,
  Res,
  RouteView,
  Step,
} from '#lib/types';
export * from '#modules';
