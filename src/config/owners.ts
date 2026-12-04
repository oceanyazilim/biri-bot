/**
 * Ocean's operators (BOT_OWNER_IDS). They are outside every sanction Ocean
 * applies: locked-room enforcement, room kick/block, server ban/kick (including
 * permaban re-bans) and Auto Guard's automatic role stripping.
 */
let owners: ReadonlySet<string> = new Set();

export function setBotOwners(ids: readonly string[]): void {
  owners = new Set(ids);
}

export function isBotOwner(userId: string | null | undefined): boolean {
  return Boolean(userId && owners.has(userId));
}
