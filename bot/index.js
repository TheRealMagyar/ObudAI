import "./env.js";
import { ActivityType, Client, Events, GatewayIntentBits, Partials, REST, Routes } from "discord.js";
import { apiBase, publicError } from "./api.js";
import { commandsCommand, helpCommand } from "./commands/help.js";
import { elemezdCommand } from "./commands/elemezd.js";
import { hirekCommand } from "./commands/hirek.js";
import { reactionRoleCommand } from "./commands/reactionrole.js";
import { embedCommand } from "./commands/embed.js";
import { monddCommand } from "./commands/mondd.js";
import { handleReactionRole } from "./reaction-roles.js";
import { handleMention } from "./mention.js";

const token = process.env.DISCORD_TOKEN?.trim();
const clientId = process.env.DISCORD_CLIENT_ID?.trim();
const guildId = process.env.DISCORD_GUILD_ID?.trim();

if (!token) {
  console.error("Hiányzik a DISCORD_TOKEN. Másold a .env.example fájlt .env néven, és töltsd ki.");
  process.exit(1);
}

const commands = [helpCommand, commandsCommand, elemezdCommand, hirekCommand, reactionRoleCommand, embedCommand, monddCommand];
const byName = new Map(commands.map((command) => [command.data.name, command]));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction],
  allowedMentions: { parse: ["users"], repliedUser: true },
});

async function nicknameAstra(readyClient) {
  let guilds = [];
  if (guildId) {
    const guild = await readyClient.guilds.fetch(guildId).catch(() => null);
    if (guild) guilds = [guild];
  } else {
    guilds = [...readyClient.guilds.cache.values()];
  }
  for (const guild of guilds) {
    try {
      const me = await guild.members.fetchMe();
      if (me.nickname === "Astra") continue;
      await me.setNickname("Astra");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`A becenév nem állt be: ${detail.replace(/Bearer\s+\S+/gi, "Bearer …").slice(0, 180)}`);
    }
  }
}

client.once(Events.ClientReady, async (readyClient) => {
  const rest = new REST().setToken(token);
  const applicationId = clientId || readyClient.application.id;
  const body = commands.map((command) => command.data.toJSON());

  try {
    if (guildId) {
      await rest.put(Routes.applicationGuildCommands(applicationId, guildId), { body });
      console.log(`Slash parancsok regisztrálva ezen a szerveren: ${guildId}`);
    } else {
      await rest.put(Routes.applicationCommands(applicationId), { body });
      console.log("Slash parancsok globálisan regisztrálva.");
    }
  } catch (err) {
    console.error(`A parancsok regisztrálása sikertelen: ${publicError(err)}`);
  }

  await nicknameAstra(readyClient);
  readyClient.user.setPresence({
    activities: [{ name: "AI slop", type: ActivityType.Playing }],
  });
  const health = await fetch(`${apiBase()}/health`).then((response) => response.ok).catch(() => false);
  if (!health) console.error("Az API nem válaszol. Indítsd el: npm run api");
  console.log(`ObudAI bejelentkezett: ${readyClient.user.tag}`);
  console.log(`API: ${apiBase()}`);
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  const command = byName.get(interaction.commandName);
  if (!command) return;

  try {
    await command.execute(interaction);
  } catch (err) {
    console.error(err);
    const payload = { content: `Hiba történt: ${publicError(err)}` };
    if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.mentions.has(client.user, { ignoreEveryone: true, ignoreRoles: true })) return;
  await handleMention(message, client);
});

client.on(Events.MessageReactionAdd, (reaction, user) => {
  handleReactionRole(reaction, user, true);
});

client.on(Events.MessageReactionRemove, (reaction, user) => {
  handleReactionRole(reaction, user, false);
});

client.on(Events.Error, (err) => console.error(err));

try {
  await client.login(token);
} catch (err) {
  const hint = /disallowed intents/i.test(err?.message || "") ? " Kapcsold be a Message Content Intentet a Developer Portalon." : "";
  console.error(`A Discord-bejelentkezés nem sikerült: ${publicError(err)}${hint}`);
  process.exit(1);
}
