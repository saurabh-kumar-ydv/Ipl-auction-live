
'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const { Pool } = require('pg');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY;
const SPORTMONKS_API_KEY = process.env.SPORTMONKS_API_KEY;
const SPORTMONKS_BASE = 'https://cricket.sportmonks.com/api/v2.0';

if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing in Render Environment Variables');
}

if (!ADMIN_KEY) {
    throw new Error('ADMIN_KEY is missing in Render Environment Variables');
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost')
        ? false
        : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
});

const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

app.use(express.json({ limit: '1mb' }));

// Serve frontend files from public/
app.use(express.static(path.join(__dirname, 'public')));

// Also support index.html in the repository root.
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'), err => {
        if (err) {
            res.sendFile(path.join(__dirname, 'index.html'), rootErr => {
                if (rootErr) {
                    res.status(404).send(
                        'Frontend not found. Add index.html to the public folder.'
                    );
                }
            });
        }
    });
});

// ---------------- DATABASE ----------------

async function initializeDatabase() {
    // Create the tables if they do not already exist.
    await pool.query(`
        CREATE TABLE IF NOT EXISTS auction_state (
            room_id TEXT,
            state JSONB NOT NULL DEFAULT '{}',
            updated_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS auction_events (
            id BIGSERIAL PRIMARY KEY,
            room_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            details JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS auction_settings (
            room_id TEXT PRIMARY KEY,
            settings JSONB NOT NULL DEFAULT '{}',
            updated_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS teams (
            id BIGSERIAL PRIMARY KEY,
            room_id TEXT NOT NULL,
            team_code TEXT NOT NULL,
            team_name TEXT NOT NULL,
            purse NUMERIC(12,2) NOT NULL DEFAULT 120,
            UNIQUE(room_id, team_code)
        );

        CREATE TABLE IF NOT EXISTS players (
            id BIGSERIAL PRIMARY KEY,
            sportmonks_id BIGINT UNIQUE,
            name TEXT NOT NULL,
            country TEXT,
            image_url TEXT,
            raw_json JSONB DEFAULT '{}',
            updated_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS player_seasons (
            id BIGSERIAL PRIMARY KEY,
            player_id BIGINT REFERENCES players(id) ON DELETE CASCADE,
            season_year INTEGER NOT NULL,
            team_name TEXT,
            raw_json JSONB DEFAULT '{}',
            UNIQUE(player_id, season_year, team_name)
        );

        CREATE TABLE IF NOT EXISTS bids (
            id BIGSERIAL PRIMARY KEY,
            room_id TEXT NOT NULL,
            player_id TEXT,
            team_code TEXT NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS squad (
            id BIGSERIAL PRIMARY KEY,
            room_id TEXT NOT NULL,
            team_code TEXT NOT NULL,
            player_id TEXT NOT NULL,
            player_name TEXT NOT NULL,
            sold_price NUMERIC(12,2) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(room_id, player_id)
        );
    `);

    // Migration for installations where auction_state existed
    // with an older schema that did not contain room_id.
    await pool.query(`
        ALTER TABLE auction_state
        ADD COLUMN IF NOT EXISTS room_id TEXT;

        ALTER TABLE auction_state
        ADD COLUMN IF NOT EXISTS state JSONB DEFAULT '{}';

        ALTER TABLE auction_state
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

        CREATE UNIQUE INDEX IF NOT EXISTS auction_state_room_id_unique
        ON auction_state(room_id);
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_events_room
        ON auction_events(room_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_bids_room
        ON bids(room_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_squad_room
        ON squad(room_id, team_code);
    `);

    console.log('PostgreSQL database initialized successfully');
}

// ---------------- HELPERS ----------------

function cleanRoom(value) {
    return String(value || 'default')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 40) || 'default';
}

function defaultState() {
    return {
        idx: 0,
        bid: 2,
        leader: null,
        status: 'waiting',
        currentPlayer: null,
        players: [],
        teams: [],
        settings: {
            budget: 120,
            overseasLimit: 8,
            squadSize: 25,
            playerLimit: 100,
            bidIncrement: 0.25
        },
        history: []
    };
}

function isValidAmount(value) {
    return Number.isFinite(Number(value)) && Number(value) > 0;
}

async function getState(room) {
    const result = await pool.query(
        'SELECT state FROM auction_state WHERE room_id = $1',
        [room]
    );

    if (result.rows.length > 0) {
        return result.rows[0].state || defaultState();
    }

    const state = defaultState();

    await pool.query(
        `INSERT INTO auction_state(room_id, state)
         VALUES($1, $2::jsonb)
         ON CONFLICT(room_id) DO NOTHING`,
        [room, JSON.stringify(state)]
    );

    return state;
}

async function saveState(room, state) {
    await pool.query(
        `INSERT INTO auction_state(room_id, state, updated_at)
         VALUES($1, $2::jsonb, NOW())
         ON CONFLICT(room_id)
         DO UPDATE SET
            state = EXCLUDED.state,
            updated_at = NOW()`,
        [room, JSON.stringify(state)]
    );

    io.to(room).emit('state:update', state);
}

async function logEvent(room, eventType, details = {}) {
    await pool.query(
        `INSERT INTO auction_events(room_id, event_type, details)
         VALUES($1, $2, $3::jsonb)`,
        [room, eventType, JSON.stringify(details)]
    );
}

// ---------------- HEALTH CHECKS ----------------

app.get('/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');

        res.json({
            status: 'connected',
            service: 'IPL Auction Server',
            database: 'PostgreSQL',
            sportmonksConfigured: Boolean(SPORTMONKS_API_KEY),
            serverTime: new Date().toISOString()
        });
    } catch (error) {
        console.error('Health check error:', error.message);

        res.status(503).json({
            status: 'database_error',
            message: 'Database connection failed'
        });
    }
});

app.get('/api/db/tables', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT tablename
            FROM pg_tables
            WHERE schemaname = 'public'
            ORDER BY tablename
        `);

        res.json({
            status: 'ok',
            tables: result.rows.map(row => row.tablename)
        });
    } catch (error) {
        console.error('Table check error:', error.message);
        res.status(500).json({ error: 'Unable to read database tables' });
    }
});

// ---------------- AUCTION REST API ----------------

app.get('/api/auction/:room', async (req, res) => {
    try {
        const room = cleanRoom(req.params.room);
        const state = await getState(room);

        res.json({ ok: true, state });
    } catch (error) {
        console.error('Auction load error:', error.message);
        res.status(500).json({ error: 'Unable to load auction' });
    }
});

app.get('/api/auction/:room/events', async (req, res) => {
    try {
        const room = cleanRoom(req.params.room);

        const result = await pool.query(
            `SELECT id, event_type, details, created_at
             FROM auction_events
             WHERE room_id = $1
             ORDER BY id DESC
             LIMIT 100`,
            [room]
        );

        res.json({ events: result.rows });
    } catch (error) {
        console.error('Event load error:', error.message);
        res.status(500).json({ error: 'Unable to load events' });
    }
});

// ---------------- PLAYERS API ----------------

app.get('/api/players', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, sportmonks_id, name, country, image_url
             FROM players
             ORDER BY name ASC
             LIMIT 1000`
        );

        res.json({ players: result.rows });
    } catch (error) {
        console.error('Player load error:', error.message);
        res.status(500).json({ error: 'Unable to load players' });
    }
});

// ---------------- SPORTMONKS API ----------------

// The API token is only used on the server.
// Never place it in frontend JavaScript.
async function sportmonksRequest(endpoint, params = {}) {
    if (!SPORTMONKS_API_KEY) {
        const error = new Error('SPORTMONKS_API_KEY is not configured');
        error.status = 503;
        throw error;
    }

    const allowedEndpoints = [
        'leagues',
        'seasons',
        'teams',
        'players'
    ];

    if (!allowedEndpoints.includes(endpoint)) {
        const error = new Error('Unsupported Sportmonks endpoint');
        error.status = 400;
        throw error;
    }

    const url = new URL(`${SPORTMONKS_BASE}/${endpoint}`);

    url.searchParams.set('api_token', SPORTMONKS_API_KEY);

    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && String(value).length) {
            url.searchParams.set(key, String(value));
        }
    }

    const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20000)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
        const error = new Error(
            `Sportmonks returned HTTP ${response.status}`
        );
        error.status = response.status;
        throw error;
    }

    return data;
}

app.get('/api/sportmonks/:endpoint', async (req, res) => {
    try {
        const data = await sportmonksRequest(
            req.params.endpoint,
            {
                include: req.query.include,
                'filter[name]': req.query.name,
                'filter[league_id]': req.query.league_id,
                'filter[season_id]': req.query.season_id
            }
        );

        res.json(data);
    } catch (error) {
        console.error('Sportmonks error:', error.message);

        res.status(error.status || 502).json({
            error: error.message
        });
    }
});

// Import players from the first Sportmonks response page.
// This endpoint does not guarantee a complete IPL player database.
app.post('/api/sportmonks/import-players', async (req, res) => {
    try {
        const data = await sportmonksRequest('players', {
            include: 'career'
        });

        const players = Array.isArray(data.data) ? data.data : [];
        let imported = 0;

        for (const player of players) {
            if (!player.id || (!player.fullname && !player.firstname)) {
                continue;
            }

            const name = player.fullname ||
                `${player.firstname || ''} ${player.lastname || ''}`.trim();

            await pool.query(
                `INSERT INTO players
                    (sportmonks_id, name, country, image_url, raw_json, updated_at)
                 VALUES($1, $2, $3, $4, $5::jsonb, NOW())
                 ON CONFLICT(sportmonks_id)
                 DO UPDATE SET
                    name = EXCLUDED.name,
                    country = EXCLUDED.country,
                    image_url = EXCLUDED.image_url,
                    raw_json = EXCLUDED.raw_json,
                    updated_at = NOW()`,
                [
                    player.id,
                    name,
                    player.country_id ? String(player.country_id) : null,
                    player.image_path || null,
                    JSON.stringify(player)
                ]
            );

            imported++;
        }

        res.json({
            ok: true,
            imported,
            message: 'Players imported into PostgreSQL'
        });
    } catch (error) {
        console.error('Player import error:', error.message);

        res.status(error.status || 500).json({
            error: error.message
        });
    }
});

// ---------------- SOCKET.IO MULTIPLAYER ----------------

io.on('connection', socket => {
    console.log('Socket connected:', socket.id);

    socket.on('room:join', async (payload = {}, callback) => {
        try {
            const room = cleanRoom(payload.room);
            const role = payload.role;
            const team = payload.team;

            if (!['admin', 'owner', 'team'].includes(role)) {
                return callback?.({
                    ok: false,
                    error: 'Invalid role'
                });
            }

            if (role === 'admin' && payload.adminKey !== ADMIN_KEY) {
                return callback?.({
                    ok: false,
                    error: 'Invalid admin key'
                });
            }

            socket.data.room = room;
            socket.data.role = role;
            socket.data.team = team || null;

            socket.join(room);

            const state = await getState(room);

            callback?.({
                ok: true,
                state
            });

        } catch (error) {
            console.error('Join error:', error.message);

            callback?.({
                ok: false,
                error: 'Unable to join room'
            });
        }
    });

    // Admin-only auction state updates.
    socket.on('state:update', async (incoming, callback) => {
        try {
            const room = socket.data.room;

            if (!room || socket.data.role !== 'admin') {
                return callback?.({
                    ok: false,
                    error: 'Admin access required'
                });
            }

            if (!incoming || typeof incoming !== 'object' ||
                Array.isArray(incoming)) {
                return callback?.({
                    ok: false,
                    error: 'Invalid auction state'
                });
            }

            if (JSON.stringify(incoming).length > 500000) {
                return callback?.({
                    ok: false,
                    error: 'Auction state is too large'
                });
            }

            await saveState(room, incoming);

            await logEvent(room, 'state_updated', {
                admin: socket.id
            });

            callback?.({ ok: true });

        } catch (error) {
            console.error('State update error:', error.message);

            callback?.({
                ok: false,
                error: 'Unable to update auction state'
            });
        }
    });

    // Team owners submit bids through server-side validation.
    socket.on('bid:place', async (payload = {}, callback) => {
        let client;

        try {
            const room = socket.data.room;
            const team = socket.data.team;
            const amount = Number(payload.amount);

            if (!room || !['owner', 'team'].includes(socket.data.role)) {
                return callback?.({
                    ok: false,
                    error: 'Not authorized'
                });
            }

            if (!team || !isValidAmount(amount)) {
                return callback?.({
                    ok: false,
                    error: 'Invalid team or bid'
                });
            }

            client = await pool.connect();

            await client.query('BEGIN');

            const result = await client.query(
                `SELECT state
                 FROM auction_state
                 WHERE room_id = $1
                 FOR UPDATE`,
                [room]
            );

            if (!result.rows.length) {
                await client.query('ROLLBACK');

                return callback?.({
                    ok: false,
                    error: 'Auction not found'
                });
            }

            const state = result.rows[0].state || defaultState();

            if (state.status !== 'live') {
                await client.query('ROLLBACK');

                return callback?.({
                    ok: false,
                    error: 'Bidding is not open'
                });
            }

            const teamData = (state.teams || []).find(
                t => String(t.code || t.id || t.name) === String(team)
            );

            if (!teamData) {
                await client.query('ROLLBACK');

                return callback?.({
                    ok: false,
                    error: 'Team not found'
                });
            }

            const currentBid = Number(state.bid || 0);
            const increment = Number(
                state.settings?.bidIncrement || 0.25
            );

            if (amount < currentBid + increment) {
                await client.query('ROLLBACK');

                return callback?.({
                    ok: false,
                    error: `Minimum next bid is ${currentBid + increment}`
                });
            }

            const purse = Number(
                teamData.purse ??
                teamData.remainingPurse ??
                120
            );

            if (amount > purse) {
                await client.query('ROLLBACK');

                return callback?.({
                    ok: false,
                    error: 'Insufficient purse'
                });
            }

            state.bid = amount;
            state.leader = team;
            state.lastBidAt = new Date().toISOString();

            if (!Array.isArray(state.history)) {
                state.history = [];
            }

            state.history.push({
                type: 'bid',
                team,
                amount,
                time: state.lastBidAt
            });

            await client.query(
                `UPDATE auction_state
                 SET state = $2::jsonb, updated_at = NOW()
                 WHERE room_id = $1`,
                [room, JSON.stringify(state)]
            );

            await client.query(
                `INSERT INTO bids(room_id, player_id, team_code, amount)
                 VALUES($1, $2, $3, $4)`,
                [
                    room,
                    state.currentPlayer?.id
                        ? String(state.currentPlayer.id)
                        : String(state.idx),
                    String(team),
                    amount
                ]
            );

            await client.query(
                `INSERT INTO auction_events(room_id, event_type, details)
                 VALUES($1, 'bid', $2::jsonb)`,
                [room, JSON.stringify({ team, amount })]
            );

            await client.query('COMMIT');

            io.to(room).emit('state:update', state);

            callback?.({
                ok: true,
       
