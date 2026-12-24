import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { failHidden, guildTextChannel, logSafe, memberCanPost, replyHidden, textChannelTypes } from "../reply.js";

export const monddCommand = {
  data: new SlashCommandBuilder()
    .setName("mondd")
    .setDescription("Kiírom a szöveget egy csatornára.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false)
    .addStringOption((option) =>
      option
        .setName("szoveg")
        .setDescription("Ezt a szöveget küldöm ki. Közleménynek való.")
        .setRequired(true)
        .setMaxLength(2000),
    )
    .addChannelOption((option) =>
      option
        .setName("csatorna")
        .setDescription("Csatorna. Ha üres, ez a csatorna.")
        .addChannelTypes(...textChannelTypes)
        .setRequired(false),
    ),

  async execute(interaction) {
    try {
      if (!interaction.inGuild()) {
        await replyHidden(interaction, "Ez csak szerveren működik.");
        return;
      }

      const text = interaction.options.getString("szoveg", true).trim();
      if (!text) {
        await replyHidden(interaction, "Üres szöveget nem küldök ki.");
        return;
      }
      const channel = guildTextChannel(interaction);
      if (!channel) {
        await replyHidden(interaction, "Erre a csatornára nem tudok írni. Válassz másikat.");
        return;
      }

      if (!memberCanPost(interaction, channel)) {
        await replyHidden(interaction, "Arra a csatornára te sem írhatsz, így én sem írok oda helyetted.");
        return;
      }

      const mayPingAll = channel.permissionsFor(interaction.member).has(PermissionFlagsBits.MentionEveryone);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        await channel.send({
          content: text.slice(0, 2000),
          allowedMentions: { parse: mayPingAll ? ["everyone", "roles", "users"] : ["users"] },
        });
      } catch (err) {
        logSafe("A szöveg nem ment ki", err);
        await replyHidden(interaction, "Ide nem tudok írni. Nézd meg, hogy van-e jogom a csatornán.");
        return;
      }
      await replyHidden(interaction, `Kimondtam itt: <#${channel.id}>.`);
    } catch (err) {
      await failHidden(interaction, err);
    }
  },
};
