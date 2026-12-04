import type { SlashCommand } from '../types/command';
import announcement from './admin/announcement';
import autoSetup from './admin/auto-setup';
import rules from './admin/rules';
import settings from './admin/settings';
import setup from './admin/setup';
import giveaway from './community/giveaway';
import playlist from './community/playlist';
import { aboutCommand, pingCommand, statusCommand } from './general/general';
import help from './general/help';
import guard from './guard/guard';
import {
  channelLockCommand,
  channelUnlockCommand,
  clearCommand,
  slowmodeCommand,
  timeoutCommand,
  untimeoutCommand,
  warnCommand,
  warningsCommand,
} from './moderation/actions';
import ban from './moderation/ban';
import { channelInfoCommand, roleInfoCommand, serverInfoCommand, userInfoCommand } from './moderation/info';
import kick from './moderation/kick';
import nuke from './moderation/nuke';
import unban from './moderation/unban';
import { addCommand, closeCommand, removeCommand } from './tickets/shortcuts';
import ticket from './tickets/ticket';
import voice from './voice/voice';

export const ALL_COMMANDS: SlashCommand[] = [
  // General
  help,
  pingCommand,
  aboutCommand,
  statusCommand,
  // Tickets
  ticket,
  addCommand,
  removeCommand,
  closeCommand,
  // Voice
  voice,
  // Moderation
  ban,
  unban,
  kick,
  timeoutCommand,
  untimeoutCommand,
  warnCommand,
  warningsCommand,
  clearCommand,
  slowmodeCommand,
  channelLockCommand,
  channelUnlockCommand,
  nuke,
  userInfoCommand,
  serverInfoCommand,
  roleInfoCommand,
  channelInfoCommand,
  // Auto Guard
  guard,
  // Administration
  autoSetup,
  setup,
  settings,
  rules,
  announcement,
  // Community
  giveaway,
  playlist,
];

export function buildCommandMap(commands: SlashCommand[] = ALL_COMMANDS): Map<string, SlashCommand> {
  const map = new Map<string, SlashCommand>();
  for (const command of commands) {
    if (map.has(command.data.name)) throw new Error(`Duplicate command name: ${command.data.name}`);
    map.set(command.data.name, command);
  }
  return map;
}

export function commandPayloads(commands: SlashCommand[] = ALL_COMMANDS) {
  return commands.map((command) => command.data.toJSON());
}
