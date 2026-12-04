# Ocean

**Independent Music. Global Community.**

Ocean is a Discord management bot for record labels, music communities, artists, producers and distributors. It replaces external ticket and utility bots with one bot for complete server management. Its main features:

- **Native demo submissions:** tickets with HTML transcripts, plus an A&R review workflow.
- **One-command setup:** `/auto-setup` builds the record label server layout and is safe to run again.
- **Moderation:** temporary voice channels, numbered moderation cases and Auto Guard (anti-nuke plus message protection).
- **Community tools:** welcome messages, rules, live statistics, boosts, announcements, playlists and giveaways.

Ocean is the successor of the Biri bot. All Biri functionality is preserved, and existing data is kept: the database migration only adds tables.

---

## Contents

1. [Requirements](#requirements)
2. [Installation](#installation)
3. [Inviting Ocean and running `/auto-setup` safely](#inviting-ocean-and-running-auto-setup-safely)
4. [Gateway intents and permissions](#gateway-intents-and-permissions)
5. [Environment variables](#environment-variables)
6. [Commands](#commands)
7. [Modules](#modules)
8. [Data, security and privacy](#data-security-and-privacy)
9. [Testing](#testing)
10. [Upgrading from Biri](#upgrading-from-biri)
11. [Known limitations](#known-limitations)

---

## Requirements

- Node.js **20.11** or newer
- PostgreSQL 13 or newer for production. SQLite works for local development.
- A Discord application with a bot user

## Installation

```bash
npm install                 # also runs `prisma generate`
cp .env.example .env        # then fill in DISCORD_TOKEN, DISCORD_CLIENT_ID and DATABASE_URL
npm run db:migrate:deploy   # applies all migrations (PostgreSQL)
npm run build
npm start
```

| Task | Command |
|---|---|
| Development with reload | `npm run dev` |
| Register slash commands manually | `npm run deploy-commands` (or `AUTO_DEPLOY_COMMANDS=true`) |
| Local SQLite database | set `DATABASE_URL=file:./dev.db`, then `npm run db:sqlite` |
| Docker | `docker build -t ocean .` then `docker run --env-file .env ocean` (the image runs `prisma migrate deploy` before starting) |
| Full check | `npm run check` (typecheck, tests, build) |

## Inviting Ocean and running `/auto-setup` safely

1. **Enable the intents.** In the Developer Portal, go to **Bot → Privileged Gateway Intents** and turn on **Server Members Intent** and **Message Content Intent**.
2. **Invite Ocean** with the minimum permission set. Ocean never needs Administrator.

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot%20applications.commands&permissions=1391862475990
   ```

3. **Move the Ocean role high.** Under **Server Settings → Roles**, drag the Ocean role above every role it should assign or protect (for example Member, Artist and Moderator). Ocean can only manage roles below its own.
4. **Run `/auto-setup`.** Only the server owner or a member with the Administrator permission can do this. A private panel opens:
   - **Advanced Settings:** choose which modules to install. The choice is saved immediately.
   - **Start Setup:** builds the layout while a single progress message updates live, then shows a detailed report.
   - **Cancel:** closes the panel without changing anything.
5. **Assign staff roles** to your team: Management, A&R, Moderator and Support. Then review the options with `/settings`.

### Why it is safe on an existing server

- **It reuses before it creates.** Every resource is looked up by its stored ID first, then by an equivalent name ("general" matches "💬・general", and "Mods" matches "Moderator"). Ocean only creates what is missing.
- **It doesn't create duplicates.** Running `/auto-setup` or `/setup repair` again does not duplicate channels, roles, ticket panels, rules messages or settings. Concurrent runs are serialized.
- **It never touches unrelated resources.** Ocean does not delete, rename or rewrite channels, roles or messages it did not create.
- **Private channels stay private.** An existing *public* channel is never adopted as a private staff channel; Ocean creates its own instead.
- **Renames are fine.** Resources are tracked by ID, so administrators can rename anything afterwards.
- **You can check first.** `/setup preview` shows the plan without making changes, and `/setup status` lists healthy and missing resources.

### The layout it builds

```text
# 📕・rules            # 👋・welcome
📊 SERVER STATS 📊     all-members-N · members-N · bots-N   (live, read-only)
╭──・🔴 Important       📣 announcements · 🎁 giveaways · 🔋 boosts · 🎧 playlists
╭──・🎫 Support         🎫 tickets (demo submission panel)
╭──・✍️ Chat            💬 general · 🎵 music-chat · 📷 media · 🤖 bots
╭──・📈 Your Works      👨‍🎨 self-promo · 🖼️ artworks · 🎨 edits
╭──・🎙️ Voice Channel   🔊 Channel [99] [10] [3] [2] · 🔊 Private [1] [3] [5] · ➕ Create Channel
Staff                  staff-chat · demo-review · ticket-logs · moderation-logs · server-logs · bot-logs · 🔊 Staff Voice
```

It also creates these roles: Administrator, Management, A&R, Moderator, Support, Artist, Producer, Designer, Editor, Member and Bots. They follow least privilege: **no role is ever given the Administrator permission.**

Staff channels are visible only to the relevant staff roles:

| Channel | Visible to |
|---|---|
| `demo-review` | Management and A&R |
| `moderation-logs` | Moderators |
| `ticket-logs` | A&R and Support |

You can change names through settings export and import (the `layout` section).

## Gateway intents and permissions

| Intent | Privileged | Used for |
|---|---|---|
| Guilds | no | Channels, roles, setup |
| Guild Voice States | no | Temporary voice channels |
| Guild Moderation | no | Audit log events, bans (Auto Guard) |
| Guild Messages | no | Ticket message tracking, Auto Guard |
| **Server Members** | yes | Welcome messages, auto roles, statistics, boosts, join-raid detection |
| **Message Content** | yes | Transcript content, demo link detection, message protection, prefix commands |

At startup Ocean reads which privileged intents are enabled in the Developer Portal. It turns off only the features that need a missing intent and logs a warning, so the bot still starts.

**Bot permissions** (integer `1391862475990`):

| Group | Permissions |
|---|---|
| Server management | Manage Channels, Manage Roles, View Audit Log |
| Moderation | Kick Members, Ban Members, Timeout Members, Move Members, Mute Members |
| Messages | View Channels, Send Messages, Send Messages in Threads, Embed Links, Attach Files, Read Message History, Manage Messages, Manage Threads, Add Reactions, Use External Emojis, Mention @everyone |
| Voice | Connect, Speak |

Discord only lets a bot grant permissions it holds itself. That's why the staff roles' permissions, such as Manage Threads and Mention Everyone, are part of this set.

## Environment variables

Secrets live only in environment variables. They are never stored in the database or in the source code.

| Variable | Default | Description |
|---|---|---|
| `DISCORD_TOKEN` | — | Bot token (required) |
| `DISCORD_CLIENT_ID` | — | Application ID (required) |
| `DATABASE_URL` | — | PostgreSQL (or SQLite `file:`) connection string (required) |
| `DEV_GUILD_ID` | empty | Register commands to one server only (instant) |
| `AUTO_DEPLOY_COMMANDS` | `true` | Register slash commands at startup |
| `ENABLE_GUILD_MEMBERS_INTENT` | `true` | Use the Server Members intent |
| `ENABLE_MESSAGE_CONTENT` | `true` | Use the Message Content intent for transcripts, links and Auto Guard |
| `OCEAN_SEMANTIC_COLORS` | `false` | Colored status embeds instead of the monochrome default |
| `OCEAN_LOGO_URL` | empty | HTTPS URL of the official logo; logo fields are omitted when empty |
| `BOT_OWNER_IDS` | empty | Operators exempt from every Ocean sanction |
| `ENABLE_PREFIX_COMMANDS` / `PREFIX` | `true` / `.` | Prefix commands |
| `PERMABAN_ALLOWED_USER_IDS` | empty | Who may use `.permaban` / `.unpermaban` (the legacy `YARGI_ALLOWED_USER_IDS` is still read) |
| `ENABLE_MEDIA_CLEANUP` / `MEDIA_CLEANUP_CHANNEL_IDS` / `MEDIA_CLEANUP_DELAY_SEC` | `true` / empty / `60` | Suspect-list media cleanup |
| `ENABLE_MESSAGE_LOGS` | `false` | Logs of deleted and edited messages |
| `HEALTH_PORT` | `0` | HTTP `/health` endpoint |
| `LOG_LEVEL`, `NODE_ENV` | `info`, `development` | Runtime logging |

## Commands

All responses to commands and buttons are private unless something is meant for the channel, such as the confirmation when a collaborator is added. Every command, button, select menu and modal re-checks permissions on the server side; seeing a button never grants access to its action.

### General

| Command | Description |
|---|---|
| `/help` | The commands you can actually use, filtered by your permissions |
| `/ping` | Ocean's response time |
| `/about` | Version and supported features |
| `/status` | Database, gateway, uptime and runtime counters |

### Tickets and demo submissions

| Command | Description |
|---|---|
| `/ticket add` · `remove` · `close` · `reopen` · `rename` | Ticket lifecycle |
| `/ticket claim` · `unclaim` · `transfer` · `priority` · `status` | Staff assignment and review status |
| `/ticket info` · `transcript` · `note` · `list` | Staff tools; notes are internal only |
| `/ticket panel` · `settings` | Publish or update the panel; configure the system |
| `/add user:` · `/remove user:` · `/close` | Short forms from the reference workflow |

### Voice channels

| Command | Description |
|---|---|
| `/voice lock` · `unlock` · `hide` · `show` | Control access to your channel |
| `/voice rename` · `limit` | Channel name and user limit |
| `/voice permit` · `unpermit` · `reject` · `unblock` | Per-member access |
| `/voice kick` | Disconnects a member from your channel only, not from the server |
| `/voice pull` | Move a member from another voice channel into yours |
| `/voice transfer` · `claim` | Hand over or claim ownership |
| `/voice info` · `panel` · `close` | Channel details, your private control panel, closing the channel |
| `/voice hub` | Staff only: the persistent control panel channel |

### Moderation

Every action records a numbered case with the moderator, target, reason, timestamp and duration, and logs it to `#moderation-logs`.

| Command | Description |
|---|---|
| `/ban` | Optional confirmation step (setting) |
| `/unban` · `/kick` · `/timeout` · `/untimeout` | Member actions |
| `/warn` · `/warnings` | View warnings or clear one by case number |
| `/clear` · `/slowmode` · `/lock` · `/unlock` · `/nuke` | Channel actions; `/nuke` asks for confirmation |
| `/userinfo` · `/serverinfo` · `/roleinfo` · `/channelinfo` | Information |
| `.permaban` · `.unpermaban` · `.permabans` | Permanent ban list: the member is re-banned if the ban is lifted another way |
| `.suspect` · `.unsuspect` · `.suspects` | Media cleanup list |
| `.pull @user` | Prefix form of `/voice pull` |

Role hierarchy is validated before every action. Nobody can moderate the server owner, administrators (unless they are the owner), members with an equal or higher role, or Ocean itself.

### Auto Guard

| Command | Description |
|---|---|
| `/guard setup` · `enable` · `disable` · `status` · `logs` | Setup, on/off, status and recent events |
| `/guard restore` | Give back roles removed by Auto Guard |
| `/guard whitelist add` · `remove` · `list` | Trusted users, bots and roles |
| `/guard managers add` · `remove` · `list` | Who may manage Auto Guard; server owner only |
| `/guard settings mode` · `threshold` · `module` · `notifications` · `automod` | Configuration |

### Administration

| Command | Description |
|---|---|
| `/auto-setup` | Build the record label server |
| `/setup status` · `repair` · `preview` · `module` · `sync` · `export` · `import` | Maintain Ocean resources |
| `/settings` | Interactive configuration panel for every module; changes are saved immediately |
| `/rules publish` · `edit` · `preview` · `reset` · `sync` · `settings` | The rules panel |
| `/announcement create` | Private preview before publishing; no mass mentions without explicit selection and confirmation |
| `/giveaway create` · `end` · `cancel` · `reroll` · `list` | Free-entry giveaways |
| `/playlist add` · `remove` · `list` · `panel` | Spotify, Apple Music, YouTube Music, SoundCloud, Deezer, TIDAL and more |

## Modules

### Demo tickets

1. **Creating a ticket.** The permanent panel in `#🎫・tickets` has a **📩 Create Ticket** button. A click:
   - checks that the module is enabled, then the active ticket limit (default 1) and the cooldown;
   - allocates a persistent number such as `ticket-0001` atomically, so it never repeats or resets;
   - creates a private channel with explicit permission overwrites;
   - posts the welcome message (with **🔒 Close** and an optional **Demo Details** form);
   - sends the member a private link to the ticket.
2. **Permissions.** `@everyone` is denied. The owner and added collaborators can read and post, but can never manage the channel. Management and A&R can always see tickets; access for Support and Moderators is configurable.
3. **Collaborators.** The owner can add and remove collaborators (configurable). Collaborators cannot add people, close the ticket or change its status.
4. **Demo links.** Ocean records demo links (SoundCloud, Google Drive, Dropbox, other HTTPS links) and audio attachments posted in the ticket as text only. **Nothing is downloaded or opened.**
5. **Closing.** Closing asks for confirmation; staff can also add a reason. Ocean then:
   - locks the channel;
   - generates an HTML transcript (`ocean-ticket-0042.html`) and saves it;
   - logs the ticket ID, owner, assigned staff, open and close times, closing staff member, reason and final status to `#ticket-logs`;
   - notifies the owner;
   - archives the channel (staff only) or deletes it, depending on settings. A channel is never deleted unless the transcript was saved.

### A&R review

Each new ticket posts a summary to `#demo-review` with **Open Ticket**, **Claim** and **Review** buttons. The review panel offers:

- Accept Demo, Request Changes, Reject Demo and Mark Under Review
- Transfer Assignment and Add Internal Note

The statuses are New Submission, Under Review, Awaiting Response, Changes Requested, Accepted, Rejected and Closed.

Internal notes are stored separately and never posted in artist-visible channels or transcripts. An acceptance is only an A&R review decision; the artist notice states that it is not a recording, licensing, royalty or distribution agreement.

### Rules, welcome, statistics and boosts

- **Rules:** one cohesive white embed with the official Ocean ruleset. Ocean validates Discord's 4,096 and 6,000 character limits, and splits longer rulesets into the minimum number of embeds while keeping each heading with its rules. Ocean only edits messages it stored itself; a deleted rules message is recreated by `/rules sync` or `/setup repair`.
- **Welcome:** a minimal embed using the template variables `{server.name}`, `{member.mention}`, `{member.name}`, `{member.count}`, `{rules.channel}` and `{tickets.channel}`. Options include the Member role, an avatar, a banner and leave messages. Welcome DMs are off by default.
- **Statistics:** join and leave events trigger a debounced, rate-limit-aware queue that renames a channel at most once per 6 minutes, and only when the number changed. A reconciliation runs at a configurable interval and at startup.
- **Boosts:** each boost is stored as member plus boost start time, so repeated member updates never announce the same boost twice. An optional booster role can be assigned.

### Temporary voice channels

Joining **➕・Create Channel** creates `{username}'s Channel` (configurable), makes the member its owner and moves them in. Each new channel's own chat receives a private control panel with these buttons:

- Lock, Hide and Users
- Rename / Limit, Transfer and Close

Empty channels are deleted after a grace period. Ownership passes automatically when the owner leaves. Everything is reconciled after a restart.

### Auto Guard

- **Anti-nuke:** watches mass channel and role deletion or creation, permission escalation, mass bans and kicks, webhook abuse, bot additions and critical server setting changes, using audit-log attribution.
- **Message protection:** checks for mass mentions, message spam, repeated messages, invite links, phishing and look-alike links, plus configurable blocked domains, and detects join raids.
- **Modes:** Monitor, Alert and Active. Active mode removes roles only from *verified* executors and requires explicit confirmation. Removed roles are snapshotted and can be restored with `/guard restore`.
- **Message actions:** the default is **log only**. Deleting the message or a temporary timeout are opt-in, and permanent punishments are never applied automatically.
- **Exemptions:** bots, webhooks, staff, trusted roles and whitelisted members are ignored, which prevents moderation loops with other bots.
- **Evidence:** every event is stored with its evidence and the action taken.

## Data, security and privacy

- **Isolation:** every query is scoped by guild ID, and every guild has separate configuration and records.
- **Transactions:** sensitive multi-step operations run in serializable transactions with bounded retries. These include ticket numbers with the active limit, and moderation case numbers.
- **Compare-and-set:** state changes such as close, reopen, giveaway end and voice ownership transfer can't run twice.
- **Restart-safe interactions:** custom IDs are stable (`ocean:<module>:…`) and routed centrally, so panels keep working after restarts. Buttons published by Biri (`biri:…`) are still accepted.
- **Transcripts:** all user content is escaped, the Content-Security-Policy forbids scripts, and only `https` links are kept. Transcripts are posted to the staff-only `#ticket-logs` channel or sent privately to staff via `/ticket transcript`. They are never published at a public URL. Retention is configurable (default 365 days).
- **Exports:** `/setup export` contains settings only. It never includes tokens, credentials, ticket conversations or server-specific IDs.
- **Logging:** logs avoid message content (unless message logs are explicitly enabled) and never contain secrets; the logger redacts tokens and database URLs.

### Database entities

`GuildSettings`, `GuildResource`, `GuildCounter`, `Ticket`, `TicketMember`, `TicketEvent`, `TicketNote`, `TicketTranscript`, `ModerationCase`, `Giveaway`, `GiveawayEntry`, `Playlist` and `BoostRecord`. They sit alongside the existing tables for temporary voice channels, Auto Guard, logs, the command audit log, the permanent ban list and the suspect list.

The migration is `prisma/migrations/20261204000000_ocean`.

## Testing

```bash
npm test                  # unit and behaviour tests (in-memory repositories, Discord fakes)
npm run test:integration  # real Prisma repositories against an isolated SQLite database
npm run typecheck
npm run build
```

### Automated

- Setup on a clean server, on an existing server, and run repeatedly without duplicates
- Missing-permission reporting, missing role and channel recovery, preview mode, staff privacy
- Ticket creation, concurrent creation, duplicate prevention, cooldown, persistence across restarts
- Collaborators, unauthorized access, claiming and transfer, accept and reject, private notes
- Closing with archive or delete, transcript escaping, reopening, restart reconciliation
- Giveaway entries, a single end, and recovery after a restart
- Voice channel creation, ownership transfer and claim, cleanup, locked rooms
- Statistics rate limiting, boost de-duplication, moderation hierarchy checks
- Auto Guard thresholds and false-positive cases
- Cross-server isolation, full English localization and absence of Biri branding
- Command definition limits, and `/help` visibility per role

### Requires a real Discord test server

These depend on live gateway or REST behaviour that the fakes approximate:

- Real channel and role ordering
- Discord's rename rate limits
- CDN attachment links in transcripts
- Interaction token timing during long setups
- Privileged intent negotiation
- Audit-log timing for Auto Guard attribution

## Upgrading from Biri

1. Deploy the new version. The migration only adds tables.
2. Run `/auto-setup`. Existing temporary voice channels, the Create Channel channel and log channels are detected:
   - legacy Turkish names such as `➕・Oda Oluştur` and `🔊 BİRİ SES ODALARI` are adopted and renamed;
   - legacy log channels are re-pointed to the new shared Staff log channels and listed in the report, but never deleted.
3. The commands have been regrouped:

   | Biri command | Ocean command |
   |---|---|
   | `/kilit`, `/ac`, `/gizle` and the other voice commands | `/voice …` |
   | `/guard-*` | `/guard …` |
   | `/kur` | `/auto-setup` or `/setup repair` |
   | `/yardim` | `/help` |
   | `.yargi`, `.unyargı`, `.yargılar` | `.permaban`, `.unpermaban`, `.permabans` |
   | `.şüpheli` and its variants | `.suspect` and its variants |
   | `.sese-cek` | `.pull` |

4. `YARGI_ALLOWED_USER_IDS` is still read, but rename it to `PERMABAN_ALLOWED_USER_IDS`. Operator IDs are no longer hard-coded: set `BOT_OWNER_IDS`.

## Known limitations

- **Logo:** no official Ocean logo is bundled. Set `OCEAN_LOGO_URL` to show it in the embed author, thumbnail and footer fields.
- **Statistics:** they need the Server Members intent for accurate human and bot counts. For servers above 25,000 members the bot count comes from the member cache.
- **Transcripts:** attachment links point to Discord's CDN, which signs them and expires them after a while; transcripts keep the file name and size.
- **Archive category:** when the archive category reaches Discord's 50-channel limit, closed tickets stay in place (still locked and staff-only) until the category is cleaned up.
- **Large rulesets:** the `/rules edit` modal holds up to 4,000 characters; use `/rules edit file:` for longer rulesets.
- **Voice settings:** emptying delay, ownership grace, channels per member and default limit are stored with the voice system. Moving the Create Channel requires `/setup repair`.
