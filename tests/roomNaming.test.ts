import { describe, expect, it } from 'vitest';
import { DISCORD_CHANNEL_NAME_MAX } from '../src/config/constants';
import { buildRoomName, sanitizeName, validateCustomRoomName } from '../src/modules/tempVoice/roomNaming';

describe('room naming', () => {
  it.each([
    ['Alex', "Alex's Channel"],
    ['Mia', "Mia's Channel"],
    ['James', "James' Channel"],
    ['CHRIS', "CHRIS' Channel"],
    ['Ali 🔥', "Ali 🔥's Channel"],
  ])('%s → %s', (name, expected) => {
    expect(buildRoomName(name)).toBe(expected);
  });

  it('follows a custom template', () => {
    expect(buildRoomName('James', "{username}'s Studio")).toBe("James' Studio");
    expect(buildRoomName('James', 'Studio of {username}')).toBe('Studio of James');
    expect(buildRoomName('Alex', 'Lounge')).toBe('Lounge');
  });

  it('respects the Discord name limit without splitting emoji', () => {
    const name = buildRoomName('😀'.repeat(150));
    expect(Array.from(name).length).toBeLessThanOrEqual(DISCORD_CHANNEL_NAME_MAX);
    expect(name).toMatch(/'s Channel$/);
    expect(name).not.toMatch(/\uD83D$/);
    expect(Array.from(buildRoomName('s'.repeat(150))).length).toBeLessThanOrEqual(DISCORD_CHANNEL_NAME_MAX);
  });

  it('sanitizes control characters and whitespace', () => {
    expect(sanitizeName('  Al\nex\t ander  ')).toBe('Al ex ander');
    expect(buildRoomName('   ')).toBe("Member's Channel");
  });

  it('validates custom names', () => {
    expect(validateCustomRoomName('Studio Session')).toEqual({ ok: true, name: 'Studio Session' });
    expect(validateCustomRoomName('   ')).toEqual({ ok: false, reason: 'The channel name cannot be empty.' });
    expect(validateCustomRoomName('join discord.gg/abc').ok).toBe(false);
    expect(validateCustomRoomName('a'.repeat(120)).ok).toBe(false);
    expect(validateCustomRoomName('a'.repeat(DISCORD_CHANNEL_NAME_MAX)).ok).toBe(true);
  });
});
