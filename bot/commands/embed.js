import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { failHidden, guildTextChannel, logSafe, memberCanPost, replyHidden, textChannelTypes } from "../reply.js";

const DEFAULT_COLOR = 0x6e2a3c;
const IMAGE_TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
]);

export function parseColor(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return DEFAULT_COLOR;
  const match = /^(?:#|0x)?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(text);
  if (!match) return null;
  const hex = match[1].length === 3 ? [...match[1]].map((char) => char + char).join("") : match[1];
  return Number.parseInt(hex, 16);
}

export const embedCommand = {
  data: new SlashCommandBuilder()
    .setName("embed")
    .setDescription("Embedet küldök egy csatornára.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false)
    .addStringOption((option) =>
      option
        .setName("leiras")
        .setDescription("Az embed szövege. Új sor: \\n")
        .setRequired(true)
        .setMaxLength(4000),
    )
    .addStringOption((option) =>
      option.setName("cim").setDescription("Az embed címe.").setMaxLength(256).setRequired(false),
    )
    .addStringOption((option) =>
      option.setName("szin").setDescription("Hex szín, például #6e2a3c.").setMaxLength(8).setRequired(false),
    )
    .addAttachmentOption((option) =>
      option.setName("kep").setDescription("PNG, JPG, GIF vagy WEBP kép.").setRequired(false),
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
      const description = interaction.options.getString("leiras", true).replace(/\\n/g, "\n").trim();
      if (!description) {
        await replyHidden(interaction, "Üres embedet nem küldök ki.");
        return;
      }
      const color = parseColor(interaction.options.getString("szin"));
      if (color === null) {
        await replyHidden(interaction, "A szín hex kód legyen, például #6e2a3c.");
        return;
      }
      const image = interaction.options.getAttachment("kep");
      const imageType = IMAGE_TYPES.get(String(image?.contentType || "").split(";")[0]);
      if (image && !imageType) {
        await replyHidden(interaction, "A kép PNG, JPG, GIF vagy WEBP legyen.");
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

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const embed = new EmbedBuilder().setColor(color).setDescription(description);
      const title = interaction.options.getString("cim")?.trim();
      if (title) embed.setTitle(title);
      const payload = { embeds: [embed] };
      if (image) {
        const name = `kep.${imageType}`;
        embed.setImage(`attachment://${name}`);
        payload.files = [{ attachment: image.url, name }];
      }
      try {
        await channel.send(payload);
      } catch (err) {
        logSafe("Az embed nem ment ki", err);
        await replyHidden(interaction, "Ide nem tudok írni. Nézd meg, hogy van-e jogom a csatornán.");
        return;
      }
      await replyHidden(interaction, `Kiküldtem ide: <#${channel.id}>.`);
    } catch (err) {
      await failHidden(interaction, err);
    }
  },
};
