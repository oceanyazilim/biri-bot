const dateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const dateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/** 25 Oct 2026 */
export function formatDate(date: Date): string {
  return dateFormatter.format(date);
}

/** 25 Oct 2026, 14:03:12 UTC */
export function formatDateTime(date: Date): string {
  return `${dateTimeFormatter.format(date)} UTC`;
}

/** Discord dynamic timestamp, rendered in each viewer's local time. */
export function discordTimestamp(date: Date, style: 'f' | 'F' | 'R' | 'T' | 'd' = 'f'): string {
  return `<t:${Math.floor(date.getTime() / 1000)}:${style}>`;
}

export function userMention(id: string | null | undefined): string {
  return id ? `<@${id}>` : '*Unknown*';
}

/** `<@id> \`tag\` (\`id\`)` — stays readable in logs even when the mention cannot be resolved. */
export function userLabel(id: string, tag?: string | null): string {
  return `<@${id}>${tag ? ` \`${tag}\`` : ''} (\`${id}\`)`;
}

export function channelMention(id: string): string {
  return `<#${id}>`;
}

export function roleMention(id: string): string {
  return `<@&${id}>`;
}

const plural = (value: number, unit: string) => `${value} ${unit}${value === 1 ? '' : 's'}`;

export function formatDuration(seconds: number): string {
  if (seconds < 60) return plural(seconds, 'second');
  if (seconds < 3600) {
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest === 0 ? plural(minutes, 'minute') : `${plural(minutes, 'minute')} ${plural(rest, 'second')}`;
  }
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return minutes === 0 ? plural(hours, 'hour') : `${plural(hours, 'hour')} ${plural(minutes, 'minute')}`;
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  return hours === 0 ? plural(days, 'day') : `${plural(days, 'day')} ${plural(hours, 'hour')}`;
}

/**
 * Parses durations such as `10m`, `1h30m`, `2d`, `45s`, `1w`. Returns seconds,
 * or null when the input is not a valid duration.
 */
export function parseDuration(input: string): number | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, '');
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text) * 60; // bare number = minutes
  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800 };
  let total = 0;
  let consumed = 0;
  for (const match of text.matchAll(/(\d+)([smhdw])/g)) {
    total += Number(match[1]) * (units[match[2] ?? 's'] ?? 1);
    consumed += match[0].length;
  }
  return consumed === text.length && total > 0 ? total : null;
}

/** Truncates text to fit embed field limits. */
export function clip(text: string, max = 1024): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function yesNo(value: boolean): string {
  return value ? 'Yes' : 'No';
}

export function onOff(value: boolean): string {
  return value ? 'Enabled' : 'Disabled';
}

export function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Escapes Discord markdown so user supplied text renders literally. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_`~|>#\-[\]()])/g, '\\$1');
}
