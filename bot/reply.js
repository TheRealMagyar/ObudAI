import { ChannelType, MessageFlags, PermissionFlagsBits } from "discord.js";
import { publicError } from "./api.js";

export const textChannelTypes = [
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
];

export function guildTextChannel(interaction) {
  const chosen = interaction.options.getChannel("csatorna");
  const channel = chosen ?? interaction.channel;
  if (!channel || channel.isDMBased?.() || !channel.isTextBased?.()) return null;
  return channel;
}

export function memberCanPost(interaction, channel) {
  const permissions = channel.permissionsFor?.(interaction.member);
  if (!permissions) return false;
  const send = channel.isThread?.() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages;
  return permissions.has([PermissionFlagsBits.ViewChannel, send]);
}

export function logSafe(prefix, err) {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`${prefix}: ${detail.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 180)}`);
}

export async function replyHidden(interaction, content) {
  if (interaction.deferred && !interaction.replied) {
    await interaction.editReply({ content });
    return;
  }
  const payload = { content, flags: MessageFlags.Ephemeral };
  if (interaction.replied || interaction.deferred) {
    await interaction.followUp(payload);
    return;
  }
  await interaction.reply(payload);
}

export async function failHidden(interaction, err) {
  logSafe("Admin parancs hiba", err);
  await replyHidden(interaction, `Hiba történt: ${publicError(err)}`).catch(() => {});
}
