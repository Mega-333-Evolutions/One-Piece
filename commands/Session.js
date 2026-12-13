import fs from 'fs';
import { fileURLToPath } from 'url';

const CREDS_FILE = fileURLToPath(new URL('../auth/creds.json', import.meta.url));

const cleanJid = (jid) => String(jid || '').replace(/:\d+@/, '@');

export const commands = [
  {
    name: 'session',
    aliases: [],
    description: 'Sends your SESSION string to your own message-yourself chat, so you can stay logged in after a restart on hosts that wipe files.',
    category: 'User',
    ownerOnly: true,
    execute: async ({ sock, from, msg }) => {
      // The string is a full WhatsApp login. Only the linked account itself may ask for it,
      // and it only ever goes to that account's own chat, never to the chat the command was typed in.
      if (!msg.key?.fromMe) return;

      const selfJid = cleanJid(sock.user?.id);
      const selfLid = cleanJid(sock.user?.lid);
      const reply = (text) => sock.sendMessage(from, { text }, { quoted: msg });

      if (!selfJid) return reply('⚠️ Could not work out your own chat. Try again in a moment.');

      let creds;
      try {
        creds = fs.readFileSync(CREDS_FILE);
      } catch {
        return reply('⚠️ No saved login found on this server yet.');
      }

      await sock.sendMessage(selfJid, {
        text: [
          '*🔐 YOUR SESSION*',
          '',
          'Save the next message as the *SESSION* environment variable on your host. The bot then stays logged in after restarts, even where files are wiped.',
          '',
          '⚠️ It is a full login to your WhatsApp. Anyone who has it can read your chats and send as you. Never share it, and delete both messages once it is saved.'
        ].join('\n')
      });
      await sock.sendMessage(selfJid, { text: creds.toString('base64') });

      if (from !== selfJid && from !== selfLid) {
        return reply('✅ Sent to your own chat.');
      }
    }
  }
];
