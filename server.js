


const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const ADMIN_PIN = process.env.ADMIN_PIN || '1234';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function requirePin(req, res, next) {
  const pin = req.headers['x-admin-pin'];
  if (pin !== ADMIN_PIN) {
    return res.status(401).json({ error: 'Invalid Admin PIN' });
  }
  next();
}

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS courts (
      id INT PRIMARY KEY,
      t1p1 TEXT DEFAULT 'Player 1A',
      t1p2 TEXT DEFAULT 'Player 1B',
      t2p1 TEXT DEFAULT 'Player 2A',
      t2p2 TEXT DEFAULT 'Player 2B',
      sets INT[] DEFAULT '{0,0}',
      games INT[] DEFAULT '{0,0}',
      pts INT[] DEFAULT '{0,0}',
      is_tiebreak BOOLEAN DEFAULT FALSE,
      history_stack JSONB DEFAULT '[]'::jsonb
    );
    ALTER TABLE courts ADD COLUMN IF NOT EXISTS is_tiebreak BOOLEAN DEFAULT FALSE;
    INSERT INTO courts (id) VALUES (1), (2), (3) ON CONFLICT DO NOTHING;

    CREATE TABLE IF NOT EXISTS predictions (
      id SERIAL PRIMARY KEY,
      court_id INT REFERENCES courts(id) ON DELETE CASCADE,
      predictor_name TEXT NOT NULL,
      team1_prob INT CHECK (team1_prob >= 0 AND team1_prob <= 100),
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS match_history (
      id SERIAL PRIMARY KEY,
      court_id INT,
      team1_names TEXT,
      team2_names TEXT,
      final_sets TEXT,
      final_games TEXT,
      saved_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

async function getFullState() {
  const [courts, predictions, history] = await Promise.all([
    pool.query('SELECT * FROM courts ORDER BY id ASC'),
    pool.query('SELECT * FROM predictions ORDER BY created_at DESC'),
    pool.query('SELECT * FROM match_history ORDER BY saved_at DESC')
  ]);
  return { courts: courts.rows, predictions: predictions.rows, history: history.rows };
}

async function broadcastState() {
  io.emit('state_update', await getFullState());
}

io.on('connection', async (socket) => {
  socket.emit('state_update', await getFullState());
});

app.post('/api/verify-pin', requirePin, (req, res) => {
  res.json({ ok: true });
});

// Add Point (+1) with Automatic 7-Point Tiebreak at 6-6
app.post('/api/courts/:id/point', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id);
  const { teamIdx } = req.body;
  const { rows } = await pool.query('SELECT * FROM courts WHERE id = $1', [courtId]);
  const c = rows.at(0);

  const stack = Array.isArray(c.history_stack) ? c.history_stack : [];
  stack.push({
    sets: [...c.sets],
    games: [...c.games],
    pts: [...c.pts],
    is_tiebreak: c.is_tiebreak
  });
  if (stack.length > 30) stack.shift();

  const other = teamIdx === 0 ? 1 : 0;

  if (c.is_tiebreak) {
    c.pts[teamIdx]++;
    if (c.pts[teamIdx] >= 7 && c.pts[teamIdx] - c.pts[other] >= 2) {
      c.sets[teamIdx]++;
      c.games = Array.of(0, 0);
      c.pts = Array.of(0, 0);
      c.is_tiebreak = false;
    }
  } else {
    let pA = c.pts[teamIdx], pB = c.pts[other];

    const winGame = () => {
      c.pts = Array.of(0, 0);
      c.games[teamIdx]++;
      if (c.games[teamIdx] >= 6 && c.games[teamIdx] - c.games[other] >= 2) {
        c.sets[teamIdx]++;
        c.games = Array.of(0, 0);
      } else if (c.games.at(0) === 6 && c.games.at(1) === 6) {
        c.is_tiebreak = true;
      }
    };

    if (pA === 3 && pB < 3) winGame();
    else if (pA === 3 && pB === 3) c.pts[teamIdx] = 4;
    else if (pA === 3 && pB === 4) c.pts[other] = 3;
    else if (pA === 4) winGame();
    else c.pts[teamIdx]++;
  }

  await pool.query(
    'UPDATE courts SET sets=$1, games=$2, pts=$3, is_tiebreak=$4, history_stack=$5 WHERE id=$6',
    [c.sets, c.games, c.pts, c.is_tiebreak, JSON.stringify(stack), courtId]
  );
  await broadcastState();
  res.sendStatus(200);
});

// Toggle 7-Point Tiebreak Mode Manually
app.post('/api/courts/:id/tiebreak', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id);
  const { rows } = await pool.query('SELECT * FROM courts WHERE id = $1', [courtId]);
  const c = rows.at(0);

  const stack = Array.isArray(c.history_stack) ? c.history_stack : [];
  stack.push({
    sets: [...c.sets],
    games: [...c.games],
    pts: [...c.pts],
    is_tiebreak: c.is_tiebreak
  });

  const nextMode = !c.is_tiebreak;
  await pool.query(
    'UPDATE courts SET is_tiebreak=$1, pts=$2, history_stack=$3 WHERE id=$4',
    [nextMode, Array.of(0, 0), JSON.stringify(stack), courtId]
  );
  await broadcastState();
  res.sendStatus(200);
});

// Undo Last Point or Mode Switch
app.post('/api/courts/:id/undo', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id);
  const { rows } = await pool.query('SELECT * FROM courts WHERE id = $1', [courtId]);
  const c = rows.at(0);
  const stack = Array.isArray(c.history_stack) ? c.history_stack : [];
  if (stack.length === 0) return res.status(400).json({ error: 'Nothing to undo' });

  const prev = stack.pop();
  await pool.query(
    'UPDATE courts SET sets=$1, games=$2, pts=$3, is_tiebreak=$4, history_stack=$5 WHERE id=$6',
    [prev.sets, prev.games, prev.pts, prev.is_tiebreak ?? false, JSON.stringify(stack), courtId]
  );
  await broadcastState();
  res.sendStatus(200);
});

// Reset Court Score & Predictions
app.post('/api/courts/:id/reset', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id);
  await pool.query('DELETE FROM predictions WHERE court_id = $1', [courtId]);
  await pool.query(
    "UPDATE courts SET sets='{0,0}', games='{0,0}', pts='{0,0}', is_tiebreak=FALSE, history_stack='[]'::jsonb WHERE id=$1",
    [courtId]
  );
  await broadcastState();
  res.sendStatus(200);
});

// Update Doubles Player Names
app.post('/api/courts/:id/names', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id);
  const { t1p1, t1p2, t2p1, t2p2 } = req.body;
  await pool.query(
    'UPDATE courts SET t1p1=$1, t1p2=$2, t2p1=$3, t2p2=$4 WHERE id=$5',
    [t1p1 || 'Player 1A', t1p2 || 'Player 1B', t2p1 || 'Player 2A', t2p2 || 'Player 2B', courtId]
  );
  await broadcastState();
  res.sendStatus(200);
});

// Save Match to History
app.post('/api/courts/:id/save', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id);
  const { rows } = await pool.query('SELECT * FROM courts WHERE id = $1', [courtId]);
  const c = rows.at(0);
  await pool.query(
    'INSERT INTO match_history (court_id, team1_names, team2_names, final_sets, final_games) VALUES ($1,$2,$3,$4,$5)',
    [courtId, `${c.t1p1} & ${c.t1p2}`, `${c.t2p1} & ${c.t2p2}`, `${c.sets.at(0)}-${c.sets.at(1)}`, `${c.games.at(0)}-${c.games.at(1)}`]
  );
  await broadcastState();
  res.sendStatus(200);
});

// Public Audience Prediction Endpoint
app.post('/api/courts/:id/predict', async (req, res) => {
  const courtId = parseInt(req.params.id);
  const { predictor_name, team1_prob } = req.body;
  await pool.query(
    'INSERT INTO predictions (court_id, predictor_name, team1_prob) VALUES ($1, $2, $3)',
    [courtId, predictor_name || 'Anonymous', parseInt(team1_prob)]
  );
  await broadcastState();
  res.sendStatus(200);
});

const PORT = process.env.PORT || 3000;
initDB().then(() => {
  server.listen(PORT,'0.0.0.0', () => 
console.log(`Server live on port ${PORT}`));
}).catch(err => console.error('DB Init Error:', err));

/*
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`3-Court Tennis Scoreboard running on port ${PORT}`);
});*/

