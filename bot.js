require('dotenv').config();
const { Client, GatewayIntentBits, Partials, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});
const fs = require('fs');
const path = require('path');
const TeamHangmanGame = require('./team-hangman.js');

// Config
const COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4 hours
const DEFAULT_WORDS = ["PYTHON", "HANGMAN", "BOT", "DEVELOPER"];
const ADMINS_FILE = 'admins.json';
const TEAM_SIZE_LIMIT = 3; // Max players per team
const SOLO_HARD_STOP_MS = 60 * 60 * 1000; // 60 minutes hard stop for standalone
// Team mode follows standalone 60-minute hard stop once started; no lobby auto-close
// Turn timeout removed - teams can take as long as they need
const INACTIVE_END_MS = 5 * 60 * 1000; // 5 minutes inactive auto end
const TEAM_INACTIVE_END_MS = 60 * 60 * 1000; // 60 minutes inactive auto end for team games

// Keypad configuration for public/simple cases (keep 5 rows, max 5 buttons each)
const KEYPAD_LETTERS = [
  ['A', 'B', 'C', 'D', 'E'],
  ['F', 'G', 'H', 'I', 'J'],
  ['K', 'L', 'M', 'N', 'O'],
  ['P', 'Q', 'R', 'S', 'T'],
  ['U', 'V', 'W', 'X', 'Y'] // Z will be available via paginated ephemeral keypad
];

// Ephemeral keypad pagination: Page 1 = A–L (12), Page 2 = M–Z (14)
const PAGE1_LETTERS = Array.from('ABCDEFGHIJKL');
const PAGE2_LETTERS = Array.from('MNOPQRSTUVWXYZ');


function buildEphemeralKeypadComponents(userId, session) {
  try {
  const page = session.page === 2 ? 2 : 1;
  const letters = page === 1 ? PAGE1_LETTERS : PAGE2_LETTERS;
  const rows = [];
  for (let i = 0; i < letters.length; i += 5) {
    const slice = letters.slice(i, i + 5);
    const buttons = slice.map(letter => new ButtonBuilder()
      .setCustomId(`user_guess_${userId}_${letter}`)
      .setLabel(letter)
      .setStyle(session.guessed.includes(letter) ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setDisabled(session.guessed.includes(letter))
    );
    rows.push(new ActionRowBuilder().addComponents(buttons));
  }
  // Nav row (back/forward)
  const nav = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`user_page_${userId}_1`)
      .setLabel('◀️')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(page === 1),
    new ButtonBuilder()
      .setCustomId(`user_page_${userId}_2`)
      .setLabel('▶️')
      .setStyle(ButtonStyle.Success)
      .setDisabled(page === 2)
  );
  rows.push(nav);
  return rows.slice(0, 5);
  } catch (error) {
    console.error('buildEphemeralKeypadComponents error:', error);
    console.error('Parameters:', { userId, session });
    throw error;
  }
}


// Anti-brute force config
const GUESS_COOLDOWN_MS = 3 * 1000; // 3 seconds between guesses
const RAPID_GUESS_WINDOW_MS = 10 * 1000; // 10 seconds window for rapid guess detection
const RAPID_GUESS_LIMIT = 3; // Max 3 guesses in rapid window
const RAPID_GUESS_PENALTY = 1; // Extra attempt lost for rapid guessing

// State
const games = new Map(); // { channelId: { word, guessed, attempts } }
const cooldowns = new Map(); // { userId: cooldownEndTimestamp }
const guessTimestamps = new Map(); // { userId: [timestamp1, timestamp2, ...] }

// Admin management
let adminData = { servers: {} };

function getServerAdminData(guildId) {
  if (!adminData.servers[guildId]) {
    adminData.servers[guildId] = { owner: null, admins: [] };
  }
  return adminData.servers[guildId];
}

// Load admin data
function loadAdminData() {
  try {
    if (fs.existsSync(ADMINS_FILE)) {
      adminData = JSON.parse(fs.readFileSync(ADMINS_FILE, 'utf8'));
    }
  } catch (error) {
    console.error('Error loading admin data:', error);
    adminData = { servers: {} };
  }
}

// Save admin data
function saveAdminData() {
  try {
    fs.writeFileSync(ADMINS_FILE, JSON.stringify(adminData, null, 2));
  } catch (error) {
    console.error('Error saving admin data:', error);
  }
}

// Check if user is owner (per server)
function isOwner(guildId, userId) {
  const serverData = getServerAdminData(guildId);
  return serverData.owner === userId;
}

// Check if user is admin (per server)
function isAdmin(guildId, userId) {
  const serverData = getServerAdminData(guildId);
  return serverData.owner === userId || serverData.admins.includes(userId);
}

// Anti-brute force: Check guess rate limiting
function checkGuessRateLimit(userId) {
  const now = Date.now();
  const userGuesses = guessTimestamps.get(userId) || [];
  
  // Remove old timestamps outside the rapid guess window
  const recentGuesses = userGuesses.filter(timestamp => now - timestamp < RAPID_GUESS_WINDOW_MS);
  
  // Check if user is guessing too rapidly
  if (recentGuesses.length >= RAPID_GUESS_LIMIT) {
    return {
      allowed: false,
      reason: `🚫 You're guessing too quickly! Wait ${Math.ceil((RAPID_GUESS_WINDOW_MS - (now - recentGuesses[0])) / 1000)} seconds before guessing again.`,
      penalty: RAPID_GUESS_PENALTY
    };
  }
  
  // Check minimum time between guesses
  const lastGuess = userGuesses[userGuesses.length - 1];
  if (lastGuess && now - lastGuess < GUESS_COOLDOWN_MS) {
    const remaining = Math.ceil((GUESS_COOLDOWN_MS - (now - lastGuess)) / 1000);
    return {
      allowed: false,
      reason: `⏰ Please wait ${remaining} seconds before your next guess.`,
      penalty: 0
    };
  }
  
  return { allowed: true, penalty: 0 };
}

// Anti-brute force: Record guess timestamp
function recordGuess(userId) {
  const now = Date.now();
  const userGuesses = guessTimestamps.get(userId) || [];
  
  // Remove timestamps older than 1 minute to prevent memory bloat
  const recentGuesses = userGuesses.filter(timestamp => now - timestamp < 60000);
  recentGuesses.push(now);
  
  guessTimestamps.set(userId, recentGuesses);
}

// Initialize admin data
loadAdminData();

client.on('ready', () => {
  console.log(`Logged in as ${client.user.tag}!`);
  if (!adminData.owner) {
    console.log('⚠️ No owner set. Use !set-owner <user> to set the first owner.');
  }
});

client.on('messageCreate', async message => {
  if (message.author.bot || !message.guild) return;
  const guildId = message.guild.id;
  const serverData = getServerAdminData(guildId);

  // Admin management commands
  if (message.content.startsWith('!set-owner')) {
    if (
      !serverData.owner &&
      (!message.member || !message.member.permissions.has('Administrator'))
    ) {
      return message.reply("❌ Only Discord admins can set the first owner.");
    }
    if (serverData.owner && !isOwner(guildId, message.author.id)) {
      return message.reply("❌ Only the current owner can transfer ownership.");
    }
    const args = message.content.split(' ');
    const targetUser = message.mentions.users.first();
    if (!targetUser) {
      return message.reply("❌ Please mention a user: `!set-owner @user`");
    }
    serverData.owner = targetUser.id;
    saveAdminData();
    return message.channel.send(`👑 **${targetUser.username}** is now the owner!`);
  }
  if (message.content.startsWith('!admin-add')) {
    if (!isOwner(guildId, message.author.id)) {
      return message.reply("❌ Only the owner can add admins.");
    }
    const args = message.content.split(' ');
    const targetUser = message.mentions.users.first();
    if (!targetUser) {
      return message.reply("❌ Please mention a user: `!admin-add @user`");
    }
    if (isAdmin(guildId, targetUser.id)) {
      return message.reply("❌ This user is already an admin.");
    }
    serverData.admins.push(targetUser.id);
    saveAdminData();
    return message.channel.send(`✅ **${targetUser.username}** has been added as an admin!`);
  }
  if (message.content.startsWith('!admin-remove')) {
    if (!isOwner(guildId, message.author.id)) {
      return message.reply("❌ Only the owner can remove admins.");
    }
    const args = message.content.split(' ');
    const targetUser = message.mentions.users.first();
    if (!targetUser) {
      return message.reply("❌ Please mention a user: `!admin-remove @user`");
    }
    if (targetUser.id === serverData.owner) {
      return message.reply("❌ You cannot remove the owner. Use `!set-owner @user` to transfer ownership.");
    }
    const index = serverData.admins.indexOf(targetUser.id);
    if (index === -1) {
      return message.reply("❌ This user is not an admin.");
    }
    serverData.admins.splice(index, 1);
    saveAdminData();
    return message.channel.send(`✅ **${targetUser.username}** has been removed as an admin!`);
  }
  if (message.content.startsWith('!admin-list')) {
    let response = "👥 **Admin List:**\n";
    if (serverData.owner) {
      const ownerUser = await client.users.fetch(serverData.owner);
      response += `👑 **Owner:** ${ownerUser.username}\n`;
    } else {
      response += "👑 **Owner:** None set\n";
    }
    if (serverData.admins.length > 0) {
      response += "🔧 **Admins:**\n";
      for (const adminId of serverData.admins) {
        try {
          const adminUser = await client.users.fetch(adminId);
          response += `• ${adminUser.username}\n`;
        } catch (error) {
          response += `• Unknown user (${adminId})\n`;
        }
      }
    } else {
      response += "🔧 **Admins:** None\n";
    }
    return message.channel.send(response);
  }

  // Help command
  if (message.content.trim() === '!help') {
    return message.channel.send(`**Available commands:**\n\n` +
      `!set-owner @user      - Set or transfer bot ownership\n` +
      `!admin-add @user      - Add a user as admin\n` +
      `!admin-remove @user   - Remove a user from admin\n` +
      `!admin-list           - List current owner and admins\n` +
      `!pythman-start        - Start a new pythman game (admins only)\n` +
      `!pythman-stop         - Stop the current pythman game (admins only)\n` +
      `!pythman-team-start <simultaneous|different_words> [custom] [hint] - Start a team lobby (admins only)\n` +
      `  For different_words mode: !pythman-team-start different_words [teamA_word] [teamA_hint] [teamB_word] [teamB_hint]\n` +
      `!pythman-team-status  - Show current team lobby/game status\n` +
      `!pythman-team-begin   - Begin the team game (admins only)\n` +
      `!help                 - Show this command list\n\n` +
      `**Team Mode:** Players join teams by reacting to the lobby message with 🔵 (Team A) or 🔴 (Team B)`,
      ``,
      `**Gameplay:** Players use the virtual keyboard to click letter buttons instead of typing in chat!`);
  }

  // Team mode: start lobby
  if (message.content.startsWith('!pythman-team-start')) {
    if (!isAdmin(guildId, message.author.id)) {
      return message.reply('❌ Only admins can start team lobbies.');
    }
    if (games.has(message.channel.id)) {
      return message.reply('⚠️ A game or lobby is already active in this channel.');
    }
    const args = message.content.split(/\s+/).slice(1);
    const modeArg = (args[0] || '').toLowerCase();
    if (!['simultaneous', 'different_words'].includes(modeArg)) {
      return message.reply('❌ Usage: `!pythman-team-start <simultaneous|different_words> [custom] [hint]`');
    }
    let custom = '';
    let hint = '';
    let teamAWord = '';
    let teamAHint = '';
    let teamBWord = '';
    let teamBHint = '';
    
    if (args.length > 1) {
      if (modeArg === 'different_words') {
        // For different_words mode: [teamA_word] [teamA_hint] [teamB_word] [teamB_hint]
        if (args.length >= 2) teamAWord = args[1];
        if (args.length >= 3) teamAHint = args[2];
        if (args.length >= 4) teamBWord = args[3];
        if (args.length >= 5) teamBHint = args[4];
      } else {
        // For simultaneous mode: [custom] [hint]
        if (args[1].startsWith('hint:')) {
          hint = args[1].substring(5).trim();
        } else {
          custom = args[1];
          if (args.length > 2 && args[2].startsWith('hint:')) {
            hint = args[2].substring(5).trim();
          }
        }
      }
    }
    if (modeArg === 'simultaneous' && custom) {
      const allowed = /^[A-Za-z ]{2,64}$/;
      if (!allowed.test(custom) || (custom.replace(/[^A-Za-z]/g, '').length < 2)) {
        return message.reply("❌ Invalid custom word/sentence. Use 2-64 letters and spaces only.");
      }
      custom = custom.toUpperCase();
    } else if (modeArg === 'different_words' && custom) {
      custom = ''; // Ignore custom for different_words start (words are per-team)
    }
    
    // Validate different_words mode custom words
    if (modeArg === 'different_words') {
      const allowed = /^[A-Za-z ]{2,64}$/;
      if (teamAWord && (!allowed.test(teamAWord) || (teamAWord.replace(/[^A-Za-z]/g, '').length < 2))) {
        return message.reply("❌ Invalid Team A word. Use 2-64 letters and spaces only.");
      }
      if (teamBWord && (!allowed.test(teamBWord) || (teamBWord.replace(/[^A-Za-z]/g, '').length < 2))) {
        return message.reply("❌ Invalid Team B word. Use 2-64 letters and spaces only.");
      }
      if (teamAWord && teamBWord && teamAWord.toUpperCase() === teamBWord.toUpperCase()) {
        return message.reply("❌ Team A and Team B words must be different.");
      }
    }
    // Validate hint length
    if (hint && hint.length > 100) {
      return message.reply('❌ Hint too long. Maximum 100 characters.');
    }
    // Create new team game instance
    const teamGame = new TeamHangmanGame(modeArg, {
      A: { name: 'Team A', players: [] },
      B: { name: 'Team B', players: [] }
    }, custom || null, hint || null, teamAWord || null, teamAHint || null, teamBWord || null, teamBHint || null);
    
    games.set(message.channel.id, {
      mode: 'team',
      teamGame: teamGame,
      lobbyMessageId: null // Store the lobby message ID for reaction handling
    });
    
    // Send lobby message with reactions
    const lobbyMessage = await message.channel.send([
      `🧩 **Team Lobby Created!**`,
      `Mode: **${modeArg.toUpperCase()}**`,
      `Team size cap: **${TEAM_SIZE_LIMIT}** players per team`,
      ``,
      `🔵 **Team A** (0/${TEAM_SIZE_LIMIT})`,
      `🔴 **Team B** (0/${TEAM_SIZE_LIMIT})`,
      ``,
      `**React to join:**`,
      `🔵 Join Team A`,
      `🔴 Join Team B`,
      ``,
      `When ready, admin runs: \`!pythman-team-begin\``
    ].join('\n'));
    
    // Add reactions
    await lobbyMessage.react('🔵');
    await lobbyMessage.react('🔴');
    
    // Store the lobby message ID
    games.get(message.channel.id).lobbyMessageId = lobbyMessage.id;
    
    return;
  }



  // Team mode: status
  if (message.content.trim() === '!pythman-team-status') {
    const game = games.get(message.channel.id);
    if (!game || game.mode !== 'team') {
      return message.reply('⚠️ No active team lobby/game in this channel.');
    }
    
    const teamGame = game.teamGame;
    const status = teamGame.getStatus();
    
    if (status.type === 'lobby') {
      return message.channel.send([
        '👥 Team Lobby:',
        `🔵 ${status.teams.A.name} (${status.teams.A.players}/${TEAM_SIZE_LIMIT})`,
        `🔴 ${status.teams.B.name} (${status.teams.B.players}/${TEAM_SIZE_LIMIT})`,
        'React to the lobby message with 🔵 (Team A) or 🔴 (Team B) to join.',
      ].join('\n'));
    }
    
    if (status.type === 'simultaneous') {
      return message.channel.send([
        '⚔️ Team Game (Simultaneous)',
        `Word: \`${status.word}\``,
        `Revealed letters: ${status.guessed.join(', ') || 'None'}`,
        `🔵 ${status.teams.A.name} — Score: ${status.teams.A.score}, Correct: ${status.teams.A.correctGuesses}, Total: ${status.teams.A.totalGuesses}, Attempts: ${status.teams.A.attempts}`,
        `🔴 ${status.teams.B.name} — Score: ${status.teams.B.score}, Correct: ${status.teams.B.correctGuesses}, Total: ${status.teams.B.totalGuesses}, Attempts: ${status.teams.B.attempts}`,
      ].filter(line => line !== '').join('\n'));
    } else {
      return message.channel.send([
        '🏁 Team Game (Different Words)',
        `🔵 ${status.teams.A.name} — Word: \`${status.teams.A.word}\` | Attempts: ${status.teams.A.attempts}`,
        `🔴 ${status.teams.B.name} — Word: \`${status.teams.B.word}\` | Attempts: ${status.teams.B.attempts}`,
      ].filter(line => line !== '').join('\n'));
    }
  }

  // Team mode: begin game
  if (message.content.trim() === '!pythman-team-begin') {
    if (!isAdmin(guildId, message.author.id)) {
      return message.reply('❌ Only admins can begin the team game.');
    }
    const game = games.get(message.channel.id);
    if (!game || game.mode !== 'team') {
      return message.reply('⚠️ No active team lobby to begin.');
    }
    
    const teamGame = game.teamGame;
    if (teamGame.status !== 'lobby') {
      return message.reply('⚠️ No active team lobby to begin.');
    }
    
    if (teamGame.teams.A.players.length === 0 || teamGame.teams.B.players.length === 0) {
      return message.reply('❌ Need at least 1 player on each team to begin.');
    }
    
    // Start the team game
    teamGame.start();
    console.log('Starting TEAM game with mode:', teamGame.mode);

    // Initialize inactivity tracking
    const resetActivity = () => { game.lastActivityAt = Date.now(); };
    resetActivity();
    // Inactive game auto-end checker
    if (game.inactiveChecker) clearInterval(game.inactiveChecker);
    game.inactiveChecker = setInterval(() => {
      if (!games.has(message.channel.id)) { clearInterval(game.inactiveChecker); return; }
      if (!game.lastActivityAt) return;
      
      // Use appropriate timeout based on game mode
      const timeoutMs = game.mode === 'team' ? TEAM_INACTIVE_END_MS : INACTIVE_END_MS;
      
      if (Date.now() - game.lastActivityAt > timeoutMs) {
        games.delete(message.channel.id);
        clearInterval(game.inactiveChecker);
        message.channel.send('⏰ Game ended due to inactivity.');
      }
    }, 15 * 1000);
    
    // Do NOT create public keypads. Provide per-user ephemeral open button.
    await message.channel.send({
      content: '🚀 Team game started! Click “Team Start” to open your private team keypad.',
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('open_team_keypad').setLabel('Team Start').setStyle(ButtonStyle.Primary)
      )]
    });
    return;
  }

  // Admin starts game
  if (message.content.startsWith('!pythman-start')) {
    // DEBUG: Log IDs for troubleshooting
    console.log('DEBUG !pythman-start:', {
      authorId: message.author.id,
      adminOwner: serverData.owner,
      isAdmin: isAdmin(guildId, message.author.id)
    });
    if (!isAdmin(guildId, message.author.id)) {
      return message.reply("❌ Only admins can start games.");
    }

    // Parse custom word or sentence and hint (everything after the command)
    const customInput = message.content.slice('!pythman-start'.length).trim();
    let wordOrSentence = null;
    let hint = '';
    
    if (customInput.length > 0) {
      // Check if input contains a hint (format: "word hint:hint_text")
      if (customInput.includes(' hint:')) {
        const parts = customInput.split(' hint:');
        const wordPart = parts[0].trim();
        hint = parts[1].trim();
        
        // Validate word part
        if (wordPart.length > 0) {
          const allowed = /^[A-Za-z ]{2,64}$/;
          if (!allowed.test(wordPart) || (wordPart.replace(/[^A-Za-z]/g, '').length < 2)) {
            return message.reply("❌ Invalid word or sentence. Use 2-64 letters and spaces only.");
          }
          wordOrSentence = wordPart.toUpperCase();
        }
        
        // Validate hint length
        if (hint.length > 100) {
          return message.reply("❌ Hint too long. Maximum 100 characters.");
        }
      } else {
        // No hint, just validate the word
        const allowed = /^[A-Za-z ]{2,64}$/;
        if (!allowed.test(customInput) || (customInput.replace(/[^A-Za-z]/g, '').length < 2)) {
          return message.reply("❌ Invalid word or sentence. Use 2-64 letters and spaces only.");
        }
        wordOrSentence = customInput.toUpperCase();
      }
    }

    let word = wordOrSentence || DEFAULT_WORDS[Math.floor(Math.random() * DEFAULT_WORDS.length)];
    // Ensure word is valid and at least 2 letters
    if (!word || word.replace(/[^A-Z]/g, '').length < 2) {
      word = DEFAULT_WORDS[Math.floor(Math.random() * DEFAULT_WORDS.length)];
    }
    console.log('Starting game with word/sentence:', word);

    games.set(message.channel.id, {
      word,
      hint,
      sessions: {}, // per-user sessions for independent play
      publicKeypadMessageId: null,
      soloHardStopAt: Date.now() + SOLO_HARD_STOP_MS
    });

    const startMsg = await message.channel.send({
      content: [
        "🎮 **Pythman Started!**",
        `Word: \`${hideWord(word, [])}\``,
        "Click the button below to open your private keypad (only you can see it).",
        "⚠️ **Anti-spam:** 3-second cooldown between guesses, penalties for rapid guessing!"
      ].join('\n'),
      files: [getHangmanImage(0)],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('open_keypad').setLabel('Start').setStyle(ButtonStyle.Primary)
      )]
    });
    // No public keypad; users open their own via the button
    return;
  }

  // Stop pythman game
  if (message.content.startsWith('!pythman-stop')) {
    if (!isAdmin(guildId, message.author.id)) {
      return message.reply("❌ Only admins can stop games.");
    }
    if (!games.has(message.channel.id)) {
      return message.reply("⚠️ There is no active pythman game in this channel.");
    }
    games.delete(message.channel.id);
    return message.channel.send(`🛑 The pythman game has been stopped by an admin.`);
  }
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  const { commandName, options, guild, user, channelId } = interaction;
  if (!guild) {
    return interaction.reply({ content: 'This command can only be used in a server.', flags: 64 });
  }
  const guildId = guild.id;
  const serverData = getServerAdminData(guildId);

  if (commandName === 'pythman-start') {
    if (!isAdmin(guildId, user.id)) {
      return interaction.reply({ content: '❌ Only admins can start games.', flags: 64 });
    }
    const customInput = options.getString('custom');
    const hintInput = options.getString('hint');
    let wordOrSentence = null;
    let hint = '';
    
    if (customInput) {
      const allowed = /^[A-Za-z ]{2,64}$/;
      if (!allowed.test(customInput) || (customInput.replace(/[^A-Za-z]/g, '').length < 2)) {
        return interaction.reply({ content: '❌ Invalid word or sentence. Use 2-64 letters and spaces only.', flags: 64 });
      }
      wordOrSentence = customInput.toUpperCase();
    }
    
    if (hintInput) {
      if (hintInput.length > 100) {
        return interaction.reply({ content: '❌ Hint too long. Maximum 100 characters.', flags: 64 });
      }
      hint = hintInput;
    }
    let word = wordOrSentence || DEFAULT_WORDS[Math.floor(Math.random() * DEFAULT_WORDS.length)];
    if (!word || word.replace(/[^A-Z]/g, '').length < 2) {
      word = DEFAULT_WORDS[Math.floor(Math.random() * DEFAULT_WORDS.length)];
    }
    console.log('Starting game with word/sentence:', word);
    games.set(channelId, {
      word,
      hint,
      sessions: {}, // per-user sessions for independent play
      publicKeypadMessageId: null,
      soloHardStopAt: Date.now() + SOLO_HARD_STOP_MS
    });

    await interaction.reply({
      content: [
        "🎮 **Pythman Started!**",
        `Word: \`${hideWord(word, [])}\``,
        "Click the button below to open your private keypad (only you can see it).",
        "⚠️ **Anti-spam:** 3-second cooldown between guesses, penalties for rapid guessing!"
      ].join('\n'),
      files: [getHangmanImage(0)],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('open_keypad').setLabel('Start').setStyle(ButtonStyle.Primary)
      )]
    });
    // No public keypad; users open their own via the button
    if (wordOrSentence) {
      // Ephemeral confirmation to the admin/owner
      await interaction.followUp({
        content: `✅ Custom word/sentence set: \`${wordOrSentence}\``,
        flags: 64
      });
    }
    return;
  }

  if (commandName === 'pythman-stop') {
    try {
      await interaction.deferReply();
    if (!isAdmin(guildId, user.id)) {
        return interaction.editReply({ content: '❌ Only admins can stop games.' });
    }
    if (!games.has(channelId)) {
        return interaction.editReply({ content: '⚠️ There is no active pythman game in this channel.' });
    }
    games.delete(channelId);
      return interaction.editReply({ content: '🛑 The pythman game has been stopped by an admin.' });
    } catch (e) {
      console.error('slash stop error', e);
      if (!interaction.deferred && !interaction.replied) {
        return interaction.reply({ content: '⚠️ Stop failed. Try again.', flags: 64 });
      }
      return interaction.editReply({ content: '⚠️ Stop failed. Try again.' });
    }
  }

  if (commandName === 'pythman-help') {
    return interaction.reply({
      content: [
        '**Available commands:**',
        '',
        '/pythman-start [custom]                  - Start a new pythman game (admins only, custom optional)',
        '/pythman-stop                            - Stop the current pythman game (admins only)',
        '/pythman-help                            - Show this command list',
        '',
        '/pythman-team-start mode:[simultaneous|different_words] [custom] [hint] - Start a team lobby (admins only)',
        '  For different_words: [teama_word] [teama_hint] [teamb_word] [teamb_hint]',
        '/pythman-team-status                     - Show team lobby/game status',
        '/pythman-team-begin                      - Begin the team game (admins only)',
        '',
        '**Team Mode:** Players join teams by reacting to the lobby message with 🔵 (Team A) or 🔴 (Team B)'
      ].join('\n'),
      flags: 64
    });
  }

  // Slash: team start
  if (commandName === 'pythman-team-start') {
    if (!isAdmin(guildId, user.id)) {
      return interaction.reply({ content: '❌ Only admins can start team lobbies.', flags: 64 });
    }
    if (games.has(channelId)) {
      return interaction.reply({ content: '⚠️ A game or lobby is already active in this channel.', flags: 64 });
    }
    const modeArg = (interaction.options.getString('mode') || '').toLowerCase();
    let custom = interaction.options.getString('custom') || '';
    let hint = interaction.options.getString('hint') || '';
    let teamAWord = interaction.options.getString('teama_word') || '';
    let teamAHint = interaction.options.getString('teama_hint') || '';
    let teamBWord = interaction.options.getString('teamb_word') || '';
    let teamBHint = interaction.options.getString('teamb_hint') || '';
    if (!['simultaneous', 'different_words'].includes(modeArg)) {
      return interaction.reply({ content: '❌ mode must be one of: simultaneous, different_words', flags: 64 });
    }
    if (modeArg === 'simultaneous' && custom) {
      const allowed = /^[A-Za-z ]{2,64}$/;
      if (!allowed.test(custom) || (custom.replace(/[^A-Za-z]/g, '').length < 2)) {
        return interaction.reply({ content: '❌ Invalid custom word/sentence. Use 2-64 letters and spaces only.', flags: 64 });
      }
      custom = custom.toUpperCase();
    } else if (modeArg === 'different_words' && custom) {
      custom = '';
    }
    
    // Validate different_words mode custom words
    if (modeArg === 'different_words') {
      const allowed = /^[A-Za-z ]{2,64}$/;
      if (teamAWord && (!allowed.test(teamAWord) || (teamAWord.replace(/[^A-Za-z]/g, '').length < 2))) {
        return interaction.reply({ content: '❌ Invalid Team A word. Use 2-64 letters and spaces only.', flags: 64 });
      }
      if (teamBWord && (!allowed.test(teamBWord) || (teamBWord.replace(/[^A-Za-z]/g, '').length < 2))) {
        return interaction.reply({ content: '❌ Invalid Team B word. Use 2-64 letters and spaces only.', flags: 64 });
      }
      if (teamAWord && teamBWord && teamAWord.toUpperCase() === teamBWord.toUpperCase()) {
        return interaction.reply({ content: '❌ Team A and Team B words must be different.', flags: 64 });
      }
    }
    // Validate hint length
    if (hint && hint.length > 100) {
      return interaction.reply({ content: '❌ Hint too long. Maximum 100 characters.', flags: 64 });
    }
    // Create new team game instance
    const teamGame = new TeamHangmanGame(modeArg, {
      A: { name: 'Team A', players: [] },
      B: { name: 'Team B', players: [] }
    }, custom || null, hint || null, teamAWord || null, teamAHint || null, teamBWord || null, teamBHint || null);
    
    games.set(channelId, {
      mode: 'team',
      teamGame: teamGame,
      lobbyMessageId: null // Store the lobby message ID for reaction handling
    });
    
    // Send lobby message with reactions
    const lobbyMessage = await interaction.channel.send([
      `🧩 **Team Lobby Created!**`,
      `Mode: **${modeArg.toUpperCase()}**`,
      `Team size cap: **${TEAM_SIZE_LIMIT}** players per team`,
      ``,
      `🔵 **Team A** (0/${TEAM_SIZE_LIMIT})`,
      `🔴 **Team B** (0/${TEAM_SIZE_LIMIT})`,
      ``,
      `**React to join:**`,
      `🔵 Join Team A`,
      `🔴 Join Team B`,
      ``,
      `When ready, admin runs: \`!pythman-team-begin\``
    ].join('\n'));
    
    // Add reactions
    await lobbyMessage.react('🔵');
    await lobbyMessage.react('🔴');
    
    // Store the lobby message ID
    games.get(channelId).lobbyMessageId = lobbyMessage.id;
    
    return interaction.reply({
      content: '✅ Team lobby created! Check the message above to join teams.',
      ephemeral: true
    });
  }



  // Slash: team status
  if (commandName === 'pythman-team-status') {
    const game = games.get(channelId);
    if (!game || game.mode !== 'team') {
      return interaction.reply({ content: '⚠️ No active team lobby/game in this channel.', flags: 64 });
    }
    
    const teamGame = game.teamGame;
    const status = teamGame.getStatus();
    
    if (status.type === 'lobby') {
      return interaction.reply({
        content: [
          '👥 Team Lobby:',
          `🔵 ${status.teams.A.name} (${status.teams.A.players}/${TEAM_SIZE_LIMIT})`,
          `🔴 ${status.teams.B.name} (${status.teams.B.players}/${TEAM_SIZE_LIMIT})`,
          'React to the lobby message with 🔵 (Team A) or 🔴 (Team B) to join.'
        ].join('\n')
      });
    }
    
    if (status.type === 'simultaneous') {
      return interaction.reply({
        content: [
          '⚔️ Team Game (Simultaneous)',
          `Word: \`${status.word}\``,
          `Revealed letters: ${status.guessed.join(', ') || 'None'}`,
          `🔵 ${status.teams.A.name} — Score: ${status.teams.A.score}, Correct: ${status.teams.A.correctGuesses}, Total: ${status.teams.A.totalGuesses}, Attempts: ${status.teams.A.attempts}`,
          `🔴 ${status.teams.B.name} — Score: ${status.teams.B.score}, Correct: ${status.teams.B.correctGuesses}, Total: ${status.teams.B.totalGuesses}, Attempts: ${status.teams.B.attempts}`,
        ].filter(line => line !== '').join('\n')
      });
    } else {
      return interaction.reply({
        content: [
          '🏁 Team Game (Different Words)',
          `🔵 ${status.teams.A.name} — Attempts: ${status.teams.A.attempts}`,
          `🔴 ${status.teams.B.name} — Attempts: ${status.teams.B.attempts}`,
        ].filter(line => line !== '').join('\n')
      });
    }
  }

  // Slash: team begin
  if (commandName === 'pythman-team-begin') {
    if (!isAdmin(guildId, user.id)) {
      return interaction.reply({ content: '❌ Only admins can begin the team game.', flags: 64 });
    }
    const game = games.get(channelId);
    if (!game || game.mode !== 'team') {
      return interaction.reply({ content: '⚠️ No active team lobby to begin.', flags: 64 });
    }
    
    const teamGame = game.teamGame;
    if (teamGame.status !== 'lobby') {
      return interaction.reply({ content: '⚠️ No active team lobby to begin.', flags: 64 });
    }
    
    if (teamGame.teams.A.players.length === 0 || teamGame.teams.B.players.length === 0) {
      return interaction.reply({ content: '❌ Need at least 1 player on each team to begin.', flags: 64 });
    }
    
    // Start the team game
    teamGame.start();
    console.log('Starting TEAM game with mode:', teamGame.mode);
    
    // Initialize inactivity tracking
    const resetActivity = () => { const g = games.get(channelId); if (g) g.lastActivityAt = Date.now(); };
    resetActivity();
    // Inactive auto-end checker
    const gref = games.get(channelId);
    if (gref && gref.inactiveChecker) clearInterval(gref.inactiveChecker);
    if (gref) {
      gref.inactiveChecker = setInterval(() => {
        const current = games.get(channelId);
        if (!current) { clearInterval(gref.inactiveChecker); return; }
        if (!current.lastActivityAt) return;
        
        // Use team-specific timeout for team games
        const timeoutMs = current.mode === 'team' ? TEAM_INACTIVE_END_MS : INACTIVE_END_MS;
        
        if (Date.now() - current.lastActivityAt > timeoutMs) {
          if (teamGame.turnTimer) { clearTimeout(teamGame.turnTimer); teamGame.turnTimer = null; }
          clearInterval(current.inactiveChecker);
          
          // For team games, determine winner based on current status
          if (current.mode === 'team' && current.teamGame) {
            const summary = current.teamGame.generateSummary();
            const winnerMsg = [
              `⏰ Game ended due to inactivity (60 minutes)`,
              ``,
              `🏆 ${summary.result}`,
              ``,
              `**${summary.teams.A.name}:** ${summary.teams.A.solveTime}`,
              `**${summary.teams.B.name}:** ${summary.teams.B.solveTime}`,
              ``,
              `Total game time: ${formatDuration(summary.duration)}`
            ].join('\n');
            interaction.channel.send(winnerMsg);
          } else {
            interaction.channel.send('⏰ Game ended due to inactivity.');
          }
          
          games.delete(channelId);
        }
      }, 15 * 1000);
    }
    
    // Do NOT create public keypads. Provide per-user ephemeral open button.
    await interaction.reply({
      content: '🚀 Team game started! Click “Team Start” to open your private team keypad.',
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('open_team_keypad').setLabel('Team Start').setStyle(ButtonStyle.Primary)
      )]
    });
    return;
  }
});

// Handle button interactions (letter keypad)
client.on('interactionCreate', async interaction => {
  if (!interaction.isButton()) return;
  const customId = interaction.customId;
    // Open private team keypad
    if (customId === 'open_team_keypad') {
      try {
        const game = games.get(interaction.channelId);
        if (!game || game.mode !== 'team') {
          if (interaction.deferred || interaction.replied) {
            return interaction.editReply({ content: '❌ No active team game here.', components: [] });
          }
          return interaction.reply({ content: '❌ No active team game here.', ephemeral: true });
        }
      const teamGame = game.teamGame;
      if (!teamGame) {
        if (interaction.deferred || interaction.replied) {
          return interaction.editReply({ content: '❌ No team game found.', components: [] });
        }
        return interaction.reply({ content: '❌ No team game found.', ephemeral: true });
      }
      if (teamGame.status !== 'active') {
        if (interaction.deferred || interaction.replied) {
          return interaction.editReply({ content: '⚠️ Team game not active yet. Use !pythman-team-begin to start the game.', components: [] });
        }
        return interaction.reply({ content: '⚠️ Team game not active yet. Use !pythman-team-begin to start the game.', ephemeral: true });
      }
      const userId = interaction.user.id;
      const userTeam = teamGame.teams.A.players.includes(userId) ? 'A'
        : teamGame.teams.B.players.includes(userId) ? 'B' : null;
      if (!userTeam) {
        if (interaction.deferred || interaction.replied) {
          return interaction.editReply({ content: '❌ You are not on a team.', components: [] });
        }
        return interaction.reply({ content: '❌ You are not on a team.', ephemeral: true });
      }
      const teamGuessed = teamGame.guessedByTeam[userTeam];
      const teamWord = teamGame.mode === 'different_words' ? teamGame.words[userTeam] : teamGame.word;
      
      // Check if game has started (word assigned)
      if (!teamWord) {
        return interaction.reply({ content: '⚠️ Game not started yet. Use !pythman-team-begin to start the game.', ephemeral: true });
      }
      
      // Get the appropriate hint for the team
      const teamHint = teamGame.mode === 'different_words' ? teamGame.hints[userTeam] : teamGame.hint;
      
      const status = [
        `Team: ${teamGame.teams[userTeam].name}`,
        teamHint ? `Hint: **${teamHint}**` : '',
        `Word: \`${teamGame.hideWord(teamWord, teamGuessed)}\``,
        `Your guesses: ${teamGuessed.join(', ') || 'None'}`,
        `Attempts left: ${teamGame.teams[userTeam].attempts}`
      ].filter(line => line !== '').join('\n');
      // initialize per-user page storage
      game.teamUserPages = game.teamUserPages || {};
      if (!game.teamUserPages[userId]) game.teamUserPages[userId] = 1;
      // Use the exact same logic as standalone mode
      const session = {
        guessed: teamGuessed || [],
        page: game.teamUserPages[userId] || 1
      };
      
      // Safety checks
      if (!userId) {
        console.error('No userId provided to buildEphemeralKeypadComponents');
        return interaction.reply({ content: '❌ Error: No user ID found.', ephemeral: true });
      }
      if (!session.guessed || !Array.isArray(session.guessed)) {
        console.error('Invalid guessed array:', session.guessed);
        return interaction.reply({ content: '❌ Error: Invalid game state.', ephemeral: true });
      }
      
      // Debug logging
      console.log('Team keypad debug:', {
        userId,
        userTeam,
        teamGuessed: teamGuessed.length,
        page: session.page,
        teamGameMode: teamGame.mode,
        teamGameStatus: teamGame.status
      });
      
      // mark activity
      game.lastActivityAt = Date.now();
      
      // Build the keypad components
      const buttonRows = buildEphemeralKeypadComponents(userId, session);
      
      // Debug logging for keypad
      console.log('Keypad components built:', {
        buttonRows: buttonRows.length,
        totalComponents: buttonRows.reduce((sum, row) => sum + row.components.length, 0)
      });
      
      try {
        return await interaction.reply({ content: status, components: buttonRows, ephemeral: true });
      } catch (error) {
        console.error('Team keypad reply failed:', error);
        return interaction.reply({ content: '❌ Failed to open keypad. Please try again.', ephemeral: true });
      }
      } catch (error) {
        console.error('Team keypad handler crashed:', error);
        try {
          return interaction.reply({ content: '❌ An error occurred. Please try again.', ephemeral: true });
        } catch (e) {
          console.error('Fallback reply also failed:', e);
        }
      }
    }

    // Team ephemeral keypad guess (using standalone-style custom IDs)
    if (customId.startsWith('user_guess_') && games.get(interaction.channelId)?.mode === 'team') {
      try {
        const parts = customId.split('_');
        // user_guess_{userId}_{letter}
        if (parts.length !== 4) return;
        const targetUserId = parts[2];
        const letter = parts[3];
        if (interaction.user.id !== targetUserId) {
          return interaction.reply({ content: '❌ This is not your keypad.', ephemeral: true });
        }
      const game = games.get(interaction.channelId);
      if (!game || game.mode !== 'team') {
        return interaction.reply({ content: '❌ No active team game here.', ephemeral: true });
      }
      const teamGame = game.teamGame;
      if (!teamGame || teamGame.status !== 'active') {
        return interaction.reply({ content: '⚠️ Team game not active yet.', ephemeral: true });
      }
      const userTeam = teamGame.teams.A.players.includes(interaction.user.id) ? 'A'
        : teamGame.teams.B.players.includes(interaction.user.id) ? 'B' : null;
      if (!userTeam) {
        return interaction.reply({ content: '❌ You are not on a team.', ephemeral: true });
      }
      // Anti-brute force
      const rateLimitCheck = checkGuessRateLimit(interaction.user.id);
      if (!rateLimitCheck.allowed) {
        return interaction.reply({ content: rateLimitCheck.reason, ephemeral: true });
      }
      recordGuess(interaction.user.id);
      
      // Route to correct handler
      let result;
      if (teamGame.mode === 'different_words') {
        result = teamGame.handleDifferentWordsGuess(userTeam, letter, interaction.user.id);
    } else {
        result = teamGame.handleSimultaneousGuess(userTeam, letter, interaction.user.id);
      }
      if (!result.success) {
        game.lastActivityAt = Date.now();
        if (interaction.deferred || interaction.replied) {
          return interaction.editReply({ content: result.reason, components: [] });
        }
        return interaction.reply({ content: result.reason, ephemeral: true });
      }

      // Build updated ephemeral keypad using standalone-style
      const teamGuessed = teamGame.guessedByTeam[userTeam];
      const teamWord = teamGame.mode === 'different_words' ? teamGame.words[userTeam] : teamGame.word;
      game.teamUserPages = game.teamUserPages || {};
      if (!game.teamUserPages[interaction.user.id]) game.teamUserPages[interaction.user.id] = 1;
      
      const session = {
        guessed: teamGuessed,
        page: game.teamUserPages[interaction.user.id]
      };
      const rows = buildEphemeralKeypadComponents(interaction.user.id, session);
      
      // Get the appropriate hint for the team
      const teamHint = teamGame.mode === 'different_words' ? teamGame.hints[userTeam] : teamGame.hint;
      
      const status = [
        `Team: ${teamGame.teams[userTeam].name}`,
        teamHint ? `Hint: **${teamHint}**` : '',
        `Word: \`${teamGame.hideWord(teamWord, teamGuessed)}\``,
        `Your guesses: ${teamGuessed.join(', ') || 'None'}`,
        `Attempts left: ${teamGame.teams[userTeam].attempts}`
      ].filter(line => line !== '').join('\n');


      // Handle team out of attempts (game continues for other team)
      if (result.teamOut) {
        const fileImg = getHangmanImage(6 - teamGame.teams[userTeam].attempts);
        const teamOutStatus = [
          `💀 Your team is out of attempts!`,
          `Word was: ${teamWord}`,
          `The game continues for the other team.`
        ].join('\n');
        if (interaction.deferred || interaction.replied) {
          return interaction.editReply({ content: teamOutStatus, components: [], files: [fileImg] });
        }
        return interaction.reply({ content: teamOutStatus, components: [], files: [fileImg], ephemeral: true });
      }

      // Handle team solved their word (game continues for other team)
      if (result.teamSolved) {
        const fileImg = getHangmanImage(6 - teamGame.teams[userTeam].attempts, true);
        const teamSolvedStatus = [
          `🎉 Your team solved their word!`,
          `Word: \`${teamWord}\``,
          `The other team can still try to solve their word.`
        ].join('\n');
        if (interaction.deferred || interaction.replied) {
          return interaction.editReply({ content: teamSolvedStatus, components: [], files: [fileImg] });
        }
        return interaction.reply({ content: teamSolvedStatus, components: [], files: [fileImg], ephemeral: true });
      }

      // Win/Lose announcements (game completely finished)
      if (result.won || result.lost) {
        // clear timers
        if (teamGame.turnTimer) { clearTimeout(teamGame.turnTimer); teamGame.turnTimer = null; }
        if (game.inactiveChecker) { clearInterval(game.inactiveChecker); game.inactiveChecker = null; }
        games.delete(interaction.channelId);
        const summary = teamGame.generateSummary();
        const finalMsg = [
          `🏆 ${summary.result}`,
          ``,
          `**${summary.teams.A.name}:** ${summary.teams.A.solveTime}`,
          `**${summary.teams.B.name}:** ${summary.teams.B.solveTime}`,
          ``,
          `Total game time: ${formatDuration(summary.duration)}`
        ].join('\n');
        // Update or reply ephemerally to avoid failure
        const fileImg = getHangmanImage(result.won ? (6 - teamGame.teams[userTeam].attempts) : 6, !!result.won, !!result.lost);
        const endStatus = result.won ? [
          `🎉 Your team solved it!`,
          `Word: \`${teamWord}\``
        ].join('\n') : [
          `💀 Out of attempts.`,
          `Word was: ${teamWord}`
        ].join('\n');
        if (interaction.deferred || interaction.replied) {
          try { await interaction.editReply({ content: endStatus, components: [], files: [fileImg] }); } catch {}
    } else {
          try { await interaction.reply({ content: endStatus, components: [], files: [fileImg], ephemeral: true }); } catch { try { await interaction.deferUpdate(); } catch {} }
        }
        await interaction.channel.send({ content: finalMsg, files: [fileImg] });
        return;
      }

      const fileImgOngoing = getHangmanImage(6 - teamGame.teams[userTeam].attempts);
      game.lastActivityAt = Date.now();
      if (interaction.deferred || interaction.replied) {
        return interaction.editReply({ content: status, components: rows, files: [fileImgOngoing] });
      }
      return interaction.reply({ content: status, components: rows, files: [fileImgOngoing], ephemeral: true });
      } catch (error) {
        console.error('Team guess handler crashed:', error);
        try {
          return interaction.reply({ content: '❌ An error occurred while processing your guess.', ephemeral: true });
        } catch (e) {
          console.error('Fallback reply also failed:', e);
        }
      }
    }

    // Team ephemeral keypad pagination (using standalone-style custom IDs)
    if (customId.startsWith('user_page_') && games.get(interaction.channelId)?.mode === 'team') {
      const parts = customId.split('_');
      // user_page_{userId}_{page}
      if (parts.length !== 4) return;
      const targetUserId = parts[2];
      const pageNum = parts[3] === '2' ? 2 : 1;
      if (interaction.user.id !== targetUserId) {
        return interaction.reply({ content: '❌ This is not your keypad.', ephemeral: true });
      }
      const game = games.get(interaction.channelId);
      if (!game || game.mode !== 'team') {
        return interaction.reply({ content: '❌ No active team game here.', ephemeral: true });
      }
      const teamGame = game.teamGame;
      if (!teamGame || teamGame.status !== 'active') {
        return interaction.reply({ content: '⚠️ Team game not active yet.', ephemeral: true });
      }
      const userTeam = teamGame.teams.A.players.includes(interaction.user.id) ? 'A'
        : teamGame.teams.B.players.includes(interaction.user.id) ? 'B' : null;
      if (!userTeam) {
        return interaction.reply({ content: '❌ You are not on a team.', ephemeral: true });
      }
      game.teamUserPages = game.teamUserPages || {};
      game.teamUserPages[interaction.user.id] = pageNum;
      const teamGuessed = teamGame.guessedByTeam[userTeam];
      const teamWord = teamGame.mode === 'different_words' ? teamGame.words[userTeam] : teamGame.word;
      
      // Use standalone-style keypad building
      const session = {
        guessed: teamGuessed,
        page: pageNum
      };
      const rows = buildEphemeralKeypadComponents(interaction.user.id, session);
      
      // Get the appropriate hint for the team
      const teamHint = teamGame.mode === 'different_words' ? teamGame.hints[userTeam] : teamGame.hint;
      
      const status = [
        `Team: ${teamGame.teams[userTeam].name}`,
        teamHint ? `Hint: **${teamHint}**` : '',
        `Word: \`${teamGame.hideWord(teamWord, teamGuessed)}\``,
        `Your guesses: ${teamGuessed.join(', ') || 'None'}`,
        `Attempts left: ${teamGame.teams[userTeam].attempts}`
      ].filter(line => line !== '').join('\n');
      const img = getHangmanImage(6 - teamGame.teams[userTeam].attempts);
      game.lastActivityAt = Date.now();
      return interaction.update({ content: status, components: rows, files: [img] });
    }
  
  let letter, game, userTeam;
  
  // Handle opening private keypad
  if (customId === 'open_keypad') {
    const game = games.get(interaction.channelId);
    if (!game || game.word == null || game.sessions == null) {
      return interaction.reply({ content: '❌ No active individual game here.', ephemeral: true });
    }
    if (!game.sessions[interaction.user.id]) {
      game.sessions[interaction.user.id] = { guessed: [], attempts: 6, keypadMessageId: null, startedAt: Date.now(), solved: false, finished: false };
      // Notify admins in-channel who started a session
      try {
        await interaction.channel.send(`👤 <@${interaction.user.id}> started a session.`);
      } catch (e) { console.error('notify start error', e); }
    }
    // Build fresh private keypad as ephemeral (paginated for U–Z)
    const session = game.sessions[interaction.user.id];
    session.page = 1;
    const buttonRows = buildEphemeralKeypadComponents(interaction.user.id, session);
    const status = [
      game.hint ? `Hint: **${game.hint}**` : '',
      `Word: \`${hideWord(game.word, session.guessed)}\``,
      `Guessed: ${session.guessed.join(', ') || 'None'}`,
      `Attempts left: ${session.attempts}`
    ].filter(line => line !== '').join('\n');
    const wrongGuesses = 6 - session.attempts;
    return interaction.reply({ content: status, components: buttonRows, files: [getHangmanImage(wrongGuesses)], ephemeral: true });
  }

  // Handle team-specific keypad guesses
  if (customId.startsWith('team_guess_')) {
    const parts = customId.split('_');
    if (parts.length !== 4) return;
    
    const teamKey = parts[2];
    letter = parts[3];
    game = games.get(interaction.channelId);
    
    if (!game || game.mode !== 'team') {
      return interaction.reply({ content: '❌ Invalid team game state.', ephemeral: true });
    }
    
    const teamGame = game.teamGame;
    if (teamGame.mode !== 'different_words') {
      return interaction.reply({ content: '❌ Invalid team game mode.', ephemeral: true });
    }
    
    // Determine user's team
    userTeam = teamGame.teams.A.players.includes(interaction.user.id) ? 'A'
      : teamGame.teams.B.players.includes(interaction.user.id) ? 'B' : null;
    
    if (!userTeam) {
      return interaction.reply({ content: '❌ You must join a team to guess.', ephemeral: true });
    }
    
    if (userTeam !== teamKey) {
      return interaction.reply({ content: '❌ You can only use your own team\'s keypad.', ephemeral: true });
    }
    
    if (teamGame.status !== 'active') {
      return interaction.reply({ content: '⚠️ The team game has not started yet.', ephemeral: true });
    }
    // Hard stop check like standalone
    if (teamGame.isHardStopped()) {
      games.delete(interaction.channelId);
      return interaction.reply({ content: '⏰ Game ended (time limit reached).', ephemeral: true });
    }
    
    // Anti-brute force check
    const rateLimitCheck = checkGuessRateLimit(interaction.user.id);
    if (!rateLimitCheck.allowed) {
      return interaction.reply({ content: rateLimitCheck.reason, ephemeral: true });
    }
    
    // Record guess timestamp
    recordGuess(interaction.user.id);
    
    // Handle the guess using the new class
    const result = teamGame.handleDifferentWordsGuess(userTeam, letter, interaction.user.id);
    // Activity tracking
    game.lastActivityAt = Date.now();
    
    if (!result.success) {
      return interaction.reply({ content: result.reason, ephemeral: true });
    }
    
    if (result.won) {
      games.delete(interaction.channelId);
      const summary = teamGame.generateSummary();
      return interaction.channel.send({
        content: [
          `🏆 ${summary.result}`,
          ``,
          `**${summary.teams.A.name}:** ${summary.teams.A.solveTime}`,
          `**${summary.teams.B.name}:** ${summary.teams.B.solveTime}`,
          ``,
          `Total game time: ${formatDuration(summary.duration)}`
        ].join('\n'),
        files: [getHangmanImage(6 - teamGame.teams[userTeam].attempts, true)]
      });
    }
    
    if (result.lost) {
      games.delete(interaction.channelId);
      const summary = teamGame.generateSummary();
      return interaction.channel.send({
        content: [
          `💀 ${summary.result}`,
          ``,
          `**${summary.teams.A.name}:** ${summary.teams.A.solveTime}`,
          `**${summary.teams.B.name}:** ${summary.teams.B.solveTime}`,
          ``,
          `Total game time: ${formatDuration(summary.duration)}`
        ].join('\n'),
        files: [getHangmanImage(6, false, true)]
      });
    }
    
    // Update both team keypads
    if (game.keypadMessageId && game.keypadMessageId.A && game.keypadMessageId.B) {
      try {
        const keypadA = await interaction.channel.messages.fetch(game.keypadMessageId.A);
        const keypadB = await interaction.channel.messages.fetch(game.keypadMessageId.B);
        if (keypadA) await updateTeamKeypad(keypadA, teamGame, 'A');
        if (keypadB) await updateTeamKeypad(keypadB, teamGame, 'B');
      } catch (error) {
        console.error('Error updating team keypads:', error);
      }
    }
    
    // Acknowledge interaction to avoid 'interaction failed'
    try { await interaction.deferUpdate(); } catch (e) {}
    
    // Get updated status
    const status = teamGame.getStatus();
    
    // Update public banner
    return interaction.channel.send({
      content: [
        `Teams are independent - both can guess freely`,
        `🔵 ${status.teams.A.name} — Attempts: ${status.teams.A.attempts}`,
        `🔴 ${status.teams.B.name} — Attempts: ${status.teams.B.attempts}`
      ].join('\n'),
      files: [getHangmanImage(6 - teamGame.teams[userTeam].attempts)]
    });
  }
  
  // Handle regular keypad guesses (simultaneous team games)
  if (customId.startsWith('guess_')) {
    letter = customId.replace('guess_', '');
    game = games.get(interaction.channelId);
    
    if (!game) {
      return interaction.reply({ content: '❌ No active game in this channel.', ephemeral: true });
    }
    
    // Check if letter already guessed
    if (game.guessed.includes(letter)) {
      return interaction.reply({ content: '⚠️ This letter has already been guessed!', ephemeral: true });
    }
    
    // Anti-brute force check
    const rateLimitCheck = checkGuessRateLimit(interaction.user.id);
    if (!rateLimitCheck.allowed) {
      return interaction.reply({ content: rateLimitCheck.reason, ephemeral: true });
    }
    
    // Cooldown check (individual games only)
    if (game.mode !== 'team') {
      if (!isAdmin(interaction.guildId, interaction.user.id)) {
        if (cooldowns.has(interaction.user.id) && cooldowns.get(interaction.user.id) > Date.now()) {
          const remaining = Math.ceil((cooldowns.get(interaction.user.id) - Date.now()) / (1000 * 60 * 60));
          return interaction.reply({ content: `⌛ You're on cooldown for ${remaining} more hours.`, ephemeral: true });
        }
      }
    }
    
    // Team mode handling
    if (game.mode === 'team') {
      // Determine user's team
      const teamGame = game.teamGame;
      userTeam = teamGame.teams.A.players.includes(interaction.user.id) ? 'A'
        : teamGame.teams.B.players.includes(interaction.user.id) ? 'B' : null;
      if (!userTeam) {
        return interaction.reply({ content: '❌ You must join a team to guess.', ephemeral: true });
      }
      if (teamGame.status !== 'active') {
        return interaction.reply({ content: '⚠️ The team game has not started yet.', ephemeral: true });
      }
      // Hard stop check
      if (teamGame.isHardStopped()) {
        games.delete(interaction.channelId);
        return interaction.reply({ content: '⏰ Game ended (time limit reached).', ephemeral: true });
      }
      
      // Record guess timestamp
      recordGuess(interaction.user.id);
      
      if (teamGame.mode === 'simultaneous') {
        // Handle the guess using the new class
        const result = teamGame.handleSimultaneousGuess(userTeam, letter, interaction.user.id);
        
        if (!result.success) {
          return interaction.reply({ content: result.reason, ephemeral: true });
        }
        
        if (result.won) {
          games.delete(interaction.channelId);
          const summary = teamGame.generateSummary();
          try { if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate(); } catch (e) {}
          return interaction.channel.send({
            content: [
              `🏆 ${summary.result}`,
              ``,
              `**${summary.teams.A.name}:** ${summary.teams.A.solveTime}`,
              `**${summary.teams.B.name}:** ${summary.teams.B.solveTime}`,
              ``,
              `Total game time: ${formatDuration(summary.duration)}`
            ].join('\n'),
            files: [getHangmanImage(6 - teamGame.teams[userTeam].attempts, true)]
          });
        }
        
        if (result.lost) {
          games.delete(interaction.channelId);
          try { if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate(); } catch (e) {}
          return interaction.channel.send({
            content: [
              `💀 No attempts left!`,
              `The word was: ${teamGame.word}`
            ].join('\n'),
            files: [getHangmanImage(6, false, true)]
          });
        }
        
        // Update keypad
        if (game.keypadMessageId) {
          try {
            const keypadMessage = await interaction.channel.messages.fetch(game.keypadMessageId);
            if (keypadMessage) {
              await updateKeypad(keypadMessage, teamGame);
            }
          } catch (error) {
            console.error('Error updating keypad:', error);
          }
        }
        
        // Acknowledge interaction to avoid 'interaction failed'
        try { if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate(); } catch (e) {}
        
        // Get updated status
        const status = teamGame.getStatus();
        
        // Update status
        return interaction.channel.send({
          content: [
            `Word: \`${status.word}\``,
            `Guessed: ${status.guessed.join(', ')}`,
            `Attempts left: ${teamGame.teams[userTeam].attempts}`,
            `Last guess by ${status.teams[userTeam].name}`
          ].join('\n'),
          files: [getHangmanImage(6 - teamGame.teams[userTeam].attempts)]
        });
      }
    }
    
    // Individual games now use per-user keypads; ignore here
    return;
  }

  // Handle private keypad pagination (A–T / U–Z)
  if (customId.startsWith('user_page_')) {
    const parts = customId.split('_');
    if (parts.length !== 4) return;
    const targetUserId = parts[2];
    const pageNum = parts[3] === '2' ? 2 : 1;

    const game = games.get(interaction.channelId);
    if (!game || !game.sessions) {
      return interaction.reply({ content: '❌ No active individual game here.', ephemeral: true });
    }
    if (interaction.user.id !== targetUserId) {
      return interaction.reply({ content: '❌ This is not your keypad.', ephemeral: true });
    }
    const session = game.sessions[targetUserId] || (game.sessions[targetUserId] = { guessed: [], attempts: 6, page: 1 });
    session.page = pageNum;

    const components = buildEphemeralKeypadComponents(targetUserId, session);
    const status = [
      `Word: \`${hideWord(game.word, session.guessed)}\``,
      `Guessed: ${session.guessed.join(', ') || 'None'}`,
      `Attempts left: ${session.attempts}`
    ].join('\n');
    const wrongGuesses = 6 - session.attempts;
    // Edit the ephemeral message in-place
    return interaction.update({ content: status, components, files: [getHangmanImage(wrongGuesses)] });
  }

  // Handle clicks on the public keypad for individual mode
  if (customId.startsWith('public_guess_')) {
    const letterUser = customId.replace('public_guess_', '');
    const game = games.get(interaction.channelId);
    if (!game || !game.sessions || !game.word) {
      return interaction.reply({ content: '❌ No active individual game here.', ephemeral: true });
    }

    // Init session and keypad if missing
    const userId = interaction.user.id;
    const session = game.sessions[userId] || (game.sessions[userId] = { guessed: [], attempts: 6, keypadMessageId: null, startedAt: Date.now(), solved: false, finished: false });
    // We will respond ephemerally with a private keypad; no need to create a channel message

    // Anti-brute force check
    const rateLimitCheck = checkGuessRateLimit(userId);
    if (!rateLimitCheck.allowed) {
      return interaction.reply({ content: rateLimitCheck.reason, ephemeral: true });
    }
    if (session.guessed.includes(letterUser)) {
      return interaction.reply({ content: '⚠️ You already guessed that letter.', ephemeral: true });
    }

    // Record guess timestamp
    recordGuess(userId);
    session.guessed.push(letterUser);
    let attemptsLost = 0;
    if (!game.word.includes(letterUser)) {
      session.attempts -= 1;
      attemptsLost = 1;
      if (rateLimitCheck.penalty > 0) {
        session.attempts -= rateLimitCheck.penalty;
        attemptsLost += rateLimitCheck.penalty;
      }
    }

    const revealedWord = hideWord(game.word, session.guessed);
    const wrongGuesses = 6 - session.attempts;

    // Build private keypad components for this user (keep current page)
    const buttonRows = buildEphemeralKeypadComponents(interaction.user.id, session);

    // Win/lose handling
    if (onlyLetters(revealedWord) === onlyLetters(game.word)) {
      session.solved = true;
      session.solved = true;
      session.finished = true;
      session.finishedAt = Date.now();
      const status = [
        `🎉 **You solved it!**`,
        `Word: \`${game.word}\``,
        `Attempts left: ${session.attempts}`
      ].join('\n');
      const res = await interaction.reply({ content: status, components: [], files: [getHangmanImage(wrongGuesses, true)], ephemeral: true });
      const g = games.get(interaction.channelId);
      if (g && allSoloSessionsFinished(g) && (!g.mode || g.mode !== 'team')) {
        await postSoloSummary(interaction.channel, g);
        games.delete(interaction.channelId);
      }
      return res;
    }
    if (session.attempts <= 0) {
      session.finished = true;
      session.finishedAt = Date.now();
      const status = [
        `💀 **Out of attempts.**`,
        `Word was: ${game.word}`
      ].join('\n');
      const res = await interaction.reply({ content: status, components: [], files: [getHangmanImage(6, false, true)], ephemeral: true });
      const g = games.get(interaction.channelId);
      if (g && allSoloSessionsFinished(g) && (!g.mode || g.mode !== 'team')) {
        await postSoloSummary(interaction.channel, g);
        games.delete(interaction.channelId);
      }
      return res;
    }

    const status = [
      game.hint ? `Hint: **${game.hint}**` : '',
      `Word: \`${hideWord(game.word, session.guessed)}\``,
      `Guessed: ${session.guessed.join(', ') || 'None'}`,
      `Attempts left: ${session.attempts}`
    ].filter(line => line !== '').join('\n');
    // Hard stop check
    if (game.soloHardStopAt && Date.now() > game.soloHardStopAt) {
      games.delete(interaction.channelId);
      return interaction.reply({ content: '⏰ Game ended (time limit reached).', ephemeral: true });
    }
    return interaction.reply({ content: status, components: buttonRows, files: [getHangmanImage(wrongGuesses)], ephemeral: true });
  }
  // Handle user-specific guesses for individual mode
  if (customId.startsWith('user_guess_')) {
    const parts = customId.split('_');
    if (parts.length !== 4) return;
    const targetUserId = parts[2];
    const letterUser = parts[3];

    const game = games.get(interaction.channelId);
    if (!game || !game.sessions) {
      return interaction.reply({ content: '❌ No active individual game here.', ephemeral: true });
    }
    if (interaction.user.id !== targetUserId) {
      return interaction.reply({ content: '❌ This is not your keypad.', ephemeral: true });
    }
    const session = game.sessions[targetUserId] || (game.sessions[targetUserId] = { guessed: [], attempts: 6, keypadMessageId: null, startedAt: Date.now(), solved: false, finished: false });
    if (!session.startedAt) session.startedAt = Date.now();

    // Anti-brute force check
    const rateLimitCheck = checkGuessRateLimit(interaction.user.id);
    if (!rateLimitCheck.allowed) {
      return interaction.reply({ content: rateLimitCheck.reason, ephemeral: true });
    }

    if (session.guessed.includes(letterUser)) {
      return interaction.reply({ content: '⚠️ You already guessed that letter.', ephemeral: true });
    }

    // Record guess timestamp
    recordGuess(interaction.user.id);

    session.guessed.push(letterUser);
    let attemptsLost = 0;
    if (!game.word.includes(letterUser)) {
      session.attempts -= 1;
      attemptsLost = 1;
      if (rateLimitCheck.penalty > 0) {
        session.attempts -= rateLimitCheck.penalty;
        attemptsLost += rateLimitCheck.penalty;
      }
    }

    const revealedWord = hideWord(game.word, session.guessed);
    const wrongGuesses = 6 - session.attempts;

    // Build ephemeral updated keypad (keep current page)
    const buttonRows = buildEphemeralKeypadComponents(interaction.user.id, session);

    // Win/lose handling per user session
    if (onlyLetters(revealedWord) === onlyLetters(game.word)) {
      session.finished = true;
      session.finishedAt = Date.now();
      const status = [
        `🎉 **You solved it!**`,
        `Word: \`${game.word}\``,
        `Attempts left: ${session.attempts}`
      ].join('\n');
      if (interaction.deferred || interaction.replied) {
        const res = await interaction.editReply({ content: status, components: [], files: [getHangmanImage(wrongGuesses, true)] });
        const g = games.get(interaction.channelId);
        if (g && allSoloSessionsFinished(g) && (!g.mode || g.mode !== 'team')) {
          await postSoloSummary(interaction.channel, g);
          games.delete(interaction.channelId);
        }
        return res;
      }
      const res = await interaction.reply({ content: status, components: [], files: [getHangmanImage(wrongGuesses, true)], ephemeral: true });
      const g = games.get(interaction.channelId);
      if (g && allSoloSessionsFinished(g) && (!g.mode || g.mode !== 'team')) {
        await postSoloSummary(interaction.channel, g);
        games.delete(interaction.channelId);
      }
      return res;
    }
    if (session.attempts <= 0) {
      session.finished = true;
      session.finishedAt = Date.now();
      const status = [
        `💀 **Out of attempts.**`,
        `Word was: ${game.word}`
      ].join('\n');
      if (interaction.deferred || interaction.replied) {
        const res = await interaction.editReply({ content: status, components: [], files: [getHangmanImage(6, false, true)] });
        const g = games.get(interaction.channelId);
        if (g && allSoloSessionsFinished(g) && (!g.mode || g.mode !== 'team')) {
          await postSoloSummary(interaction.channel, g);
          games.delete(interaction.channelId);
        }
        return res;
      }
      const res = await interaction.reply({ content: status, components: [], files: [getHangmanImage(6, false, true)], ephemeral: true });
      const g = games.get(interaction.channelId);
      if (g && allSoloSessionsFinished(g) && (!g.mode || g.mode !== 'team')) {
        await postSoloSummary(interaction.channel, g);
        games.delete(interaction.channelId);
      }
      return res;
    }

    const status = [
      `Word: \`${hideWord(game.word, session.guessed)}\``,
      `Guessed: ${session.guessed.join(', ') || 'None'}`,
      `Attempts left: ${session.attempts}`
    ].join('\n');
    // Hard stop check
    if (game.soloHardStopAt && Date.now() > game.soloHardStopAt) {
      games.delete(interaction.channelId);
      if (interaction.deferred || interaction.replied) {
        return interaction.editReply({ content: '⏰ Game ended (time limit reached).', components: [] });
      }
      return interaction.reply({ content: '⏰ Game ended (time limit reached).', ephemeral: true });
    }
    // Use update if already replied, else reply
    if (interaction.deferred || interaction.replied) {
      return interaction.editReply({ content: status, components: buttonRows, files: [getHangmanImage(wrongGuesses)] });
    }
    return interaction.reply({ content: status, components: buttonRows, files: [getHangmanImage(wrongGuesses)], ephemeral: true });
  }
});

// Handle team joining via reactions
client.on('messageReactionAdd', async (reaction, user) => {
  console.log('Reaction added:', { emoji: reaction.emoji.name, userId: user.id, channelId: reaction.message.channel.id });
  
  // Ignore bot reactions
  if (user.bot) return;
  
  // Get the game for this channel
  const game = games.get(reaction.message.channel.id);
  console.log('Game found:', { hasGame: !!game, mode: game?.mode });
  if (!game || game.mode !== 'team') return;
  const teamGame = game.teamGame;
  console.log('Team game found:', { hasTeamGame: !!teamGame, status: teamGame?.status });
  if (!teamGame || teamGame.status !== 'lobby') return;
  
  // Check if this is the lobby message
  console.log('Lobby message check:', { lobbyMessageId: game.lobbyMessageId, reactionMessageId: reaction.message.id });
  if (game.lobbyMessageId !== reaction.message.id) return;
  
  // Determine which team based on emoji
  let teamKey = null;
  console.log('Emoji check:', { emojiName: reaction.emoji.name });
  if (reaction.emoji.name === '🔵') {
    teamKey = 'A';
  } else if (reaction.emoji.name === '🔴') {
    teamKey = 'B';
  } else {
    console.log('Not a team emoji, returning');
    return; // Not a team emoji
  }
  console.log('Team key determined:', teamKey);
  
  // Check if user is already on a team
  if (teamGame.teams.A.players.includes(user.id) || teamGame.teams.B.players.includes(user.id)) {
    console.log('User already on a team, returning');
    return; // User already on a team
  }
  
  // Check if team is full
  const team = teamGame.teams[teamKey];
  console.log('Team check:', { teamKey, currentPlayers: team.players.length, limit: TEAM_SIZE_LIMIT });
  if (team.players.length >= TEAM_SIZE_LIMIT) {
    console.log('Team is full, returning');
    return; // Team is full
  }
  
  // Add user to team
  team.players.push(user.id);
  console.log('User added to team:', { userId: user.id, teamKey, newPlayerCount: team.players.length });
  
  // Update the lobby message to show current team sizes
  try {
    const lobbyMessage = await reaction.message.channel.messages.fetch(game.lobbyMessageId);
    if (lobbyMessage) {
      await lobbyMessage.edit([
        `🧩 **Team Lobby Created!**`,
        `Mode: **${teamGame.mode.toUpperCase()}**`,
        `Team size cap: **${TEAM_SIZE_LIMIT}** players per team`,
        ``,
        `🔵 **Team A** (${teamGame.teams.A.players.length}/${TEAM_SIZE_LIMIT})`,
        `🔴 **Team B** (${teamGame.teams.B.players.length}/${TEAM_SIZE_LIMIT})`,
        ``,
        `**React to join:**`,
        `🔵 Join Team A`,
        `🔴 Join Team B`,
        ``,
        `When ready, admin runs: \`!pythman-team-begin\``
      ].join('\n'));
    }
  } catch (error) {
    console.error('Error updating lobby message:', error);
  }
  
  // Send confirmation message
  reaction.message.channel.send(`✅ **${user.username}** joined **${team.name}**!`);
});

// Handle team leaving via reaction removal
client.on('messageReactionRemove', async (reaction, user) => {
  // Ignore bot reactions
  if (user.bot) return;
  
  // Get the game for this channel
  const game = games.get(reaction.message.channel.id);
  if (!game || game.mode !== 'team') return;
  const teamGame = game.teamGame;
  if (!teamGame || teamGame.status !== 'lobby') return;
  
  // Check if this is the lobby message
  if (game.lobbyMessageId !== reaction.message.id) return;
  
  // Determine which team based on emoji
  let teamKey = null;
  if (reaction.emoji.name === '🔵') {
    teamKey = 'A';
  } else if (reaction.emoji.name === '🔴') {
    teamKey = 'B';
  } else {
    return; // Not a team emoji
  }
  
  // Remove user from team
  const team = teamGame.teams[teamKey];
  const playerIndex = team.players.indexOf(user.id);
  if (playerIndex !== -1) {
    team.players.splice(playerIndex, 1);
    
    // Update the lobby message to show current team sizes
    try {
      const lobbyMessage = await reaction.message.channel.messages.fetch(game.lobbyMessageId);
      if (lobbyMessage) {
        await lobbyMessage.edit([
          `🧩 **Team Lobby Created!**`,
          `Mode: **${teamGame.mode.toUpperCase()}**`,
          `Team size cap: **${TEAM_SIZE_LIMIT}** players per team`,
          ``,
          `🔵 **Team A** (${teamGame.teams.A.players.length}/${TEAM_SIZE_LIMIT})`,
          `🔴 **Team B** (${teamGame.teams.B.players.length}/${TEAM_SIZE_LIMIT})`,
          ``,
          `**React to join:**`,
          `🔵 Join Team A`,
          `🔴 Join Team B`,
          ``,
          `When ready, admin runs: \`!pythman-team-begin\``
        ].join('\n'));
      }
    } catch (error) {
      console.error('Error updating lobby message:', error);
    }
    
    // Send confirmation message
    reaction.message.channel.send(`👋 **${user.username}** left **${team.name}**!`);
  }
});

// Helpers
function hideWord(word, guesses) {
  // Use \u200B (zero-width space) to prevent Discord from hiding underscores
  return word.split('').map(c => /[A-Z]/.test(c) ? (guesses.includes(c) ? c : '_') : c).join(' ');
}

function getHangmanImage(wrongGuesses, isWin = false, isLose = false) {
  if (isWin) {
    return path.join(__dirname, 'images', '7.png');
  }
  if (isLose) {
    return path.join(__dirname, 'images', '8.png');
  }
  // wrongGuesses should be 0-5 for normal states, 6 for lose
  if (wrongGuesses >= 0 && wrongGuesses <= 5) {
    return path.join(__dirname, 'images', `${wrongGuesses + 1}.png`);
  }
  // fallback (should not happen)
  return path.join(__dirname, 'images', '1.png');
}

// Helper to extract only letters in uppercase
function onlyLetters(str) {
  return str.replace(/[^A-Z]/gi, '').toUpperCase();
}

// Determine if all solo sessions are finished
function allSoloSessionsFinished(game) {
  if (!game || !game.sessions) return false;
  const sessions = Object.values(game.sessions);
  if (sessions.length === 0) return false;
  return sessions.every(s => !!s.finished);
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function isSessionSolved(game, session) {
  if (!game || !game.word || !session) return false;
  if (session.solved) return true;
  if (!Array.isArray(session.guessed)) return false;
  const revealed = hideWord(game.word, session.guessed);
  return onlyLetters(revealed) === onlyLetters(game.word);
}

async function postSoloSummary(channel, game) {
  try {
    const entries = Object.entries(game.sessions || {});
    if (entries.length === 0) return;
    const solved = entries.filter(([, s]) => s && s.finished && isSessionSolved(game, s));
    const failed = entries.filter(([, s]) => s && s.finished && !isSessionSolved(game, s));
    const solvedLines = await Promise.all(solved.map(async ([userId, s]) => {
      try {
        const user = await channel.client.users.fetch(userId);
        const dur = (s.startedAt && s.finishedAt) ? ` in ${formatDuration(s.finishedAt - s.startedAt)}` : '';
        return `✅ ${user.username} solved${dur}`;
      } catch {
        const dur = (s.startedAt && s.finishedAt) ? ` in ${formatDuration(s.finishedAt - s.startedAt)}` : '';
        return `✅ <@${userId}> solved${dur}`;
      }
    }));
    const failedLines = await Promise.all(failed.map(async ([userId, s]) => {
      try {
        const user = await channel.client.users.fetch(userId);
        return `❌ ${user.username} lost`;
      } catch {
        return `❌ <@${userId}> lost`;
      }
    }));
    const parts = ['Results:'];
    if (solvedLines.length > 0) parts.push(...solvedLines);
    if (failedLines.length > 0) parts.push(...failedLines);
    if (parts.length === 1) parts.push('No participants finished.');
    
    // Determine which sticker to show based on results
    let stickerFile = null;
    if (solved.length > 0 && failed.length === 0) {
      // All players won
      stickerFile = getHangmanImage(0, true, false);
    } else if (solved.length === 0 && failed.length > 0) {
      // All players lost
      stickerFile = getHangmanImage(0, false, true);
    } else if (solved.length > 0 && failed.length > 0) {
      // Mixed results - show win sticker (at least someone won)
      stickerFile = getHangmanImage(0, true, false);
    }
    
    await channel.send({
      content: parts.join('\n'),
      files: stickerFile ? [stickerFile] : []
    });
  } catch (e) {
    console.error('postSoloSummary error', e);
  }
}

// Create keypad message with buttons
async function createKeypad(channel, game) {
  // Create button rows
  const buttonRows = [];
  
  for (const row of KEYPAD_LETTERS) {
    const rowButtons = row.map(letter => {
      const isGuessed = game.guessed.includes(letter);
      return new ButtonBuilder()
        .setCustomId(`guess_${letter}`)
        .setLabel(letter)
        .setStyle(isGuessed ? ButtonStyle.Secondary : ButtonStyle.Primary)
        .setDisabled(isGuessed);
    });
    
    buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
  }

  const keypadMessage = await channel.send({
    content: [
      `🎹 **Letter Keypad**`,
      `Click a letter button to guess!`,
      ``,
      `**Guessed:** ${game.guessed.join(', ') || 'None'}`
    ].join('\n'),
    components: buttonRows
  });

  return keypadMessage;
}

// Create team-specific keypad for turn-based mode
async function createTeamKeypad(channel, teamGame, teamKey) {
  const teamGuessed = teamGame.guessedByTeam[teamKey];
  const teamWord = teamGame.words[teamKey];
  
  // Create button rows
  const buttonRows = [];
  
  for (const row of KEYPAD_LETTERS) {
    const rowButtons = row.map(letter => {
      const isGuessed = teamGuessed.includes(letter);
      return new ButtonBuilder()
        .setCustomId(`team_guess_${teamKey}_${letter}`)
        .setLabel(letter)
        .setStyle(isGuessed ? ButtonStyle.Secondary : ButtonStyle.Primary)
        .setDisabled(isGuessed);
    });
    
    buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
  }

  const teamName = teamGame.teams[teamKey].name;
  const keypadMessage = await channel.send({
    content: [
      `🎹 **${teamName} Keypad**`,
      `Click a letter button to guess!`,
      ``,
      `**Your Word:** \`${teamGame.hideWord(teamWord, teamGuessed)}\``,
      `**Guessed:** ${teamGuessed.join(', ') || 'None'}`
    ].join('\n'),
    components: buttonRows
  });

  return keypadMessage;
}

// Update keypad display
async function updateKeypad(keypadMessage, game) {
  try {
    // Create updated button rows
    const buttonRows = [];
    
    for (const row of KEYPAD_LETTERS) {
      const rowButtons = row.map(letter => {
        const isGuessed = game.guessed.includes(letter);
        return new ButtonBuilder()
          .setCustomId(`guess_${letter}`)
          .setLabel(letter)
          .setStyle(isGuessed ? ButtonStyle.Secondary : ButtonStyle.Primary)
          .setDisabled(isGuessed);
      });
      
      buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
    }

    await keypadMessage.edit({
      content: [
        `🎹 **Letter Keypad**`,
        `Click a letter button to guess!`,
        ``,
        `**Guessed:** ${game.guessed.join(', ') || 'None'}`
      ].join('\n'),
      components: buttonRows
    });
  } catch (error) {
    console.error('Error updating keypad:', error);
  }
}

// Update team keypad display
async function updateTeamKeypad(keypadMessage, teamGame, teamKey) {
  try {
    const teamGuessed = teamGame.guessedByTeam[teamKey];
    const teamWord = teamGame.words[teamKey];
    
    // Create updated button rows
    const buttonRows = [];
    
    for (const row of KEYPAD_LETTERS) {
      const rowButtons = row.map(letter => {
        const isGuessed = teamGuessed.includes(letter);
        return new ButtonBuilder()
          .setCustomId(`team_guess_${teamKey}_${letter}`)
          .setLabel(letter)
          .setStyle(isGuessed ? ButtonStyle.Secondary : ButtonStyle.Primary)
          .setDisabled(isGuessed);
      });
      
      buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
    }

    const teamName = teamGame.teams[teamKey].name;
    await keypadMessage.edit({
      content: [
        `🎹 **${teamName} Keypad**`,
        `Click a letter button to guess!`,
        ``,
        `**Your Word:** \`${teamGame.hideWord(teamWord, teamGuessed)}\``,
        `**Guessed:** ${teamGuessed.join(', ') || 'None'}`
      ].join('\n'),
      components: buttonRows
    });
  } catch (error) {
    console.error('Error updating team keypad:', error);
  }
}

// Create user-specific keypad for individual mode
async function createUserKeypad(channel, game, user) {
	const session = game.sessions[user.id] || { guessed: [], attempts: 6 };
	game.sessions[user.id] = game.sessions[user.id] || session;

	const buttonRows = [];
	for (const row of KEYPAD_LETTERS) {
		const rowButtons = row.map(letter => {
			const isGuessed = session.guessed.includes(letter);
			return new ButtonBuilder()
				.setCustomId(`user_guess_${user.id}_${letter}`)
				.setLabel(letter)
				.setStyle(isGuessed ? ButtonStyle.Secondary : ButtonStyle.Primary)
				.setDisabled(isGuessed);
		});
		buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
	}

	const keypadMessage = await channel.send({
		content: [
			`🎹 **${user.username}'s Keypad**`,
			`Click a letter button to guess!`,
			``,
			game.hint ? `**Hint:** ${game.hint}` : '',
			`**Your Word:** \`${hideWord(game.word, session.guessed)}\``,
			`**Guessed:** ${session.guessed.join(', ') || 'None'}`,
			`**Attempts left:** ${session.attempts}`
		].filter(line => line !== '').join('\n'),
		components: buttonRows
	});

	game.sessions[user.id].keypadMessageId = keypadMessage.id;
	return keypadMessage;
}

async function updateUserKeypad(keypadMessage, game, userId) {
	try {
		const session = game.sessions[userId];
		if (!session) return;
		const buttonRows = [];
		for (const row of KEYPAD_LETTERS) {
			const rowButtons = row.map(letter => {
				const isGuessed = session.guessed.includes(letter);
				return new ButtonBuilder()
					.setCustomId(`user_guess_${userId}_${letter}`)
					.setLabel(letter)
					.setStyle(isGuessed ? ButtonStyle.Secondary : ButtonStyle.Primary)
					.setDisabled(isGuessed);
			});
			buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
		}

		await keypadMessage.edit({
			content: [
				`🎹 **Keypad**`,
				`Click a letter button to guess!`,
				``,
				`**Your Word:** \`${hideWord(game.word, session.guessed)}\``,
				`**Guessed:** ${session.guessed.join(', ') || 'None'}`,
				`**Attempts left:** ${session.attempts}`
			].join('\n'),
			components: buttonRows
		});
	} catch (error) {
		console.error('Error updating user keypad:', error);
	}
}

// Create a public keypad (does not reflect guesses; acts as a template)
async function createPublicKeypad(channel, game) {
	const buttonRows = [];
	for (const row of KEYPAD_LETTERS) {
		const rowButtons = row.map(letter => new ButtonBuilder()
			.setCustomId(`public_guess_${letter}`)
			.setLabel(letter)
			.setStyle(ButtonStyle.Primary)
		);
		buttonRows.push(new ActionRowBuilder().addComponents(rowButtons));
	}

	const firstBatch = buttonRows.slice(0, 5);
	const extraBatch = buttonRows.slice(5);

	const keypadMessage = await channel.send({
		content: '\u200B',
		components: firstBatch
	});

	// Send remaining rows if any (Discord allows max 5 rows per message)
	if (extraBatch.length > 0) {
		await channel.send({ content: '\u200B', components: extraBatch });
	}

	game.publicKeypadMessageId = keypadMessage.id;
	return keypadMessage;
}


client.login(process.env.TOKEN); // Use environment variable for security