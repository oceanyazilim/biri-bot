import type {
  AnySelectMenuInteraction,
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { App } from '../core/App';

export type CommandCategory =
  | 'general'
  | 'tickets'
  | 'demos'
  | 'voice'
  | 'moderation'
  | 'guard'
  | 'admin'
  | 'giveaways'
  | 'playlists';

/**
 * Who may run the command. Used by /help to show only the commands a member can
 * actually execute; every command still validates authorization server-side.
 */
export type CommandAudience = 'everyone' | 'staff' | 'moderator' | 'admin' | 'owner';

export interface SlashCommand {
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  category: CommandCategory;
  audience?: CommandAudience;
  /** Overrides the default per-user cooldown. */
  cooldownMs?: number;
  execute(interaction: ChatInputCommandInteraction<'cached'>, app: App): Promise<void>;
  /** Suggestions for options declared with `setAutocomplete(true)`. */
  autocomplete?(interaction: AutocompleteInteraction<'cached'>, app: App): Promise<void>;
}

export type ComponentInteraction = ButtonInteraction<'cached'> | AnySelectMenuInteraction<'cached'> | ModalSubmitInteraction<'cached'>;

/**
 * Handles buttons, select menus and modals whose custom id starts with
 * `ocean:<prefix>:`. The remaining colon-separated segments are passed as args.
 * Custom ids are stable, so panels keep working across restarts.
 */
export interface ComponentHandler {
  prefix: string;
  handle(interaction: ComponentInteraction, app: App, args: string[]): Promise<void>;
}

export const CUSTOM_ID_NAMESPACE = 'ocean';
/** Panels published by Biri (the previous name) keep working after the upgrade. */
export const LEGACY_CUSTOM_ID_NAMESPACES: readonly string[] = ['biri'];

export function customId(prefix: string, ...args: string[]): string {
  return [CUSTOM_ID_NAMESPACE, prefix, ...args].join(':');
}

export function parseCustomId(value: string): { prefix: string; args: string[] } | null {
  const [namespace, prefix, ...args] = value.split(':');
  if (!namespace || !prefix) return null;
  if (namespace !== CUSTOM_ID_NAMESPACE && !LEGACY_CUSTOM_ID_NAMESPACES.includes(namespace)) return null;
  return { prefix, args };
}
