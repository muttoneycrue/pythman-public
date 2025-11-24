// register-commands.js
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
require('dotenv').config();

const commands = [
  new SlashCommandBuilder()
    .setName('pythman-start')
    .setDescription('Start a new pythman game (optionally with a custom word or sentence)')
    .addStringOption(option =>
      option.setName('custom')
        .setDescription('Custom word or sentence (admin/owner only)')
        .setRequired(false))
    .addStringOption(option =>
      option.setName('hint')
        .setDescription('Optional hint for the word (admin/owner only)')
        .setRequired(false)),
  new SlashCommandBuilder()
    .setName('pythman-stop')
    .setDescription('Stop the current pythman game (admin/owner only)'),
  new SlashCommandBuilder()
    .setName('pythman-help')
    .setDescription('Show pythman bot help'),
  // Team mode commands
  new SlashCommandBuilder()
    .setName('pythman-team-start')
    .setDescription('Start a team-based pythman lobby (admin/owner only)')
    .addStringOption(option =>
      option.setName('mode')
        .setDescription('Team mode type')
        .setRequired(true)
        .addChoices(
          { name: 'simultaneous (same word)', value: 'simultaneous' },
          { name: 'different_words (different words)', value: 'different_words' }
        ))
    .addStringOption(option =>
      option.setName('custom')
        .setDescription('Optional custom word (simultaneous mode only)')
        .setRequired(false))
    .addStringOption(option =>
      option.setName('hint')
        .setDescription('Optional hint (simultaneous mode only)')
        .setRequired(false))
    .addStringOption(option =>
      option.setName('teama_word')
        .setDescription('Team A custom word (different_words mode only)')
        .setRequired(false))
    .addStringOption(option =>
      option.setName('teama_hint')
        .setDescription('Team A hint (different_words mode only)')
        .setRequired(false))
    .addStringOption(option =>
      option.setName('teamb_word')
        .setDescription('Team B custom word (different_words mode only)')
        .setRequired(false))
    .addStringOption(option =>
      option.setName('teamb_hint')
        .setDescription('Team B hint (different_words mode only)')
        .setRequired(false)),

  new SlashCommandBuilder()
    .setName('pythman-team-status')
    .setDescription('Show current team lobby or game status'),
  new SlashCommandBuilder()
    .setName('pythman-team-begin')
    .setDescription('Begin the team game (admin/owner only)')
].map(cmd => cmd.toJSON());

const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);

// Use CLIENT_ID for global commands
const CLIENT_ID = process.env.CLIENT_ID;

(async () => {
  try {
    console.log('Started refreshing global application (/) commands.');
    
    // Register commands globally (available in all servers)
    await rest.put(
      Routes.applicationCommands(CLIENT_ID),
      { body: commands },
    );
    
    console.log('Successfully reloaded global application (/) commands.');
    console.log('Commands will be available in all servers where the bot is present.');
    console.log('Note: Global commands can take up to 1 hour to propagate to all servers.');
  } catch (error) {
    console.error('Error registering global commands:', error);
  }
})(); 