export type BrandingConfig = { branding?: { name?: string; logo?: string; icon?: string } };

const DEFAULT_PLATFORM_NAME = "Mage";

export function platformName(config?: BrandingConfig): string {
  return config?.branding?.name?.trim() || DEFAULT_PLATFORM_NAME;
}

export function oauthClientName(config?: BrandingConfig): string {
  return `${platformName(config)} MCP`;
}
