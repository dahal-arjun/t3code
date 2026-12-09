// forge: adapter-side re-export of the shared token source (spec WP3 SS5.5).

export {
  AuthRequiredError,
  makeTokenSource,
} from "../shared/tokenSource.js";
export type {
  AuthMethodDescriptor,
  TokenAndTenant,
  TokenSource,
} from "../shared/tokenSource.js";
