import { announcementHandler } from '../commands/admin/announcement';
import { rulesModalHandler } from '../commands/admin/rules';
import { giveawayHandler } from '../commands/community/giveaway';
import type { ComponentHandler } from '../types/command';
import { confirmHandler } from './confirm';
import { entryRequestHandler } from './entryRequest';
import { guardModeHandler } from './guardMode';
import { guardRestoreHandler } from './guardRestore';
import { roomHubHandler } from './roomHub';
import { roomPanelHandler } from './roomPanel';
import { settingsHandler } from './settingsPanel';
import { setupWizardHandler } from './setupWizard';
import { reviewHandler, ticketHandler } from './tickets';

export const ALL_COMPONENTS: ComponentHandler[] = [
  roomPanelHandler,
  roomHubHandler,
  entryRequestHandler,
  guardRestoreHandler,
  guardModeHandler,
  ticketHandler,
  reviewHandler,
  setupWizardHandler,
  settingsHandler,
  giveawayHandler,
  announcementHandler,
  rulesModalHandler,
  confirmHandler,
];

export function buildComponentMap(handlers: ComponentHandler[] = ALL_COMPONENTS): Map<string, ComponentHandler> {
  return new Map(handlers.map((handler) => [handler.prefix, handler]));
}
