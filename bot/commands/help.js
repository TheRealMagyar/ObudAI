import { EmbedBuilder, SlashCommandBuilder } from "discord.js";

export const helpEmbed = () =>
  new EmbedBuilder()
    .setColor(0x6e2a3c)
    .setTitle("Astra")
    .setDescription(
      "Astra vagyok. Kérdezz, dobj fájlt, vagy nézd a híreket. Jelszót és érzékeny adatot ne küldj ide, nem vagyok széf.",
    )
    .addFields(
      {
        name: "/help  ·  /commands",
        value: "Ez a lista. Igen, ezt nézed.",
      },
      {
        name: "/elemezd",
        value:
          "Ránézek egy képre vagy dokumentumra (PDF, DOCX, XLSX, PPTX, TXT, MD, CSV, kód). A `kerdes` opcionális. Egy olvashatatlan fájl nem viszi magával a többit.",
      },
      {
        name: "/hirek",
        value: "Az Alba Regia Kar legfrissebb hírei az amk.uni-obuda.hu oldalról.",
      },
      {
        name: "/reactionrole",
        value: "Reakcióra rangot adok, leveszed, viszem is. A szerepem legyen a rang felett.",
      },
      {
        name: "/embed",
        value: "Embedet küldök a csatornára. Cím, szín és kép jöhet, a leírás kötelező.",
      },
      {
        name: "/mondd",
        value: "Kimondom a szöveged. Közleménynek jó, csevegésnek nem.",
      },
      {
        name: "Ha megemlítesz",
        value:
          "A tagelés szövegét olvasom, és azt, amire válaszoltál. A felette lévő beszélgetést és fájlokat csak akkor, ha kéred, vagy ha nincs külön kérdés. Kari kérdésnél az AMK oldalról válaszolok, linkkel.",
      },
    )
    .setFooter({ text: "Szöveg, embed, képlet képként. A modor az enyém." });

async function replyWithHelp(interaction) {
  await interaction.reply({ embeds: [helpEmbed()] });
}

export const helpCommand = {
  data: new SlashCommandBuilder()
    .setName("help")
    .setDescription("Megmutatom, mit tudok."),
  execute: replyWithHelp,
};

export const commandsCommand = {
  data: new SlashCommandBuilder()
    .setName("commands")
    .setDescription("Megmutatom, mit tudok."),
  execute: replyWithHelp,
};
