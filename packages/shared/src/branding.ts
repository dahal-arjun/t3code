// forge: every user-visible name, id, scheme, and URL. T3's MIT license covers the code,
// not the brand (TRADEMARK.md). Internal ids (`@t3tools/*`, `T3CODE_*`, state dirs) stay
// to keep upstream merges cheap. Constants only: the launcher imports this via type stripping.

export const PRODUCT_NAME = "Forge";

export const PRODUCT_ATTRIBUTION = "Based on the Forge source code (MIT).";

export const PRODUCT_DESCRIPTION =
  "Forge is a desktop app for coding agents. Review code changes and run commands in your projects with the models your organization allows.";

export type ProductStageLabel = "Dev" | "Nightly" | "Beta";

export function productDisplayName(stage: ProductStageLabel): string {
  return `${PRODUCT_NAME} (${stage})`;
}

export const DESKTOP_APP_ID = "com.forge.ancodalabs";

export function developmentDesktopAppId(checkoutSuffix: string): string {
  return `${DESKTOP_APP_ID}.dev.${checkoutSuffix || "local"}`;
}

export const LINUX_WM_CLASS = "com.forge.Forge";
export const LINUX_EXECUTABLE_NAME = "forge";
export const ARTIFACT_NAME_STEM = "Forge";

// `forge://app/` serves the UI, `forge://auth/*` is the OAuth namespace (spec D3).
// Dev uses its own scheme so it never steals links from an installed Forge.
export const PRODUCTION_URL_SCHEME = "forge";
export const DEVELOPMENT_URL_SCHEME = "forge-dev";

// Parsers also accept `t3code*` because the mobile apps are not rebranded yet.
export const APP_LINK_PROTOCOL = /^(?:forge|t3code)(?:-[a-z]+)?:$/;

export function desktopUrlScheme(isDevelopment: boolean): string {
  return isDevelopment ? DEVELOPMENT_URL_SCHEME : PRODUCTION_URL_SCHEME;
}

// The backend allows exactly this string in every build, so it ignores the dev scheme.
export const AUTH_CALLBACK_URL = `${PRODUCTION_URL_SCHEME}://auth/callback`;

export const DEFAULT_FORGE_API_URL = "http://localhost:5050";
export const DEFAULT_FORGE_WEB_URL = "http://localhost:5173";
