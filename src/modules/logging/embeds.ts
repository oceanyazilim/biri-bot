import { EmbedBuilder } from 'discord.js';
import { BOT_NAME, COLORS } from '../../config/constants';

/**
 * Centralised embed design system. Every Ocean module builds its embeds from
 * these helpers, so colours, footer and branding stay consistent.
 */
interface Branding {
  /** HTTPS URL of the official Ocean logo. Logo fields are omitted when unset. */
  logoUrl: string | null;
}

const branding: Branding = { logoUrl: null };

export function setBranding(next: Partial<Branding>): void {
  if (next.logoUrl !== undefined) branding.logoUrl = next.logoUrl && /^https:\/\//i.test(next.logoUrl) ? next.logoUrl : null;
}

export function brandLogo(): string | null {
  return branding.logoUrl;
}

/** Footer used by default on every embed: `Ocean`, or `Ocean — <section>`. */
export function brandFooter(section?: string): { text: string; iconURL?: string } {
  const text = section ? `${BOT_NAME} — ${section}` : BOT_NAME;
  return branding.logoUrl ? { text, iconURL: branding.logoUrl } : { text };
}

export function brandEmbed(color: number = COLORS.primary, section?: string): EmbedBuilder {
  return new EmbedBuilder().setColor(color).setFooter(brandFooter(section)).setTimestamp(new Date());
}

export function successEmbed(description: string, title = 'Done'): EmbedBuilder {
  return brandEmbed(COLORS.success).setTitle(title).setDescription(description);
}

export function errorEmbed(description: string, title = 'Action Failed'): EmbedBuilder {
  return brandEmbed(COLORS.critical).setTitle(title).setDescription(description);
}

export function warningEmbed(description: string, title = 'Warning'): EmbedBuilder {
  return brandEmbed(COLORS.warning).setTitle(title).setDescription(description);
}

export function infoEmbed(description: string, title?: string): EmbedBuilder {
  const embed = brandEmbed(COLORS.primary).setDescription(description);
  return title ? embed.setTitle(title) : embed;
}

export function accessDeniedEmbed(description = 'You do not have permission to perform this action.'): EmbedBuilder {
  return errorEmbed(description, 'Access Denied');
}

/** Parses `#RRGGBB` / `RRGGBB` into a number; returns null for anything else. */
export function parseHexColor(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^#?([0-9a-f]{6})$/i.exec(value.trim());
  return match?.[1] ? Number.parseInt(match[1], 16) : null;
}

export function formatHexColor(color: number): string {
  return `#${color.toString(16).padStart(6, '0').toUpperCase()}`;
}
