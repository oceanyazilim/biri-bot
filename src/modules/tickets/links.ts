/**
 * Demo link detection. URLs are only parsed and classified as text: Ocean never
 * downloads, opens or executes anything an artist submits.
 */

export type DemoPlatform = 'SoundCloud' | 'Google Drive' | 'Dropbox' | 'YouTube' | 'Spotify' | 'Apple Music' | 'Bandcamp' | 'WeTransfer' | 'Other';

const PLATFORM_HOSTS: Array<[DemoPlatform, RegExp]> = [
  ['SoundCloud', /(^|\.)soundcloud\.com$|(^|\.)on\.soundcloud\.com$/],
  ['Google Drive', /(^|\.)drive\.google\.com$|(^|\.)docs\.google\.com$/],
  ['Dropbox', /(^|\.)dropbox\.com$|(^|\.)db\.tt$/],
  ['YouTube', /(^|\.)youtube\.com$|(^|\.)youtu\.be$/],
  ['Spotify', /(^|\.)spotify\.com$|(^|\.)spotify\.link$/],
  ['Apple Music', /(^|\.)music\.apple\.com$/],
  ['Bandcamp', /(^|\.)bandcamp\.com$/],
  ['WeTransfer', /(^|\.)wetransfer\.com$|(^|\.)we\.tl$/],
];

const URL_PATTERN = /https:\/\/[^\s<>"'`|]+/gi;

/** Returns the URL when it is a well-formed public HTTPS link, otherwise null. */
export function validateHttpsUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host.endsWith('.local') || host === 'localhost') return null;
  // Raw IP addresses are not accepted as demo links.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return null;
  return url;
}

export function classifyUrl(url: URL): DemoPlatform {
  const host = url.hostname.toLowerCase();
  for (const [platform, pattern] of PLATFORM_HOSTS) if (pattern.test(host)) return platform;
  return 'Other';
}

/** Extracts unique, valid HTTPS links from a message (trailing punctuation removed). */
export function extractLinks(content: string, max = 10): string[] {
  const found: string[] = [];
  for (const match of content.matchAll(URL_PATTERN)) {
    const cleaned = match[0].replace(/[).,;:!?\]]+$/, '');
    const url = validateHttpsUrl(cleaned);
    if (!url) continue;
    const normalized = url.toString();
    if (!found.includes(normalized)) found.push(normalized);
    if (found.length >= max) break;
  }
  return found;
}

const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.flac', '.aiff', '.aif', '.m4a', '.ogg', '.aac', '.opus'];

export function isAudioAttachment(name: string, contentType?: string | null): boolean {
  if (contentType?.startsWith('audio/')) return true;
  const lower = name.toLowerCase();
  return AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Merges new links into the stored newline separated list, keeping at most `max`. */
export function mergeLinks(stored: string, incoming: string[], max = 10): string {
  const links = stored ? stored.split('\n').filter(Boolean) : [];
  for (const link of incoming) if (!links.includes(link)) links.push(link);
  return links.slice(0, max).join('\n');
}

export function describeLink(link: string): string {
  const url = validateHttpsUrl(link);
  return url ? `${classifyUrl(url)}: ${link}` : link;
}
