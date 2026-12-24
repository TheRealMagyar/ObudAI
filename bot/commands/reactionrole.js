import { EmbedBuilder, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import {
  addReactionRole,
  canonicalEmoji,
  reactionRoleRows,
  removeReactionRoles,
  sameEmoji,
  sameStoredEmoji,
} from "../discord-state.js";
import { failHidden, guildTextChannel, logSafe, memberCanPost, replyHidden, textChannelTypes } from "../reply.js";

const HIERARCHY = "A rangom alacsonyabban van, mint ez a szerep. Húzd feljebb a szereplistán, és újrapróbáljuk.";

function roleBlock(me, role, interaction) {
  if (!role || role.id === role.guild?.id) return "Az @everyone-t nem osztom ki reakcióra.";
  if (role.managed) return "Ezt a rangot a Discord kezeli, nem tudom kiosztani.";
  if (!me) return "Nem látom a saját szerepemet ezen a szerveren.";
  if (role.position >= me.roles.highest.position) return HIERARCHY;
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return "Nincs meg a Rangok kezelése jogom. Add meg, aztán újra.";
  }
  const { guild, member } = interaction;
  if (guild.ownerId !== interaction.user.id && role.position >= member.roles.highest.position) {
    return "Ez a rang nem a tiéd alatt van, ezt nem oszthatod ki velem.";
  }
  return null;
}

function resolveGuildEmoji(interaction, emoji) {
  if (!emoji.id) return emoji;
  const found = interaction.guild?.emojis?.cache?.get(emoji.id) ?? interaction.client.emojis.cache.get(emoji.id);
  if (!found) return emoji;
  const stored = found.toString();
  return { stored, react: stored, id: found.id, name: found.name };
}

async function placeReaction(message, emoji) {
  try {
    await message.react(emoji.react);
    return true;
  } catch (err) {
    logSafe("Az emoji nem került fel", err);
    return false;
  }
}

function reactionEmbed(role, emoji) {
  const title = role.name.trim().slice(0, 256) || "Rang";
  const instruction = emoji.name
    ? `Reagálj ezzel: ${emoji.stored}\nMegkapod a rangot. Vedd le, ha nem kéred.`
    : "Reagálj az üzenet emojijával.\nMegkapod a rangot. Vedd le, ha nem kéred.";
  return new EmbedBuilder()
    .setColor(0x6e2a3c)
    .setTitle(title)
    .setDescription(instruction)
    .setFooter({ text: "Astra osztja a rangot." });
}

async function addReaction(interaction) {
  const parsed = canonicalEmoji(interaction.options.getString("emoji", true));
  if (!parsed) {
    await replyHidden(interaction, "Emoji kell: unicode, vagy <:név:azonosító>.");
    return;
  }
  const messageId = interaction.options.getString("uzenet")?.trim() ?? "";
  if (messageId && !/^\d{17,20}$/.test(messageId)) {
    await replyHidden(interaction, "Az üzenet azonosítója egy szám. Másold a Discordról.");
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

  const role = interaction.options.getRole("szerep", true);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const me = interaction.guild.members.me ?? (await interaction.guild.members.fetchMe().catch(() => null));
  const blocked = roleBlock(me, role, interaction);
  if (blocked) {
    await replyHidden(interaction, blocked);
    return;
  }

  const emoji = resolveGuildEmoji(interaction, parsed);
  let message = null;
  if (messageId) {
    message = await channel.messages.fetch(messageId).catch(() => null);
    if (!message) {
      await replyHidden(interaction, "Nem találom azt az üzenetet ebben a csatornában.");
      return;
    }
  } else {
    try {
      message = await channel.send({ embeds: [reactionEmbed(role, emoji)] });
    } catch (err) {
      logSafe("Az embed nem ment ki", err);
      await replyHidden(interaction, "Ide nem tudok írni. Nézd meg, hogy van-e jogom a csatornán.");
      return;
    }
  }

  let added = false;
  try {
    added = await addReactionRole({
      guildId: interaction.guildId,
      channelId: channel.id,
      messageId: message.id,
      emoji: emoji.stored,
      roleId: role.id,
    });
  } catch (err) {
    if (!messageId && message) await message.delete().catch(() => {});
    logSafe("A páros mentése nem sikerült", err);
    await replyHidden(interaction, "A párost nem tudtam felírni.");
    return;
  }

  const reacted = await placeReaction(message, emoji);
  const extra = reacted ? "" : " Az emojit nem tudtam rátenni. Reagálj rá egyszer, hogy látszódjon.";
  if (!added) {
    await replyHidden(interaction, `Ez a páros már fent van.${extra}`);
    return;
  }
  await replyHidden(
    interaction,
    `Felírtam itt: <#${channel.id}>. Aki reagál, megkapja a rangot. Aki leveszi, elveszíti.${extra}`,
  );
}

async function removeReaction(interaction) {
  const parsed = canonicalEmoji(interaction.options.getString("emoji", true));
  if (!parsed) {
    await replyHidden(interaction, "Emoji kell: unicode, vagy <:név:azonosító>.");
    return;
  }
  const messageId = interaction.options.getString("uzenet", true).trim();
  if (!/^\d{17,20}$/.test(messageId)) {
    await replyHidden(interaction, "Az üzenet azonosítója egy szám. Másold a Discordról.");
    return;
  }
  const channel = guildTextChannel(interaction);
  if (!channel) {
    await replyHidden(interaction, "Erre a csatornára nem tudok írni. Válassz másikat.");
    return;
  }

  const role = interaction.options.getRole("szerep");
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const emoji = resolveGuildEmoji(interaction, parsed);

  let removed;
  try {
    removed = await removeReactionRoles(
      (row) =>
        row.guildId === interaction.guildId &&
        row.channelId === channel.id &&
        row.messageId === messageId &&
        sameStoredEmoji(row.emoji, emoji.stored) &&
        (!role || row.roleId === role.id),
    );
  } catch (err) {
    logSafe("A páros törlése nem sikerült", err);
    await replyHidden(interaction, "A párost nem tudtam levenni.");
    return;
  }

  if (!removed.length) {
    await replyHidden(interaction, "Ilyen páros nincs fent ezen a csatornán.");
    return;
  }

  const still = (await reactionRoleRows()).some(
    (row) =>
      row.guildId === interaction.guildId &&
      row.channelId === channel.id &&
      row.messageId === messageId &&
      sameStoredEmoji(row.emoji, emoji.stored),
  );
  if (!still) {
    const message = await channel.messages.fetch(messageId).catch(() => null);
    const mine = message?.reactions?.cache?.find((item) => sameEmoji(emoji.stored, item.emoji));
    if (mine && interaction.client.user) await mine.users.remove(interaction.client.user.id).catch(() => {});
  }

  const text =
    removed.length === 1 ? "Levettem a listáról." : `Levettem a listáról. Ennyi páros: ${removed.length}.`;
  await replyHidden(interaction, text);
}

export const reactionRoleCommand = {
  data: new SlashCommandBuilder()
    .setName("reactionrole")
    .setDescription("Reakcióhoz kötök egy rangot.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .setDMPermission(false)
    .addSubcommand((sub) =>
      sub
        .setName("add")
        .setDescription("Új reakció-rang párost írok fel.")
        .addStringOption((option) =>
          option
            .setName("emoji")
            .setDescription("Emoji: unicode vagy <:név:azonosító>.")
            .setMinLength(1)
            .setMaxLength(64)
            .setRequired(true),
        )
        .addRoleOption((option) =>
          option.setName("szerep").setDescription("Ezt a rangot kapja, aki reagál.").setRequired(true),
        )
        .addChannelOption((option) =>
          option
            .setName("csatorna")
            .setDescription("Csatorna. Ha üres, ez a csatorna.")
            .addChannelTypes(...textChannelTypes)
            .setRequired(false),
        )
        .addStringOption((option) =>
          option
            .setName("uzenet")
            .setDescription("Meglévő üzenet azonosítója. Ha üres, új embedet küldök.")
            .setMaxLength(32)
            .setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Leveszek egy reakció-rang párost.")
        .addStringOption((option) =>
          option
            .setName("uzenet")
            .setDescription("Az üzenet azonosítója, amiről leveszem a párost.")
            .setMaxLength(32)
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("emoji")
            .setDescription("Az emoji, amihez a rang kötve van.")
            .setMinLength(1)
            .setMaxLength(64)
            .setRequired(true),
        )
        .addChannelOption((option) =>
          option
            .setName("csatorna")
            .setDescription("Csatorna. Ha üres, ez a csatorna.")
            .addChannelTypes(...textChannelTypes)
            .setRequired(false),
        )
        .addRoleOption((option) =>
          option
            .setName("szerep")
            .setDescription("Csak ezt a rangot veszem le. Ha üres, az emoji összes párosát.")
            .setRequired(false),
        ),
    ),

  async execute(interaction) {
    try {
      if (!interaction.inGuild()) {
        await replyHidden(interaction, "Ez csak szerveren működik.");
        return;
      }
      const sub = interaction.options.getSubcommand();
      if (sub === "add") await addReaction(interaction);
      else if (sub === "remove") await removeReaction(interaction);
      else await replyHidden(interaction, "Add vagy remove. Más nincs.");
    } catch (err) {
      await failHidden(interaction, err);
    }
  },
};
