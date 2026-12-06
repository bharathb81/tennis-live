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

function normalizeServer(val) {
  return val === 1 ? 1 : 0;
}

function normalizeSetHistory(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function recordCompletedSet(setHistory, finalGames, winnerIdx, tbPts = null) {
  const next = normalizeSetHistory(setHistory).map(entry => ({
    games: Array.isArray(entry.games) ? [...entry.games] : [0, 0],
    winner: entry.winner === 1 ? 1 : 0,
    tbPts: Array.isArray(entry.tbPts) ? [...entry.tbPts] : null
  }));
  if (next.length < 3) {
    next.push({
      games: [finalGames[0] || 0, finalGames[1] || 0],
      winner: winnerIdx === 1 ? 1 : 0,
      tbPts: Array.isArray(tbPts) ? [tbPts[0] || 0, tbPts[1] || 0] : null
    });
  }
  return next;
}

async function initDB() {
  await pool.query(
    'CREATE TABLE IF NOT EXISTS courts (' +
      'id INT PRIMARY KEY,' +
      "t1p1 TEXT DEFAULT 'Player 1A'," +
      "t1p2 TEXT DEFAULT 'Player 1B'," +
      "t2p1 TEXT DEFAULT 'Player 2A'," +
      "t2p2 TEXT DEFAULT 'Player 2B'," +
      "sets INT[] DEFAULT '{0,0}'," +
      "games INT[] DEFAULT '{0,0}'," +
      "pts INT[] DEFAULT '{0,0}'," +
      'is_tiebreak BOOLEAN DEFAULT FALSE,' +
      'server INT DEFAULT 0,' +
      'tb_start_server INT DEFAULT 0,' +
      'deuce_count INT DEFAULT 0,' +
      "set_history JSONB DEFAULT '[]'::jsonb," +
      "history_stack JSONB DEFAULT '[]'::jsonb" +
    ')'
  );

  await pool.query('ALTER TABLE courts ADD COLUMN IF NOT EXISTS is_tiebreak BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE courts ADD COLUMN IF NOT EXISTS server INT DEFAULT 0');
  await pool.query('ALTER TABLE courts ADD COLUMN IF NOT EXISTS tb_start_server INT DEFAULT 0');
  await pool.query('ALTER TABLE courts ADD COLUMN IF NOT EXISTS deuce_count INT DEFAULT 0');
  await pool.query("ALTER TABLE courts ADD COLUMN IF NOT EXISTS set_history JSONB DEFAULT '[]'::jsonb");
  await pool.query('INSERT INTO courts (id) VALUES (1), (2), (3) ON CONFLICT DO NOTHING');

  await pool.query(
    'CREATE TABLE IF NOT EXISTS predictions (' +
      'id SERIAL PRIMARY KEY,' +
      'court_id INT REFERENCES courts(id) ON DELETE CASCADE,' +
      'predictor_name TEXT NOT NULL,' +
      'team1_prob INT CHECK (team1_prob >= 0 AND team1_prob <= 100),' +
      'created_at TIMESTAMP DEFAULT NOW()' +
    ')'
  );

  await pool.query(
    'CREATE TABLE IF NOT EXISTS match_history (' +
      'id SERIAL PRIMARY KEY,' +
      'court_id INT,' +
      'team1_names TEXT,' +
      'team2_names TEXT,' +
      'final_sets TEXT,' +
      'final_games TEXT,' +
      'saved_at TIMESTAMP DEFAULT NOW()' +
    ')'
  );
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
  try {
    io.emit('state_update', await getFullState());
  } catch (err) {
    console.error('Broadcast error:', err);
  }
}

io.on('connection', async (socket) => {
  try {
    socket.emit('state_update', await getFullState());
  } catch (err) {
    console.error('Initial socket state error:', err);
  }
});

app.get('/api/state', async (req, res) => {
  try {
    res.json(await getFullState());
  } catch (err) {
    console.error('GET /api/state error:', err);
    res.status(500).json({ error: 'Failed to load state' });
  }
});

app.post('/api/verify-pin', requirePin, (req, res) => {
  res.json({ ok: true });
});

app.post('/api/courts/:id/server', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id, 10);
  const { rows } = await pool.query('SELECT * FROM courts WHERE id = $1', [courtId]);
  const c = rows[0];
  if (!c) return res.status(404).json({ error: 'Court not found' });

  const prevServer = normalizeServer(c.server);
  const prevTbStartServer = normalizeServer(c.tb_start_server);
  const prevDeuceCount = c.deuce_count || 0;
  const prevSetHistory = normalizeSetHistory(c.set_history);
  const nextServer = req.body.server === 1
    ? 1
    : (req.body.server === 0 ? 0 : (prevServer === 0 ? 1 : 0));

  const stack = Array.isArray(c.history_stack) ? [...c.history_stack] : [];
  stack.push({
    sets: [...c.sets],
    games: [...c.games],
    pts: [...c.pts],
    is_tiebreak: Boolean(c.is_tiebreak),
    server: prevServer,
    tb_start_server: prevTbStartServer,
    deuce_count: prevDeuceCount,
    set_history: prevSetHistory
  });
  if (stack.length > 30) stack.shift();

  let nextTbStartServer = prevTbStartServer;
  if (c.is_tiebreak && ((c.pts[0] || 0) + (c.pts[1] || 0)) === 0) {
    nextTbStartServer = nextServer;
  }

  await pool.query(
    'UPDATE courts SET server=$1, tb_start_server=$2, history_stack=$3 WHERE id=$4',
    [nextServer, nextTbStartServer, JSON.stringify(stack), courtId]
  );
  await broadcastState();
  res.sendStatus(200);
});

app.post('/api/courts/:id/point', requirePin, async (req, res) => {
  const courtId = parseInt(req.params.id, 10);
  const { teamIdx } = req.body;
  const { rows } = await pool.query('SELECT * FROM courts WHERE id = $1', [courtId]);
  const c = rows[0];
  if (!c) return res.status(404).json({ error: 'Court not found' });

  const existingSets = normalizeSetHistory(c.set_history);
  const totalSetsWon = (c.sets?.[0] || 0) + (c.sets?.[1] || 0);
  if (existingSets.length >= 3 || totalSetsWon >= 3) {
    return res.status(400).json({ error: '3 sets completed — scoring is locked' });
  }

  const prevSets = [...c.sets];
  const prevGames = [...c.games];
  const prevPts = [...c.pts];
  const prevTiebreak = Boolean(c.is_tiebreak);
  const prevServer = normalizeServer(c.server);
  const prevTbStartServer = normalizeServer(c.tb_start_server);
  const prevDeuceCount = c.deuce_count || 0;
  const prevSetHistory = normalizeSetHistory(c.set_history);

  const stack = Array.isArray(c.history_stack) ? [...c.history_stack] : [];
  stack.push({
    sets: prevSets,
    games: prevGames,
    pts: prevPts,
    is_tiebreak: prevTiebreak,
    server: prevServer,
    tb_start_server: prevTbStartServer,
    deuce_count: prevDeuceCount,
    set_history: prevSetHistory
  });
  if (stack.length > 30) stack.shift();

  const other = teamIdx === 0 ? 1 : 0;
  let sets = [...prevSets];
