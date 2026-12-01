const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const HISTORY_FILE = path.join(__dirname, 'history.json');
const ADMIN_PIN = '1234'; // Change this PIN as needed

// Load saved match history
let matchHistory = [];
if (fs.existsSync(HISTORY_FILE)) {
  matchHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
}

// Initial match state
let state = {
  matchId: Date.now().toString(),
  teamA: { p1: 'Player 1', p2: 'Player 2' },
  teamB: { p1: 'Player 3', p2: 'Player 4' },
  sets: [], // e.g. [{ a: 6, b: 4 }]
  games: { a: 0, b: 0 },
  points: { a: 0, b: 0 }, // 0=0, 1=15, 2=30, 3=40, 4=AD
  votes: { a: 0, b: 0 },
  lastEvent: 'Match ready'
};

function formatPoints(pA, pB) {
  const map = ['0', '15', '30', '40'];
  if (pA >= 3 && pB >= 3) {
    if (pA === pB) return { a: '40', b: '40' };
    return pA > pB ? { a: 'AD', b: '40' } : { a: '40', b: 'AD' };
  }
  return { a: map[pA] || '0', b: map[pB] || '0' };
}

function getPublicState() {
  return {
    ...state,
    displayPoints: formatPoints(state.points.a, state.points.b),
    history: matchHistory
  };
}

io.on('connection', (socket) => {
  // Send current state immediately on connect
  socket.emit('stateUpdate', getPublicState());

  // Audience vote for winner prediction
  socket.on('vote', ({ team, matchId }) => {
    if (matchId === state.matchId && (team === 'a' || team === 'b')) {
      state.votes[team]++;
      io.emit('stateUpdate', getPublicState());
    }
  });

  // Admin: Start new match with doubles player names
  socket.on('newMatch', ({ pin, teamA, teamB }) => {
    if (pin !== ADMIN_PIN) return;
    state = {
      matchId: Date.now().toString(),
      teamA,
      teamB,
      sets: [],
      games: { a: 0, b: 0 },
      points: { a: 0, b: 0 },
      votes: { a: 0, b: 0 },
      lastEvent: 'New match started'
    };
    io.emit('stateUpdate', getPublicState());
  });

  // Admin: Score a point
  socket.on('point', ({ pin, team }) => {
    if (pin !== ADMIN_PIN) return;
    const other = team === 'a' ? 'b' : 'a';

    // Handle Deuce / Advantage
    if (state.points.a >= 3 && state.points.b >= 3) {
      if (state.points[team] === state.points[other]) {
        state.points[team]++; // Goes to AD
      } else if (state.points[team] > state.points[other]) {
        winGame(team);
        return;
      } else {
        state.points[other]--; // Back to Deuce
      }
    } else {
      state.points[team]++;
      if (state.points[team] >= 4) {
        winGame(team);
        return;
      }
    }
    state.lastEvent = `Point to Team ${team.toUpperCase()}`;
    io.emit('stateUpdate', getPublicState());
  });

  function winGame(team) {
    const other = team === 'a' ? 'b' : 'a';
    state.points = { a: 0, b: 0 };
    state.games[team]++;
    state.lastEvent = `Game to Team ${team.toUpperCase()}`;

    // Standard set win check (6 games, lead by 2, or 7-6)
    if ((state.games[team] >= 6 && state.games[team] - state.games[other] >= 2) || state.games[team] === 7) {
      state.sets.push({ a: state.games.a, b: state.games.b });
      state.games = { a: 0, b: 0 };
      state.lastEvent = `Set to Team ${team.toUpperCase()}!`;
    }
    io.emit('stateUpdate', getPublicState());
  }

  // Admin: Reset current game points
  socket.on('resetGame', ({ pin }) => {
    if (pin !== ADMIN_PIN) return;
    state.points = { a: 0, b: 0 };
    state.lastEvent = 'Current game reset to 0-0';
    io.emit('stateUpdate', getPublicState());
  });

  // Admin: Save match to history & reset board
  socket.on('saveAndResetMatch', ({ pin, winner }) => {
    if (pin !== ADMIN_PIN) return;
    const setScores = state.sets.map(s => `${s.a}-${s.b}`).join(', ');
    const currentGameStr = (state.games.a > 0 || state.games.b > 0) ? ` (${state.games.a}-${state.games.b})` : '';
    
    const record = {
      date: new Date().toLocaleString(),
      teamA: `${state.teamA.p1} & ${state.teamA.p2}`,
      teamB: `${state.teamB.p1} & ${state.teamB.p2}`,
      score: (setScores + currentGameStr) || '0-0',
      winner: winner === 'a' ? `${state.teamA.p1} & ${state.teamA.p2}` : `${state.teamB.p1} & ${state.teamB.p2}`
    };

    matchHistory.unshift(record);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(matchHistory, null, 2));

    state.sets = [];
    state.games = { a: 0, b: 0 };
    state.points = { a: 0, b: 0 };
    state.votes = { a: 0, b: 0 };
    state.matchId = Date.now().toString();
    state.lastEvent = 'Match archived & board reset';
    io.emit('stateUpdate', getPublicState());
  });
});

// Replace the bottom 4 lines of server.js with this:
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Tennis Scoreboard running on port ${PORT}`);
});

