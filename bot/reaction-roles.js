import { PermissionFlagsBits } from "discord.js";
import { reactionRoleRows, sameEmoji } from "./discord-state.js";

const HIERARCHY = "A rangom alacsonyabban van, mint ez a szerep. Húzd feljebb a szereplistán, és újrapróbáljuk.";
const warned = new Set();

function safeDetail(err) {
  const detail = err instanceof Error ? err.message : String(err);
  return detail.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 180);
}

function warnOnce(key, line) {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(line);
}

async function tellOnce(key, channel, line) {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(line);
  if (!channel?.isTextBased?.() || channel.isDMBased?.()) return;
  await channel.send({ content: line, allowedMentions: { parse: [] } }).catch(() => {});
}

export async function handleReactionRole(reaction, user, add) {
  try {
    if (!user || user.bot || user.id === reaction.client.user?.id) return;

    let current = reaction;
    if (current.partial) current = await current.fetch().catch(() => current);

    const message = current.message;
    if (message?.partial) await message.fetch().catch(() => {});

    const channelId = message?.channelId;
    const messageId = message?.id;
    if (!channelId || !messageId || !current.emoji) return;

    const guildId = message.guildId ?? message.guild?.id ?? null;
    const rows = (await reactionRoleRows()).filter(
      (row) =>
        row.channelId === channelId &&
        row.messageId === messageId &&
        sameEmoji(row.emoji, current.emoji) &&
        (!guildId || row.guildId === guildId),
    );
    if (!rows.length) return;

    const resolvedGuildId = guildId || rows[0].guildId;
    const guild = message.guild ?? (await current.client.guilds.fetch(resolvedGuildId).catch(() => null));
    if (!guild) return;

    const member = await guild.members.fetch(user.id).catch(() => null);
    if (!member || member.user?.bot) return;

    const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    if (!me) {
      warnOnce(`${guild.id}:me`, "Nem látom a saját szerepemet ezen a szerveren.");
      return;
    }
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      warnOnce(`${guild.id}:permission`, "A rang kiosztása nem megy: nincs Rangok kezelése jogom.");
      return;
    }

    const sayHierarchy = async () => {
      let channel = message.channel;
      if (!channel?.isTextBased?.()) channel = await current.client.channels.fetch(channelId).catch(() => null);
      await tellOnce(`${guild.id}:hierarchy`, channel, HIERARCHY);
    };

    for (const row of rows) {
      try {
        const role = guild.roles.cache.get(row.roleId) ?? (await guild.roles.fetch(row.roleId).catch(() => null));
        if (!role || role.managed || role.id === guild.id) continue;
        if (role.position >= me.roles.highest.position) {
          await sayHierarchy();
          continue;
        }
        if (add) await member.roles.add(role);
        else await member.roles.remove(role);
      } catch (err) {
        const detail = safeDetail(err);
        if (err?.code === 50013 || /missing permissions/i.test(detail)) {
          await sayHierarchy();
          continue;
        }
        console.error(`A rang módosítása nem sikerült: ${detail}`);
      }
    }
  } catch (err) {
    console.error(`A reakció kezelése nem sikerült: ${safeDetail(err)}`);
  }
}
