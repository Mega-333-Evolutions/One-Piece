import CONFIG from '../config.js';
import { getStats, selectBacklog, sendItems, isBacklogRunning } from '../viewonce.js';

function parseArgs(args) {
  const opts = { all: false, scope: 'both', limit: 0, status: false };
  for (const raw of args) {
    const arg = raw.toLowerCase();
    if (arg === 'all' || arg === 'resend') opts.all = true;
    else if (arg === 'dm' || arg === 'dms' || arg === 'private') opts.scope = 'dm';
    else if (arg === 'group' || arg === 'groups') opts.scope = 'group';
    else if (arg === 'status') opts.status = true;
    else if (/^\d+$/.test(arg)) opts.limit = parseInt(arg, 10);
  }
  return opts;
}

export const commands = [
  {
    name: 'vvall',
    aliases: [],
    description: 'Sends the view-once media the bot has recorded to your message-yourself chat. Options: all, dm, group, a number, status.',
    category: 'User',
    ownerOnly: true,
    execute: async ({ sock, from, msg, args, isOwner }) => {
      // isOwner can be false for your own messages (the linked-device id carries a ":N" suffix),
      // so also accept anything sent from this account itself.
      if (!msg.key?.fromMe && !isOwner) return;

      const reply = (text) => sock.sendMessage(from, { text }, { quoted: msg });
      const prefix = CONFIG.PREFIXES[0] || '';
      const opts = parseArgs(args);
      const stats = getStats();

      if (opts.status) {
        return reply([
          '*👁️ VIEW-ONCE STATUS*',
          '',
          `*Auto-save:* ${CONFIG.ANTIVIEWONCE ? 'on ✅' : 'off ❌ (set ANTIVIEWONCE=true)'}`,
          `*Recorded:* ${stats.total} (${stats.private} private, ${stats.groups} group)`,
          `*Not sent yet:* ${stats.unsent}`,
          '',
          `Usage: ${prefix}vvall [all] [dm|group] [number]`
        ].join('\n'));
      }

      if (isBacklogRunning()) {
        return reply('⏳ A view-once transfer is already running. Try again when it finishes.');
      }

      const items = selectBacklog(opts);
      if (!items.length) {
        return reply(
          stats.total
            ? `Nothing waiting. All ${stats.total} recorded view-once item(s) were already sent. Use *${prefix}vvall all* to send them again.`
            : 'No view-once media recorded yet. The bot records them as they arrive.'
        );
      }

      await reply(`📦 Sending ${items.length} view-once item(s) to your message-yourself chat...`);

      const result = await sendItems(
        sock,
        items,
        { getGroupName: async (jid) => (await sock.groupMetadata(jid))?.subject },
        { resend: opts.all }
      );

      let summary = `✅ Done. Sent ${result.sent} of ${items.length}.`;
      if (result.failed) {
        const reason = items.find((entry) => entry.lastError)?.lastError;
        summary += `\n⚠️ ${result.failed} could not be downloaded (WhatsApp may no longer have the file).`;
        if (reason) summary += `\nLast error: ${reason}`;
      }
      return reply(summary);
    }
  }
];
