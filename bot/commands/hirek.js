import { EmbedBuilder, SlashCommandBuilder } from "discord.js";
import { getNews, publicError } from "../api.js";

function linkText(title) {
  const text = String(title || "").replace(/[[\]]/g, "").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

export const hirekCommand = {
  data: new SlashCommandBuilder()
    .setName("hirek")
    .setDescription("Az Alba Regia Kar legfrissebb hírei"),

  async execute(interaction) {
    await interaction.deferReply();
    try {
      const { items = [], unavailable = false } = await getNews();
      if (!items.length) {
        await interaction.editReply({
          content: unavailable
            ? "A kari oldal (https://amk.uni-obuda.hu/) most nem elérhető."
            : "Még nincs beolvasott hír. Pár perc múlva próbáld újra.",
        });
        return;
      }

      const embed = new EmbedBuilder()
        .setColor(0x6e2a3c)
        .setAuthor({ name: "Astra" })
        .setTitle("Alba Regia Kar — friss hírek")
        .setURL("https://amk.uni-obuda.hu/")
        .setDescription(
          items
            .map((item) => {
              const when = String(item.date || "").slice(0, 10).replaceAll("-", ".");
              return `**${when}** [${linkText(item.title)}](${item.url})`;
            })
            .join("\n")
            .slice(0, 4096),
        )
        .setFooter({ text: "Innen: amk.uni-obuda.hu" });
      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error(err);
      await interaction.editReply({ content: `A hírek nem jöttek meg: ${publicError(err)}` });
    }
  },
};
