import { SlashCommandBuilder } from "discord.js";
import { buildReplies, sendPayloads } from "../../src/format.js";
import { busyText, chatMessages, errorText, postChat, postRoute, publicError } from "../api.js";

async function downloadAttachment(attachment) {
  const response = await fetch(attachment.url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error("A letöltés sikertelen.");
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    name: attachment.name || "dokumentum",
    mime: attachment.contentType || "",
    base64: buffer.toString("base64"),
  };
}

export const elemezdCommand = {
  data: new SlashCommandBuilder()
    .setName("elemezd")
    .setDescription("Képet vagy dokumentumot nézek meg.")
    .addAttachmentOption((option) =>
      option
        .setName("fajl")
        .setDescription("PDF, DOCX, XLSX, PPTX, kép, TXT, MD vagy kód")
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("kerdes")
        .setDescription("Mire figyeljen az elemzés? Ha üres, összefoglal.")
        .setRequired(false),
    ),

  async execute(interaction) {
    await interaction.deferReply();

    try {
      const attachment = interaction.options.getAttachment("fajl", true);
      const question = interaction.options.getString("kerdes")?.trim() || "Foglald össze és elemezd a fájl lényegét.";
      const file = await downloadAttachment(attachment);
      const messages = chatMessages({ text: question, files: [file] });
      const route = await postRoute({ model: "obudai", messages });
      if (route.status === 429) {
        await interaction.editReply({ content: busyText(route.body) });
        return;
      }
      if (!route.ok) {
        await interaction.editReply({ content: `Nem sikerült elemezni: ${errorText(route.body)}` });
        return;
      }
      const acked = route.body.lane === "heavy";
      if (acked) {
        const name = attachment.name || "dokumentum";
        await interaction.editReply({ content: `Megvan. Nekiállok: ${name}` });
      }
      const result = await postChat({
        model: "obudai",
        messages,
        channelId: interaction.channelId,
        author: interaction.member?.displayName || interaction.user?.username || "",
      });
      if (result.status === 429) {
        const payload = { content: busyText(result.body) };
        if (acked) await interaction.followUp(payload);
        else await interaction.editReply(payload);
        return;
      }
      if (!result.ok) {
        const payload = { content: `Nem sikerült elemezni: ${errorText(result.body)}` };
        if (acked) await interaction.followUp(payload);
        else await interaction.editReply(payload);
        return;
      }
      const answer = result.body.choices?.[0]?.message?.content || "";
      const text = [result.body.outline, answer].filter(Boolean).join("\n\n");
      if (!text) {
        const payload = { content: "Nem sikerült elemezni: üres válasz." };
        if (acked) await interaction.followUp(payload);
        else await interaction.editReply(payload);
        return;
      }
      const replies = buildReplies(text, { forceEmbed: true });
      if (acked) for (const reply of replies) await interaction.followUp(reply);
      else await sendPayloads(interaction, replies);
    } catch (err) {
      console.error(err);
      const payload = { content: `Nem sikerült elemezni: ${publicError(err)}` };
      if (interaction.replied) await interaction.followUp(payload);
      else if (interaction.deferred) await interaction.editReply(payload);
      else await interaction.reply(payload);
    }
  },
};
