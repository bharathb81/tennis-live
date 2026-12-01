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
const ADMIN_PIN = '1234'; // Change your umpire PIN here

let matchHistory = [];
if (fs.existsSync(HISTORY_FILE)) {
  matchHistory = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
}

function createCourt(courtNum) {
  return {
    courtNum,
    matchId: `${courtNum}-${Date.now()}`,
    teamA: { p1: `C${courtNum} Player 1`, p2: `C${courtNum} Player 2` },
    teamB: { p1: `C${courtNum} Player 3`, p2: `C${courtNum} Player 4` },
    sets: [],
    games: { a: 0, b: 0 },
    points: { a: 0, b: 0 },
    votes: { a: 0, b: 0 },
    lastEvent: `Court ${courtNum} ready`,
    undoStack: []
  };
}

let courts = [createCourt(1), createCourt(2), createCourt(3)];

function saveSnapshot(c) {
  c.undoStack.push({
    sets: JSON.parse(JSON.stringify(c.sets)),
    games: { ...c.games },
    points: { ...c.points },
    lastEvent: c.lastEvent
  });
  if (c.undoStack.length > 20) c.undoStack.shift();
}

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
    courts: courts.map(c => {
      const { undoStack, ...publicCourt } = c;
      return {
        ...publicCourt,
        canUndo: undoStack.length > 0,
        displayPoints: formatPoints(c.points.a, c.points.b)
      };
    }),
    history: matchHistory
  };
}

io.on('connection', (socket) => {
  socket.emit('stateUpdate', getPublicState());

  // Audience vote per court
  socket.on('vote', ({ courtIndex, team, matchId }) => {
    const c = courts[courtIndex];
    if (c && matchId === c.matchId && (team === 'a' || team === 'b')) {
      c.votes[team]++;
      io.emit('stateUpdate', getPublicState());
    }
  });

  // Start new doubles match on a specific court
  socket.on('newMatch', ({ pin, courtIndex, teamA, teamB }) => {
    if (pin !== ADMIN_PIN || !courts[courtIndex]) return;
    const courtNum = courtIndex + 1;
    courts[courtIndex] = {
      courtNum,
      matchId: `${courtNum}-${Date.now()}`,
      teamA,
      teamB,
      sets: [],
      games: { a: 0, b: 0 },
      points: { a: 0, b: 0 },
      votes: { a: 0, b: 0 },
      lastEvent: 'New match started',
      undoStack: []
    };
    io.emit('stateUpdate', getPublicState());
  });

  // Add point on a specific court
  socket.on('point', ({ pin, courtIndex, team }) => {
    if (pin !== ADMIN_PIN || !courts[courtIndex]) return;
    const c = courts[courtIndex];
    saveSnapshot(c);

    const other = team === 'a' ? 'b' : 'a';

    if (c.points.a >= 3 && c.points.b >= 3) {
      if (c.points[team] === c.points[other]) {
        c.points[team]++;
      } else if (c.points[team] > c.points[other]) {
        winGame(c, team);
        return;
      } else {
        c.points[other]--;
      }
    } else {
      c.points[team]++;
      if (c.points[team] >= 4) {
        winGame(c, team);
        return;
      }
    }
    c.lastEvent = `Point to Team ${team.toUpperCase()}`;
    io.emit('stateUpdate', getPublicState());
  });

  function winGame(c, team) {
    const other = team === 'a' ? 'b' : 'a';
    c.points = { a: 0, b: 0 };
    c.games[team]++;
    c.lastEvent = `Game to Team ${team.toUpperCase()}`;

    if ((c.games[team] >= 6 && c.games[team] - c.games[other] >= 2) || c.games[team] === 7) {
      c.sets.push({ a: c.games.a, b: c.games.b });
      c.games = { a: 0, b: 0 };
      c.lastEvent = `Set to Team ${team.toUpperCase()}!`;
    }
    io.emit('stateUpdate', getPublicState());
  }

  // Undo last score action on a specific court
  socket.on('undo', ({ pin, courtIndex }) => {
    if (pin !== ADMIN_PIN || !courts[courtIndex]) return;
    const c = courts[courtIndex];
    if (c.undoStack.length === 0) return;

    const prev = c.undoStack.pop();
    c.sets = prev.sets;
    c.games = prev.games;
    c.points = prev.points;
    c.lastEvent = 'Undid last point';
    io.emit('stateUpdate', getPublicState());
  });

  // Reset current game points on a specific court
  socket.on('resetGame', ({ pin, courtIndex }) => {
    if (pin !== ADMIN_PIN || !courts[courtIndex]) return;
    const c = courts[courtIndex];
    saveSnapshot(c);
    c.points = { a: 0, b: 0 };
    c.lastEvent = 'Current game reset to 0-0';
    io.emit('stateUpdate', getPublicState());
  });

  // Save finished match to history & reset that court
  socket.on('saveAndResetMatch', ({ pin, courtIndex, winner }) => {
    if (pin !== ADMIN_PIN || !courts[courtIndex]) return;
    const c = courts[courtIndex];
    const setScores = c.sets.map(s => `${s.a}-${s.b}`).join(', ');
    const currentGameStr = (c.games.a > 0 || c.games.b > 0) ? ` (${c.games.a}-${c.games.b})` : '';

    const record = {
      court: `Court ${c.courtNum}`,
      date: new Date().toLocaleString(),
      teamA: `${c.teamA.p1} & ${c.teamA.p2}`,
      teamB: `${c.teamB.p1} & ${c.teamB.p2}`,
      score: (setScores + currentGameStr) || '0-0',
      winner: winner === 'a' ? `${c.teamA.p1} & ${c.teamA.p2}` : `${c.teamB.p1} & ${c.teamB.p2}`
    };

    matchHistory.unshift(record);
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(matchHistory, null, 2));

    c.sets = [];
    c.games = { a: 0, b: 0 };
    c.points = { a: 0, b: 0 };
    c.votes = { a: 0, b: 0 };
    c.undoStack = [];
    c.matchId = `${c.courtNum}-${Date.now()}`;
    c.lastEvent = 'Match archived & court reset';
    io.emit('stateUpdate', getPublicState());
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`3-Court Tennis Scoreboard running on port ${PORT}`);
});

