import { Events } from 'discord.js';
import { defineEvent } from '../types';

export const guildBanAdd = defineEvent({
  name: Events.GuildBanAdd,
  async execute(app, ban) {
    await app.guard.onBanAdd(ban);
  },
});

/** Someone lifted a ban: a user permanently banned with `.permaban` is banned again until `.unpermaban`. */
export const guildBanRemove = defineEvent({
  name: Events.GuildBanRemove,
  async execute(app, ban) {
    await app.yargi.enforce(ban.guild, ban.user.id, 'UNBAN', ban.user.tag ?? null);
  },
});

/** Requires the Server Members intent. */
export const guildMemberRemove = defineEvent({
  name: Events.GuildMemberRemove,
  async execute(app, member) {
    app.statistics.schedule(member.guild);
    await app.activity.memberLeave(member);
    await app.welcome.onLeave(member).catch((error: unknown) => app.logger.warn({ err: error }, 'Leave message failed'));
    await app.guard.onMemberRemove(member);
  },
});

/** Requires the Server Members intent. Bot additions are attributed through the BotAdd audit entry. */
export const guildMemberAdd = defineEvent({
  name: Events.GuildMemberAdd,
  async execute(app, member) {
    app.statistics.schedule(member.guild);
    // A permanently banned user who got back in (e.g. the ban was lifted while Ocean was offline) is removed first.
    if (await app.yargi.enforce(member.guild, member.id, 'JOIN', member.user.tag)) return;
    await app.activity.memberJoin(member);
    await app.automod.handleJoin(member).catch((error: unknown) => app.logger.warn({ err: error }, 'Join raid check failed'));
    await app.welcome.onJoin(member);
  },
});

/** Boost detection (premiumSince changes). Requires the Server Members intent. */
export const guildMemberUpdate = defineEvent({
  name: Events.GuildMemberUpdate,
  async execute(app, oldMember, newMember) {
    await app.boosts.onMemberUpdate(oldMember, newMember);
  },
});
