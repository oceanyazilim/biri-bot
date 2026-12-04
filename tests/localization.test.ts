import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ApplicationCommandOptionType, type APIApplicationCommandOption, type GuildMember } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { ALL_COMMANDS, buildCommandMap } from '../src/commands';
import { helpSections } from '../src/commands/general/help';
import { ALL_COMPONENTS } from '../src/components';
import type { App } from '../src/core/App';
import { buildTicketPanel, buildTicketWelcome } from '../src/modules/tickets/views';
import { defaultSettings } from '../src/modules/settings/schema';
import { asDiscord } from './fakes/discord';
import { createOceanHarness, withStaffRoles } from './fakes/oceanHarness';

const TURKISH = /[çğıöşüÇĞİÖŞÜ]/;
/** Legacy Biri names kept only so old channels can be recognised and migrated. */
const LEGACY_LINE = /biri|BİRİ|Oda Oluştur|oda-paneli|LEGACY|\.yargı|şüpheli/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('English localization and Ocean branding', () => {
  const files = sourceFiles(join(__dirname, '..', 'src'));

  it('contains no Turkish text outside legacy migration identifiers', () => {
    const offending = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .map((line, index) => ({ file, line: index + 1, text: line }))
        .filter(({ text }) => TURKISH.test(text) && !LEGACY_LINE.test(text)),
    );
    expect(offending).toEqual([]);
  });

  it('mentions Biri only in comments about the migration', () => {
    const offending = files.flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => /\bBiri\b/.test(line) && !/^\s*(\/\/|\*|\/\*\*)/.test(line)),
    );
    expect(offending).toEqual([]);
  });

  it('uses the white accent and Ocean footer on core panels', () => {
    const settings = defaultSettings();
    const panel = buildTicketPanel(settings).embeds[0]!.toJSON();
    expect(panel.color).toBe(0xffffff);
    expect(panel.title).toBe('Send New Demo');
    expect(panel.footer?.text).toBe('Ocean — Demo Submissions');
    const ticket = { id: 't', ownerId: '1', number: 1 } as never;
    const welcome = buildTicketWelcome(settings, ticket);
    expect(welcome.content).toBe('<@1> Welcome');
    expect(welcome.embeds[0]!.toJSON().title).toBe('Demo Submission');
  });
});

describe('slash command definitions', () => {
  const payloads = ALL_COMMANDS.map((command) => command.data.toJSON());

  it('stays within Discord limits with English descriptions', () => {
    expect(payloads.length).toBeLessThanOrEqual(100);
    expect(() => buildCommandMap()).not.toThrow();
    const check = (name: string, description: string) => {
      expect(name).toMatch(/^[-_a-z0-9]{1,32}$/);
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(100);
      expect(TURKISH.test(description)).toBe(false);
    };
    const visit = (options: readonly APIApplicationCommandOption[] = []) => {
      expect(options.length).toBeLessThanOrEqual(25);
      for (const option of options) {
        check(option.name, option.description);
        if ('choices' in option && option.choices) for (const choice of option.choices) expect(choice.name.length).toBeLessThanOrEqual(100);
        if (option.type === ApplicationCommandOptionType.Subcommand || option.type === ApplicationCommandOptionType.SubcommandGroup) visit(option.options);
      }
    };
    for (const payload of payloads) {
      check(payload.name, payload.description);
      visit(payload.options);
    }
  });

  it('provides every command required by the specification', () => {
    const names = new Set(payloads.map((p) => p.name));
    for (const name of [
      'auto-setup', 'setup', 'settings', 'help', 'ping', 'about', 'status', 'ticket', 'add', 'remove', 'close', 'voice', 'guard',
      'ban', 'unban', 'kick', 'timeout', 'untimeout', 'warn', 'warnings', 'clear', 'slowmode', 'lock', 'unlock',
      'userinfo', 'serverinfo', 'roleinfo', 'channelinfo', 'rules', 'announcement', 'giveaway', 'playlist',
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    const subs = (name: string) =>
      (payloads.find((p) => p.name === name)?.options ?? []).flatMap((o) =>
        o.type === ApplicationCommandOptionType.SubcommandGroup ? (o.options ?? []).map((s) => `${o.name} ${s.name}`) : [o.name],
      );
    expect(subs('ticket')).toEqual(expect.arrayContaining(['add', 'remove', 'close', 'reopen', 'rename', 'claim', 'unclaim', 'transfer', 'priority', 'status', 'info', 'transcript', 'note', 'list', 'panel', 'settings']));
    expect(subs('voice')).toEqual(expect.arrayContaining(['lock', 'unlock', 'hide', 'show', 'rename', 'limit', 'permit', 'reject', 'kick', 'transfer', 'claim', 'info']));
    expect(subs('guard')).toEqual(expect.arrayContaining(['enable', 'disable', 'status', 'logs', 'whitelist add', 'settings mode']));
    expect(subs('setup')).toEqual(['status', 'repair', 'preview', 'module', 'sync', 'export', 'import']);
    expect(subs('rules')).toEqual(['publish', 'edit', 'preview', 'reset', 'sync', 'settings']);
    expect(subs('giveaway')).toEqual(['create', 'end', 'cancel', 'reroll', 'list']);
    expect(subs('playlist')).toEqual(['add', 'remove', 'list', 'panel']);
  });

  it('routes every component prefix exactly once', () => {
    const prefixes = ALL_COMPONENTS.map((handler) => handler.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });
});

describe('/help visibility', () => {
  it('hides administrative commands from ordinary members', async () => {
    const h = createOceanHarness();
    const staff = await withStaffRoles(h);
    const app = asDiscord<App>({ commands: buildCommandMap(), access: h.access, tickets: h.tickets, resources: h.resources });
    const member = h.guild.addMember({ name: 'Fan' });
    const memberHelp = (await helpSections(app, asDiscord<GuildMember>(member))).map((section) => section.name);
    expect(memberHelp).toEqual(expect.arrayContaining(['General', 'Tickets', 'Voice Channels', 'Playlists']));
    expect(memberHelp).not.toEqual(expect.arrayContaining(['Administration']));
    expect(memberHelp).not.toContain('Auto Guard');
    expect(memberHelp).not.toContain('Demo Submissions');
    const memberText = (await helpSections(app, asDiscord<GuildMember>(member))).map((s) => s.value).join('\n');
    expect(memberText).not.toContain('/ban');
    expect(memberText).not.toContain('/auto-setup');

    const reviewerHelp = (await helpSections(app, asDiscord<GuildMember>(staff.reviewer))).map((section) => section.name);
    expect(reviewerHelp).toContain('Demo Submissions');

    const owner = h.guild.members.cache.get(h.guild.ownerId)!;
    const ownerHelp = (await helpSections(app, asDiscord<GuildMember>(owner))).map((section) => section.name);
    expect(ownerHelp).toEqual(expect.arrayContaining(['Administration', 'Auto Guard', 'Moderation', 'Giveaways']));
  });
});
