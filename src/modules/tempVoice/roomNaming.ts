import { DEFAULT_ROOM_NAME_TEMPLATE, DISCORD_CHANNEL_NAME_MAX, TEMP_VOICE_ROOM_PREFIX } from '../../config/constants';

const USERNAME_TOKEN = '{username}';
const POSSESSIVE_TOKEN = `${USERNAME_TOKEN}'s`;
const FALLBACK_NAME = 'Member';

/** Removes control characters and collapses whitespace. */
export function sanitizeName(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}]/gu, (char) => (char === '‍' ? char : ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Truncates by code points so emoji and other multi-unit characters are never split. */
export function truncateCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('').trimEnd();
}

/**
 * Builds a room name from the template, e.g. "Alex" → "Alex's Channel".
 * Names ending in s/S get a bare apostrophe ("James' Channel") when the
 * template uses the "{username}'s" possessive. Always within Discord's
 * channel name limit; an empty display name falls back to "Member".
 */
export function buildRoomName(displayName: string, template: string = DEFAULT_ROOM_NAME_TEMPLATE): string {
  const clean = sanitizeName(displayName) || FALLBACK_NAME;
  const prefixLength = Array.from(TEMP_VOICE_ROOM_PREFIX).length;
  if (!template.includes(USERNAME_TOKEN)) {
    return truncateCodePoints(`${TEMP_VOICE_ROOM_PREFIX}${sanitizeName(template) || clean}`, DISCORD_CHANNEL_NAME_MAX);
  }

  const occurrences = template.split(USERNAME_TOKEN).length - 1;
  const fixedLength = prefixLength + Array.from(template.split(USERNAME_TOKEN).join('')).length;
  const room = Math.max(1, Math.floor((DISCORD_CHANNEL_NAME_MAX - fixedLength) / occurrences));
  const name = truncateCodePoints(clean, room);

  let body = template;
  if (/[sS]$/.test(name)) body = body.split(POSSESSIVE_TOKEN).join(`${name}'`);
  body = body.split(USERNAME_TOKEN).join(name);
  return truncateCodePoints(`${TEMP_VOICE_ROOM_PREFIX}${body}`, DISCORD_CHANNEL_NAME_MAX);
}

export type RoomNameValidation = { ok: true; name: string } | { ok: false; reason: string };

/** Validates a user supplied room name for /voice rename and the settings modal. */
export function validateCustomRoomName(raw: string): RoomNameValidation {
  const clean = sanitizeName(raw);
  if (clean.length === 0) return { ok: false, reason: 'The channel name cannot be empty.' };
  if (/(discord\.gg|discord(app)?\.com\/invite)\//i.test(clean)) {
    return { ok: false, reason: 'The channel name cannot contain an invite link.' };
  }
  const withPrefix = TEMP_VOICE_ROOM_PREFIX && !clean.startsWith(TEMP_VOICE_ROOM_PREFIX) ? `${TEMP_VOICE_ROOM_PREFIX}${clean}` : clean;
  if (Array.from(withPrefix).length > DISCORD_CHANNEL_NAME_MAX) {
    return { ok: false, reason: `The channel name can be at most ${DISCORD_CHANNEL_NAME_MAX - Array.from(TEMP_VOICE_ROOM_PREFIX).length} characters.` };
  }
  return { ok: true, name: withPrefix };
}
