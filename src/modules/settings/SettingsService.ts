import type { GuildResource, ResourceRepository, ResourceType, SettingsRepository } from '../../database/repositories/oceanTypes';
import { KeyedMutex } from '../../utils/async';
import type { Logger } from '../../utils/logger';
import { parseSettings, setPath, validateSettings, type GuildSettingsData, type ModuleKey } from './schema';

export type SettingsChangeListener = (guildId: string, settings: GuildSettingsData, changedPath: string | null) => void;

/**
 * Per-guild configuration. Reads are served from memory; every write goes to the
 * database immediately (no restart or file edit required). Writes for one guild
 * are serialized so concurrent edits never overwrite each other.
 */
export class SettingsService {
  private readonly cache = new Map<string, GuildSettingsData>();
  private readonly mutex = new KeyedMutex();
  private readonly listeners: SettingsChangeListener[] = [];

  constructor(
    private readonly repo: SettingsRepository,
    private readonly logger: Logger,
  ) {}

  onChange(listener: SettingsChangeListener): void {
    this.listeners.push(listener);
  }

  async get(guildId: string): Promise<GuildSettingsData> {
    const cached = this.cache.get(guildId);
    if (cached) return cached;
    let data: GuildSettingsData;
    try {
      const stored = await this.repo.get(guildId);
      data = parseSettings(stored ? (JSON.parse(stored.data) as unknown) : {});
    } catch (error) {
      this.logger.warn({ err: error, guildId }, 'Settings could not be read; using defaults');
      data = parseSettings({});
    }
    this.cache.set(guildId, data);
    return data;
  }

  async isEnabled(guildId: string, module: ModuleKey): Promise<boolean> {
    return (await this.get(guildId)).modules[module];
  }

  /** Applies a mutation, validates the result and persists it. Throws a readable error when invalid. */
  update(guildId: string, mutate: (current: GuildSettingsData) => GuildSettingsData, changedPath: string | null = null): Promise<GuildSettingsData> {
    return this.mutex.run(`settings:${guildId}`, async () => {
      const current = await this.get(guildId);
      const next = mutate(structuredClone(current));
      const validation = validateSettings(next);
      if (!validation.ok) throw new SettingsValidationError(validation.issues);
      await this.repo.save(guildId, JSON.stringify(validation.data));
      this.cache.set(guildId, validation.data);
      for (const listener of this.listeners) {
        try {
          listener(guildId, validation.data, changedPath);
        } catch (error) {
          this.logger.warn({ err: error, guildId }, 'Settings listener failed');
        }
      }
      return validation.data;
    });
  }

  set(guildId: string, path: string, value: unknown): Promise<GuildSettingsData> {
    return this.update(guildId, (current) => setPath(current, path, value), path);
  }

  setModule(guildId: string, module: ModuleKey, enabled: boolean): Promise<GuildSettingsData> {
    return this.set(guildId, `modules.${module}`, enabled);
  }

  /** Replaces the whole document with validated imported settings. */
  replace(guildId: string, data: GuildSettingsData): Promise<GuildSettingsData> {
    return this.update(guildId, () => data, null);
  }

  invalidate(guildId: string): void {
    this.cache.delete(guildId);
  }
}

export class SettingsValidationError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid settings: ${issues.join('; ')}`);
  }
}

/**
 * IDs of every Discord resource Ocean manages (channels, categories, roles,
 * panel messages). Ocean never relies on names: administrators may rename
 * anything and Ocean keeps working.
 */
export class ResourceService {
  private readonly cache = new Map<string, Map<string, GuildResource>>();

  constructor(private readonly repo: ResourceRepository) {}

  private async load(guildId: string): Promise<Map<string, GuildResource>> {
    const cached = this.cache.get(guildId);
    if (cached) return cached;
    const rows = await this.repo.list(guildId);
    const map = new Map(rows.map((row) => [row.key, row]));
    this.cache.set(guildId, map);
    return map;
  }

  async get(guildId: string, key: string): Promise<GuildResource | null> {
    return (await this.load(guildId)).get(key) ?? null;
  }

  async id(guildId: string, key: string): Promise<string | null> {
    return (await this.get(guildId, key))?.discordId ?? null;
  }

  async list(guildId: string): Promise<GuildResource[]> {
    return [...(await this.load(guildId)).values()];
  }

  async set(guildId: string, key: string, type: ResourceType, discordId: string, channelId: string | null = null): Promise<GuildResource> {
    const map = await this.load(guildId);
    const row = await this.repo.set(guildId, key, type, discordId, channelId);
    map.set(key, row);
    return row;
  }

  async remove(guildId: string, key: string): Promise<void> {
    const map = await this.load(guildId);
    map.delete(key);
    await this.repo.remove(guildId, key);
  }

  /** Reverse lookup: which key (if any) points at this Discord ID. */
  async keyOf(guildId: string, discordId: string): Promise<string | null> {
    for (const [key, row] of await this.load(guildId)) if (row.discordId === discordId) return key;
    return null;
  }

  invalidate(guildId: string): void {
    this.cache.delete(guildId);
  }
}
