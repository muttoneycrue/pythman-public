const { EmbedBuilder } = require('discord.js');

class TeamHangmanGame {
    constructor(mode, teams, word = null, hint = null, teamAWord = null, teamAHint = null, teamBWord = null, teamBHint = null) {
        this.mode = mode; // 'simultaneous' | 'different_words'
        this.status = 'lobby';
        this.gameStartTime = null;
        this.gameEndTime = null;
        this.hardStopAt = null; // hard stop deadline
        
        // Store custom words and hints for different_words mode
        this.customTeamAWord = teamAWord;
        this.customTeamAHint = teamAHint;
        this.customTeamBWord = teamBWord;
        this.customTeamBHint = teamBHint;
        
        // Enhanced team tracking with individual player turns
        this.teams = {
            A: { 
                name: 'Team A', 
                players: [], 
                currentPlayerIndex: 0, // Track which player's turn it is
                score: 0, 
                correctGuesses: 0, 
                totalGuesses: 0, 
                attempts: 6,
                misses: [],
                solved: false, 
                solveTime: null,
                solveDuration: null,
                efficiency: 0
            },
            B: { 
                name: 'Team B', 
                players: [], 
                currentPlayerIndex: 0,
                score: 0, 
                correctGuesses: 0, 
                totalGuesses: 0, 
                attempts: 6,
                misses: [],
                solved: false, 
                solveTime: null,
                solveDuration: null,
                efficiency: 0
            }
        };
        
        // Copy players from input teams
        if (teams) {
            this.teams.A.players = teams.A.players || [];
            this.teams.B.players = teams.B.players || [];
        }
        
        // Game-specific fields
        // No turn switching - teams are independent
        this.word = word; // For simultaneous mode
        this.words = { A: null, B: null }; // For different words mode
        this.guessed = []; // For simultaneous mode (shared word progress)
        this.guessedByTeam = { A: [], B: [] }; // For both modes (team-specific guesses)
        this.hint = hint; // Optional hint for the game
        this.hints = { A: '', B: '' }; // For different words mode (team-specific hints)

        // Timers and inactivity
        this.lastActivityAt = null;
        this.turnTimer = null;
    }

    // Teams are independent - no turn tracking needed

    // Handle a guess for different words mode
    handleDifferentWordsGuess(teamId, letter, userId) {
        const team = this.teams[teamId];
        const teamWord = this.words[teamId];
        const teamGuessed = this.guessedByTeam[teamId];
        
        // Teams are independent - no turn checking needed
        
        // Check if letter already guessed by this team
        if (teamGuessed.includes(letter)) {
            return { success: false, reason: "Letter already guessed by your team." };
        }
        
        // Process the guess
        teamGuessed.push(letter);
        team.totalGuesses++;
        
        if (teamWord.includes(letter)) {
            team.correctGuesses++;
            team.score += 1;
            team.efficiency = team.correctGuesses / team.totalGuesses;
        } else {
            team.attempts -= 1;
            team.misses.push(letter);
        }
        
        // Check win condition
        const revealedWord = this.hideWord(teamWord, teamGuessed);
        if (this.onlyLetters(revealedWord) === this.onlyLetters(teamWord)) {
            team.solved = true;
            team.solveTime = Date.now();
            team.solveDuration = team.solveTime - this.gameStartTime;
            
            // Check if both teams have finished (solved or out of attempts)
            const otherTeam = teamId === 'A' ? this.teams.B : this.teams.A;
            if (otherTeam.solved || otherTeam.attempts <= 0) {
                this.status = 'finished';
                return { success: true, won: true, team: teamId };
            }
            
            // This team solved but other team can still play
            return { success: true, teamSolved: true, team: teamId };
        }
        
        // If this team is out of attempts, only end if both teams are out
        if (team.attempts <= 0) {
            const other = teamId === 'A' ? 'B' : 'A';
            if (this.teams[other].attempts <= 0) {
                this.status = 'finished';
                return { success: true, lost: true, team: teamId, bothOut: true };
            }
            // Do not end the game; indicate this team is out
            return { success: true, teamOut: true, team: teamId };
        }
        
        // Teams are independent - no turn advancement needed
        return { success: true, continue: true };
    }

    // Handle a guess for simultaneous mode
    handleSimultaneousGuess(teamId, letter, userId) {
        const team = this.teams[teamId];
        
        // Check if letter already guessed by this team
        if (this.guessedByTeam[teamId].includes(letter)) {
            return { success: false, reason: "Letter already guessed by your team." };
        }
        
        // Process the guess
        this.guessedByTeam[teamId].push(letter);
        team.totalGuesses++;
        
        // Update shared word progress if this letter hasn't been revealed yet
        if (!this.guessed.includes(letter)) {
            this.guessed.push(letter);
        }
        
        if (this.word.includes(letter)) {
            team.correctGuesses++;
            team.score += 1;
            team.efficiency = team.correctGuesses / team.totalGuesses;
        } else {
            team.attempts -= 1;
            console.log(`Team ${teamId} wrong guess: ${letter}, attempts left: ${team.attempts}`);
        }
        
        // Check win condition
        const revealedWord = this.hideWord(this.word, this.guessed);
        if (this.onlyLetters(revealedWord) === this.onlyLetters(this.word)) {
            team.solved = true;
            team.solveTime = Date.now();
            team.solveDuration = team.solveTime - this.gameStartTime;
            this.status = 'finished';
            return { success: true, won: true, team: teamId };
        }
        
        // Check lose condition - if this team is out of attempts
        if (team.attempts <= 0) {
            // Check if both teams are out of attempts
            const otherTeam = teamId === 'A' ? this.teams.B : this.teams.A;
            if (otherTeam.attempts <= 0) {
                this.status = 'finished';
                return { success: true, lost: true };
            }
            // This team is out but game continues for the other team
            return { success: true, teamOut: true, team: teamId };
        }
        
        return { success: true, continue: true };
    }

    // Start the game
    start() {
        this.status = 'active';
        this.gameStartTime = Date.now();
        // 60 minutes hard stop like standalone
        this.hardStopAt = this.gameStartTime + (60 * 60 * 1000);
        this.lastActivityAt = Date.now();
        
        // Initialize words based on mode - SIMPLE APPROACH
        if (this.mode === 'simultaneous') {
            // If no custom word provided, pick a random one
            if (!this.word) {
                const words = ["PYTHON", "HANGMAN", "BOT", "DEVELOPER", "PROGRAMMER", "CODING", "ALGORITHM", "DATABASE"];
                this.word = words[Math.floor(Math.random() * words.length)];
            }
        } else if (this.mode === 'different_words') {
            // Assign different words to each team
            const words = ["PYTHON", "HANGMAN", "BOT", "DEVELOPER", "PROGRAMMER", "CODING", "ALGORITHM", "DATABASE"];
            
            // Use custom words if provided, otherwise generate random different words
            if (this.customTeamAWord && this.customTeamBWord) {
                this.words.A = this.customTeamAWord.toUpperCase();
                this.words.B = this.customTeamBWord.toUpperCase();
                this.hints.A = this.customTeamAHint || '';
                this.hints.B = this.customTeamBHint || '';
            } else {
                // Ensure teams get different words
                let wordA = words[Math.floor(Math.random() * words.length)];
                let wordB = words[Math.floor(Math.random() * words.length)];
                
                // If they're the same, pick a different word for team B
                while (wordA === wordB) {
                    wordB = words[Math.floor(Math.random() * words.length)];
                }
                
                this.words.A = wordA;
                this.words.B = wordB;
                this.hints.A = '';
                this.hints.B = '';
            }
        }
    }

    // Check if hard stop time reached
    isHardStopped() {
        return this.hardStopAt && Date.now() > this.hardStopAt;
    }

    // Manage timers externally through bot.js (setTimeout references)
    clearTurnTimer() {
        if (this.turnTimer) {
            clearTimeout(this.turnTimer);
            this.turnTimer = null;
        }
    }

    // Get game status for display
    getStatus() {
        if (this.status === 'lobby') {
            return {
                type: 'lobby',
                teams: {
                    A: { name: this.teams.A.name, players: this.teams.A.players.length },
                    B: { name: this.teams.B.name, players: this.teams.B.players.length }
                }
            };
        }
        
        if (this.mode === 'simultaneous') {
            const status = {
                type: 'simultaneous',
                word: this.hideWord(this.word, this.guessed),
                guessed: this.guessed, // Shared word progress
                hint: this.hint,
                teams: {
                    A: { 
                        name: this.teams.A.name, 
                        score: this.teams.A.score, 
                        correctGuesses: this.teams.A.correctGuesses, 
                        totalGuesses: this.teams.A.totalGuesses,
                        attempts: this.teams.A.attempts,
                        solved: this.teams.A.solved,
                        guessed: this.guessedByTeam.A // Team-specific guesses
                    },
                    B: { 
                        name: this.teams.B.name, 
                        score: this.teams.B.score, 
                        correctGuesses: this.teams.B.correctGuesses, 
                        totalGuesses: this.teams.B.totalGuesses,
                        attempts: this.teams.B.attempts,
                        solved: this.teams.B.solved,
                        guessed: this.guessedByTeam.B // Team-specific guesses
                    }
                }
            };
            console.log('getStatus simultaneous:', { teamAAttempts: status.teams.A.attempts, teamBAttempts: status.teams.B.attempts });
            return status;
        } else {
            return {
                type: 'different_words',
                hint: this.hint,
                teams: {
                    A: { 
                        name: this.teams.A.name, 
                        word: this.hideWord(this.words.A, this.guessedByTeam.A),
                        attempts: this.teams.A.attempts,
                        solved: this.teams.A.solved,
                        hint: this.hints.A
                    },
                    B: { 
                        name: this.teams.B.name, 
                        word: this.hideWord(this.words.B, this.guessedByTeam.B),
                        attempts: this.teams.B.attempts,
                        solved: this.teams.B.solved,
                        hint: this.hints.B
                    }
                }
            };
        }
    }

    // Determine winner based on PRD rules
    determineWinner() {
        if (this.mode === 'simultaneous') {
            // First team to solve wins
            if (this.teams.A.solved && !this.teams.B.solved) return 'A';
            if (this.teams.B.solved && !this.teams.A.solved) return 'B';
            
            // If both solved, tie-breakers: (1) earlier solve time, (2) more correct guesses, (3) fewer total guesses
            if (this.teams.A.solved && this.teams.B.solved) {
                // Tie-breaker 1: Earlier solve time
                if (this.teams.A.solveTime < this.teams.B.solveTime) return 'A';
                if (this.teams.B.solveTime < this.teams.A.solveTime) return 'B';
                
                // Tie-breaker 2: More correct guesses
                if (this.teams.A.correctGuesses > this.teams.B.correctGuesses) return 'A';
                if (this.teams.B.correctGuesses > this.teams.A.correctGuesses) return 'B';
                
                // Tie-breaker 3: Fewer total guesses
                if (this.teams.A.totalGuesses < this.teams.B.totalGuesses) return 'A';
                if (this.teams.B.totalGuesses < this.teams.A.totalGuesses) return 'B';
                
                return 'tie';
            }
            
            // If neither solved, it's a loss
            return 'loss';
        } else {
            // Different words mode
            // First team to solve wins
            if (this.teams.A.solved && !this.teams.B.solved) return 'A';
            if (this.teams.B.solved && !this.teams.A.solved) return 'B';
            
            // If both solved, tie-breakers: (1) earlier solve time, (2) more attempts remaining, (3) more correct guesses
            if (this.teams.A.solved && this.teams.B.solved) {
                // Tie-breaker 1: Earlier solve time (most important for different words mode)
                if (this.teams.A.solveTime < this.teams.B.solveTime) return 'A';
                if (this.teams.B.solveTime < this.teams.A.solveTime) return 'B';
                
                // Tie-breaker 2: More attempts remaining
                if (this.teams.A.attempts > this.teams.B.attempts) return 'A';
                if (this.teams.B.attempts > this.teams.A.attempts) return 'B';
                
                // Tie-breaker 3: More correct guesses
                if (this.teams.A.correctGuesses > this.teams.B.correctGuesses) return 'A';
                if (this.teams.B.correctGuesses > this.teams.A.correctGuesses) return 'B';
                
                return 'tie';
            }
            
            // If neither solved, it's a loss for both teams
            return 'loss';
        }
    }

    // Generate end-game summary
    generateSummary() {
        const winner = this.determineWinner();
        const duration = this.gameStartTime ? Date.now() - this.gameStartTime : 0;
        
        let result = '';
        if (winner === 'A') {
            result = `🏆 ${this.teams.A.name} wins!`;
        } else if (winner === 'B') {
            result = `🏆 ${this.teams.B.name} wins!`;
        } else if (winner === 'tie') {
            result = `🤝 It's a tie!`;
        } else {
            result = `💀 No team solved the word!`;
        }
        
        // Format solve times
        const formatSolveTime = (team) => {
            if (team.solved && team.solveDuration) {
                return `${Math.round(team.solveDuration / 1000)}s`;
            } else if (team.attempts === 0) {
                return 'Failed (out of attempts)';
            } else {
                return 'Incomplete';
            }
        };
        
        return {
            result,
            duration,
            winner,
            teams: {
                A: {
                    name: this.teams.A.name,
                    solved: this.teams.A.solved,
                    solveTime: formatSolveTime(this.teams.A),
                    correctGuesses: this.teams.A.correctGuesses,
                    totalGuesses: this.teams.A.totalGuesses,
                    attempts: this.teams.A.attempts,
                    efficiency: this.teams.A.efficiency
                },
                B: {
                    name: this.teams.B.name,
                    solved: this.teams.B.solved,
                    solveTime: formatSolveTime(this.teams.B),
                    correctGuesses: this.teams.B.correctGuesses,
                    totalGuesses: this.teams.B.totalGuesses,
                    attempts: this.teams.B.attempts,
                    efficiency: this.teams.B.efficiency
                }
            }
        };
    }

    // Helper methods
    hideWord(word, guesses) {
        if (!word) return 'Word not assigned yet';
        return word.split('').map(c => /[A-Z]/.test(c) ? (guesses.includes(c) ? c : '_') : c).join(' ');
    }

    onlyLetters(str) {
        return str.replace(/[^A-Z]/gi, '').toUpperCase();
    }
}

module.exports = TeamHangmanGame;
