import type { CaseCreate, CaseRepository, ModerationCase } from '../../database/repositories/oceanTypes';
import type { Logger } from '../../utils/logger';

export const CASE_ACTION_LABELS: Record<string, string> = {
  BAN: 'Ban',
  UNBAN: 'Unban',
  KICK: 'Kick',
  TIMEOUT: 'Timeout',
  UNTIMEOUT: 'Timeout Removed',
  WARN: 'Warning',
  CLEAR: 'Messages Cleared',
  SLOWMODE: 'Slowmode',
  LOCK: 'Channel Locked',
  UNLOCK: 'Channel Unlocked',
  NUKE: 'Channel Reset',
  PERMABAN: 'Permanent Ban',
  UNPERMABAN: 'Permanent Ban Lifted',
};

/** Persistent, numbered moderation cases (Case #1, #2 … per server). */
export class CaseService {
  constructor(
    private readonly repo: CaseRepository,
    private readonly logger: Logger,
  ) {}

  /** Never throws: a failed case write must not undo a moderation action that already happened. */
  async record(input: CaseCreate): Promise<ModerationCase | null> {
    try {
      return await this.repo.create(input);
    } catch (error) {
      this.logger.error({ err: error, guildId: input.guildId, action: input.action }, 'Moderation case could not be stored');
      return null;
    }
  }

  warnings(guildId: string, targetId: string): Promise<ModerationCase[]> {
    return this.repo.listForTarget(guildId, targetId, { action: 'WARN', activeOnly: true, limit: 25 });
  }

  history(guildId: string, targetId: string, limit = 15): Promise<ModerationCase[]> {
    return this.repo.listForTarget(guildId, targetId, { limit });
  }

  get(guildId: string, caseNumber: number) {
    return this.repo.get(guildId, caseNumber);
  }

  clearWarning(guildId: string, caseNumber: number) {
    return this.repo.deactivate(guildId, caseNumber);
  }
}
