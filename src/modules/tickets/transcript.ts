import type { Message } from 'discord.js';
import { BOT_NAME } from '../../config/constants';

/** A message reduced to what the transcript shows. */
export interface TranscriptMessage {
  id: string;
  authorId: string;
  authorName: string;
  authorTag: string;
  avatarUrl: string | null;
  bot: boolean;
  createdAt: Date;
  editedAt: Date | null;
  content: string;
  attachments: Array<{ name: string; url: string; size: number }>;
  embeds: Array<{ title: string | null; description: string | null }>;
  replyToId: string | null;
}

export interface TranscriptMeta {
  guildName: string;
  ticketNumber: string;
  channelName: string;
  ownerTag: string;
  ownerId: string;
  status: string;
  openedAt: Date;
  closedAt: Date | null;
  closedBy: string | null;
  closeReason: string | null;
  claimedBy: string | null;
  generatedAt: Date;
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

/** Escapes text for HTML element content and attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"'`]/g, (char) => HTML_ESCAPES[char] ?? char);
}

/** Only https URLs survive into href/src attributes; everything else is dropped. */
export function safeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? escapeHtml(url.toString()) : null;
  } catch {
    return null;
  }
}

/** Minimal Discord markdown on already escaped text: bold, italics, inline code, line breaks, mentions. */
function renderContent(escaped: string, names: Map<string, string>): string {
  return escaped
    .replace(/```([\s\S]*?)```/g, (_m, code: string) => `<pre>${code}</pre>`)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1<em>$2</em>')
    .replace(/&lt;@!?(\d{17,20})&gt;/g, (_m, id: string) => `<span class="mention">@${escapeHtml(names.get(id) ?? id)}</span>`)
    .replace(/&lt;#(\d{17,20})&gt;/g, '<span class="mention">#channel</span>')
    .replace(/&lt;@&amp;(\d{17,20})&gt;/g, '<span class="mention">@role</span>')
    .replace(/\n/g, '<br>');
}

function formatTimestamp(date: Date): string {
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const STYLES = `
*{box-sizing:border-box}body{margin:0;background:#000;color:#f2f3f5;font:15px/1.45 "gg sans","Helvetica Neue",Helvetica,Arial,sans-serif}
header{background:#101010;border-bottom:1px solid #222;padding:24px 32px}header h1{margin:0 0 4px;font-size:20px;letter-spacing:.02em}
header .brand{color:#fff;font-weight:700;letter-spacing:.2em;font-size:12px;text-transform:uppercase;margin-bottom:12px}
.meta{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px 24px;margin-top:12px;color:#b5bac1;font-size:13px}
.meta b{color:#f2f3f5;font-weight:600;display:block}main{padding:16px 32px 48px}
.msg{display:flex;gap:16px;padding:8px 0}.msg+.msg{border-top:1px solid #151515}
.avatar{width:40px;height:40px;border-radius:50%;background:#1e1f22;flex-shrink:0;object-fit:cover}
.head{display:flex;gap:8px;align-items:baseline}.name{font-weight:600;color:#fff}.tag{color:#949ba4;font-size:12px}
.badge{background:#fff;color:#000;border-radius:3px;font-size:10px;font-weight:700;padding:1px 4px}
.time{color:#949ba4;font-size:12px}.content{margin-top:2px;word-wrap:break-word;white-space:normal}
.reply{color:#949ba4;font-size:13px;margin-bottom:2px}.reply:before{content:"↱ ";}
code,pre{background:#1e1f22;border-radius:4px;font-family:Consolas,monospace;font-size:13px}code{padding:1px 4px}pre{padding:8px;white-space:pre-wrap}
.mention{background:#2b2d31;color:#fff;border-radius:3px;padding:0 2px}
.attachment,.embed{margin-top:6px;background:#101010;border:1px solid #222;border-left:3px solid #fff;border-radius:4px;padding:8px 12px;font-size:13px}
.attachment a{color:#fff}.embed .t{font-weight:600}.empty{color:#949ba4;font-style:italic}
footer{color:#6d6f78;font-size:12px;padding:0 32px 32px}
`;

/**
 * Renders a self-contained HTML transcript. All user content is escaped and the
 * document's Content-Security-Policy forbids scripts entirely, so nothing a user
 * wrote can execute when a staff member opens the file.
 */
export function renderTranscript(meta: TranscriptMeta, messages: TranscriptMessage[]): string {
  const names = new Map(messages.map((m) => [m.authorId, m.authorName]));
  const byId = new Map(messages.map((m) => [m.id, m]));
  const row = (label: string, value: string | null) => `<div><b>${escapeHtml(label)}</b>${escapeHtml(value ?? '—')}</div>`;

  const body = messages
    .map((message) => {
      const avatar = safeUrl(message.avatarUrl);
      const reply = message.replyToId ? byId.get(message.replyToId) : undefined;
      const replyHtml = message.replyToId
        ? `<div class="reply">${reply ? `${escapeHtml(reply.authorName)}: ${escapeHtml(reply.content.slice(0, 120) || '[attachment]')}` : 'Reply to a message that is not in this transcript'}</div>`
        : '';
      const content = message.content ? `<div class="content">${renderContent(escapeHtml(message.content), names)}</div>` : '';
      const attachments = message.attachments
        .map((attachment) => {
          const href = safeUrl(attachment.url);
          const label = `${escapeHtml(attachment.name)} (${formatSize(attachment.size)})`;
          return `<div class="attachment">Attachment: ${href ? `<a href="${href}" rel="noopener noreferrer nofollow" target="_blank">${label}</a>` : label}</div>`;
        })
        .join('');
      const embeds = message.embeds
        .filter((embed) => embed.title || embed.description)
        .map(
          (embed) =>
            `<div class="embed">${embed.title ? `<div class="t">${escapeHtml(embed.title)}</div>` : ''}${
              embed.description ? `<div>${renderContent(escapeHtml(embed.description), names)}</div>` : ''
            }</div>`,
        )
        .join('');
      const empty = !content && !attachments && !embeds ? '<div class="content empty">No text content</div>' : '';
      return `<div class="msg" id="m${escapeHtml(message.id)}">${
        avatar ? `<img class="avatar" src="${avatar}" alt="" referrerpolicy="no-referrer">` : '<div class="avatar"></div>'
      }<div>${replyHtml}<div class="head"><span class="name">${escapeHtml(message.authorName)}</span>${
        message.bot ? '<span class="badge">BOT</span>' : ''
      }<span class="tag">${escapeHtml(message.authorTag)}</span><span class="time">${formatTimestamp(message.createdAt)}${
        message.editedAt ? ' (edited)' : ''
      }</span></div>${content}${attachments}${embeds}${empty}</div></div>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${BOT_NAME} — Ticket ${meta.ticketNumber}`)}</title>
<style>${STYLES}</style>
</head>
<body>
<header>
<div class="brand">${escapeHtml(BOT_NAME)}</div>
<h1>Ticket ${escapeHtml(meta.ticketNumber)} · #${escapeHtml(meta.channelName)}</h1>
<div class="meta">
${row('Server', meta.guildName)}
${row('Ticket owner', `${meta.ownerTag} (${meta.ownerId})`)}
${row('Status', meta.status)}
${row('Assigned staff', meta.claimedBy)}
${row('Opened', formatTimestamp(meta.openedAt))}
${row('Closed', meta.closedAt ? formatTimestamp(meta.closedAt) : null)}
${row('Closed by', meta.closedBy)}
${row('Closing reason', meta.closeReason)}
${row('Messages', String(messages.length))}
</div>
</header>
<main>
${body || '<p class="empty">This ticket has no messages.</p>'}
</main>
<footer>Generated by ${escapeHtml(BOT_NAME)} on ${formatTimestamp(meta.generatedAt)}. Confidential: for authorized staff only. Internal staff notes are not included.</footer>
</body>
</html>`;
}

export function toTranscriptMessage(message: Message): TranscriptMessage {
  return {
    id: message.id,
    authorId: message.author.id,
    authorName: message.member?.displayName ?? message.author.globalName ?? message.author.username,
    authorTag: message.author.tag,
    avatarUrl: message.author.displayAvatarURL({ size: 64, extension: 'png' }),
    bot: message.author.bot,
    createdAt: message.createdAt,
    editedAt: message.editedAt,
    content: message.content,
    attachments: [...message.attachments.values()].map((attachment) => ({ name: attachment.name, url: attachment.url, size: attachment.size })),
    embeds: message.embeds.map((embed) => ({ title: embed.title, description: embed.description })),
    replyToId: message.reference?.messageId ?? null,
  };
}

/** Transcript file name: `ocean-ticket-0042.html`. */
export function transcriptFilename(ticketNumber: string): string {
  return `ocean-ticket-${ticketNumber.replace(/[^0-9a-z-]/gi, '')}.html`;
}
