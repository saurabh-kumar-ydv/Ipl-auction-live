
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
const SPORTMONKS_API_KEY =
    process.env.SPORTMONKS_API_KEY ||
    process.env.SPORTMONKS_API_TOKEN;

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
app.use(express.static(path.join(__dirname, 'public')));

// Also support index.html in the repository root.
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'), err => {
        if (err && !res.headersSent) {
            res.status(404).send('IPL Auction frontend not found.');
        }
    });
});

// --------------------------------------------------
// DATABASE INITIALIZATION AND MIGRATIONS
// --------------------------------------------------

async function initializeDatabase() {
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Create tables if they do not already exist.
        await client.query(`
            CREATE TABLE IF NOT EXISTS auction_state (
                room_id TEXT,
                state JSONB DEFAULT '{}',
                updated_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS auction_events (
                id BIGSERIAL PRIMARY KEY,
                room_id TEXT,
                event_type TEXT DEFAULT 'event',
                details JSONB DEFAULT '{}',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS auction_settings (
                room_id TEXT,
                settings JSONB DEFAULT '{}',
                updated_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS teams (
                id BIGSERIAL PRIMARY KEY,
                room_id TEXT,
                team_code TEXT,
                team_name TEXT,
                purse NUMERIC(12,2) DEFAULT 120
            );

            CREATE TABLE IF NOT EXISTS players (
                id BIGSERIAL PRIMARY KEY,
                sportmonks_id BIGINT UNIQUE,
                name TEXT,
                country TEXT,
                image_url TEXT,
                raw_json JSONB DEFAULT '{}',
                updated_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS player_seasons (
                id BIGSERIAL PRIMARY KEY,
                player_id BIGINT REFERENCES players(id) ON DELETE CASCADE,
                season_year INTEGER,
                team_name TEXT,
                raw_json JSONB DEFAULT '{}'
            );

            CREATE TABLE IF NOT EXISTS bids (
                id BIGSERIAL PRIMARY KEY,
                room_id TEXT,
                player_id TEXT,
                team_code TEXT,
                amount NUMERIC(12,2),
                created_at TIMESTAMPTZ DEFAULT NOW()
            );

            CREATE TABLE IF NOT EXISTS squad (
                id BIGSERIAL PRIMARY KEY,
                room_id TEXT,
                team_code TEXT,
                player_id TEXT,
                player_name TEXT,
                sold_price NUMERIC(12,2),
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
        `);

        // Add missing columns to older installations.
        // CREATE TABLE IF NOT EXISTS alone does not do this.
        const migrations = [
            `ALTER TABLE auction_state ADD COLUMN IF NOT EXISTS room_id TEXT`,
            `ALTER TABLE auction_state ADD COLUMN IF NOT EXISTS state JSONB DEFAULT '{}'`,
            `ALTER TABLE auction_state ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,

            `ALTER TABLE auction_events ADD COLUMN IF NOT EXISTS room_id TEXT`,
            `ALTER TABLE auction_events ADD COLUMN IF NOT EXISTS event_type TEXT DEFAULT 'event'`,
            `ALTER TABLE auction_events ADD COLUMN IF NOT EXISTS details JSONB DEFAULT '{}'`,
            `ALTER TABLE auction_events ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`,

            `ALTER TABLE auction_settings ADD COLUMN IF NOT EXISTS room_id TEXT`,
            `ALTER TABLE auction_settings ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'`,
            `ALTER TABLE auction_settings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,

            `ALTER TABLE teams ADD COLUMN IF NOT EXISTS room_id TEXT`,
            `ALTER TABLE teams ADD COLUMN IF NOT EXISTS team_code TEXT`,
            `ALTER TABLE teams ADD COLUMN IF NOT EXISTS team_name TEXT`,
            `ALTER TABLE teams ADD COLUMN IF NOT EXISTS purse NUMERIC(12,2) DEFAULT 120`,

            `ALTER TABLE players ADD COLUMN IF NOT EXISTS sportmonks_id BIGINT`,
            `ALTER TABLE players ADD COLUMN IF NOT EXISTS name TEXT`,
            `ALTER TABLE players ADD COLUMN IF NOT EXISTS country TEXT`,
            `ALTER TABLE players ADD COLUMN IF NOT EXISTS image_url TEXT`,
            `ALTER TABLE players ADD COLUMN IF NOT EXISTS raw_json JSONB DEFAULT '{}'`,
            `ALTER TABLE players ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,

            `ALTER TABLE player_seasons ADD COLUMN IF NOT EXISTS player_id BIGINT`,
            `ALTER TABLE player_seasons ADD COLUMN IF NOT EXISTS season_year INTEGER`,
            `ALTER TABLE player_seasons ADD COLUMN IF NOT EXISTS team_name TEXT`,
            `ALTER TABLE player_seasons ADD COLUMN IF NOT EXISTS raw_json JSONB DEFAULT '{}'`,

            `ALTER TABLE bids ADD COLUMN IF NOT EXISTS room_id TEXT`,
            `ALTER TABLE bids ADD COLUMN IF NOT EXISTS player_id TEXT`,
            `ALTER TABLE bids ADD COLUMN IF NOT EXISTS team_code TEXT`,
            `ALTER TABLE bids ADD COLUMN IF NOT EXISTS amount NUMERIC(12,2)`,
            `ALTER TABLE bids ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`,

            `ALTER TABLE squad ADD COLUMN IF NOT EXISTS room_id TEXT`,
            `ALTER TABLE squad ADD COLUMN IF NOT EXISTS team_code TEXT`,
            `ALTER TABLE squad ADD COLUMN IF NOT EXISTS player_id TEXT`,
            `ALTER TABLE squad ADD COLUMN IF NOT EXISTS player_name TEXT`,
            `ALTER TABLE squad ADD COLUMN IF NOT EXISTS sold_price NUMERIC(12,2)`,
            `ALTER TABLE squad ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`
        ];

        for (const sql of migrations) {
            await client.query(sql);
        }

        // Give old rows a distinct legacy room ID if room_id was absent.
        // This avoids overwriting or deleting existing rows.
        const tables = [
            'auction_state',
            'auction_events',
            'auction_settings',
            'teams',
            'bids',
            'squad'
        ];

        for (const table of tables) {
            await client.query(`
                UPDATE ${table}
                SET room_id = 'legacy-' || ctid::text
                WHERE room_id IS NULL
            `);
        }

        // Fill missing JSON and timestamp values.
        await client.query(`
            UPDATE auction_state SET state = '{}'::jsonb WHERE state IS NULL;
            UPDATE auction_state SET updated_at = NOW() WHERE updated_at IS NULL;

            UPDATE auction_events SET event_type = 'event' WHERE event_type IS NULL;
            UPDATE auction_events SET details = '{}'::jsonb WHERE details IS NULL;
            UPDATE auction_events SET created_at = NOW() WHERE created_at IS NULL;

            UPDATE auction_settings SET settings = '{}'::jsonb WHERE settings IS NULL;
            UPDATE auction_settings SET updated_at = NOW() WHERE updated_at IS NULL;

            UPDATE players SET raw_json = '{}'::jsonb WHERE raw_json IS NULL;
            UPDATE players SET updated_at = NOW() WHERE updated_at IS NULL;

            UPDATE player_seasons SET raw_json = '{}'::jsonb WHERE raw_json IS NULL;
            UPDATE bids SET created_at = NOW() WHERE created_at IS NULL;
            UPDATE squad SET created_at = NOW() WHERE created_at IS NULL;
        `);

        // Indexes are created only after missing columns are added.
        await client.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_auction_state_room
                ON auction_state(room_id);

            CREATE UNIQUE INDEX IF NOT EXISTS idx_auction_settings_room
                ON auction_settings(room_id);

            CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_room_code
                ON teams(room_id, team_code);

            CREATE UNIQUE INDEX IF NOT EXISTS idx_players_sportmonks
                ON players(sportmonks_id)
                WHERE sportmonks_id IS NOT NULL;

            CREATE INDEX IF NOT EXISTS idx_events_room
                ON auction_events(room_id, created_at);

            CREATE INDEX IF NOT EXISTS idx_bids_room
                ON bids(room_id, created_at);

            CREATE INDEX IF NOT EXISTS idx_squad_room
                ON squad(room_id, team_code);

            CREATE INDEX IF NOT EXISTS idx_players_name
                ON players(name);
        `);

        await client.query('COMMIT');
        console.log('PostgreSQL database migrations completed successfully.');

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Database migration failed:', error);
        throw error;
    } finally {
        client.release();
    }
}

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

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

function requireAdmin(req, res, next) {
    const supplied = req.headers['x-admin-key'];

    if (!supplied || supplied !== ADMIN_KEY) {
        return res.status(401).json({ error: 'Unauthorized' });
    }

    next();
}

async function getState(room) {
    const result = await pool.query(
        'SELECT state FROM auction_state WHERE room_id = $1',
        [room]
    );

    if (result.rows.length) {
        return result.rows[0].state;
    }

    const state = defaultState();

    await pool.query(
        `INSERT INTO auction_state(room_id, state)
         VALUES($1, $2::jsonb)
         ON CONFLICT(room_id) DO NOTHING`,
        [room, JSON.stringify(state)]
    );

    // Read again in case another request created the room concurrently.
    const saved = await pool.query(
        'SELECT state FROM auction_state WHERE room_id = $1',
        [room]
    );

    return saved.rows[0]?.state || state;
}

async function saveState(room, state) {
    await pool.query(
        `INSERT INTO auction_state(room_id, state, updated_at)
         VALUES($1, $2::jsonb, NOW())
         ON CONFLICT(room_id)
         DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()`,
        [room, JSON.stringify(state)]
    );

    io.to(room).emit('state:update', state);
}

async function logEvent(room, type, details = {}) {
    await pool.query(
        `INSERT INTO auction_events(room_id, event_type, details)
         VALUES($1, $2, $3::jsonb)`,
        [room, type, JSON.stringify(details)]
    );
}

// --------------------------------------------------
// HEALTH AND DATABASE ROUTES
// --------------------------------------------------

app.get('/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');

        res.json({
            status: 'connected',
            database: 'PostgreSQL',
            sportmonksConfigured: Boolean(SPORTMONKS_API_KEY),
            serverTime: new Date().toISOString()
        });
    } catch (error) {
        console.error('Health check failed:', error.message);
        res.status(503).json({ status: 'database_error' });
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
        console.error(error);
        res.status(500).json({ error: 'Unable to read tables' });
    }
});

// --------------------------------------------------
// AUCTION REST ROUTES
// --------------------------------------------------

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
        console.error('Events error:', error.message);
        res.status(500).json({ error: 'Unable to load events' });
    }
});

// --------------------------------------------------
// SPORTMONKS API
// --------------------------------------------------

async function sportmonksRequest(endpoint, params = {}) {
    if (!SPORTMONKS_API_KEY) {
        const error = new Error('SportMonks API key is not configured');
        error.status = 503;
        throw error;
    }

    const allowed = ['leagues', 'seasons', 'teams', 'players'];

    if (!allowed.includes(endpoint)) {
        const error = new Error('Unsupported SportMonks endpoint');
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
        const error = new Error(`SportMonks HTTP ${response.status}`);
        error.status = response.status;
        throw error;
    }

    return data;
}

// API key remains server-side.
app.get('/api/sportmonks/:endpoint', async (req, res) => {
    try {
        const data = await sportmonksRequest(
            req.params.endpoint,
            {
                include: req.query.include,
                'filter[name]': req.query.name,
                'filter[league_id]': req.query.league_id,
                'filter[season_id]': req.query.season_id,
                page: req.query.page
            }
        );

        res.json(data);
    } catch (error) {
        console.error('SportMonks error:', error.message);
        res.status(error.status || 502).json({ error: error.message });
    }
});

// Import players. This route requires the admin key.
app.post('/api/sportmonks/import-players', requireAdmin, async (req, res) => {
    try {
        const data = await sportmonksRequest('players', {
            include: 'career',
            page: req.body.page || 1
        });

        const players = Array.isArray(data.data) ? data.data : [];
        let imported = 0;

        for (const player of players) {
            if (!player.id) continue;

            const name = player.fullname ||
                `${player.firstname || ''} ${player.lastname || ''}`.trim();

            if (!name) continue;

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
            pagination: data.pagination || null,
            message: 'This page of players was imported.'
        });
    } catch (error) {
        console.error('Player import error:', error.message);
        res.status(error.status || 500).json({ error: error.message });
    }
});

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
        console.error('Player query error:', error.message);
        res.status(500).json({ error: 'Unable to load players' });
    }
});

// --------------------------------------------------
// SOCKET.IO MULTIPLAYER
// --------------------------------------------------

io.on('connection', socket => {
    console.log('Socket connected:', socket.id);

    socket.on('room:join', async (payload = {}, callback) => {
        try {
            const room = cleanRoom(payload.room);
            const role = payload.role;
            const team = payload.team;

            if (!['admin', 'owner', 'team'].includes(role)) {
                return callback?.({ ok: false, error: 'Invalid role' });
            }

            if (role === 'admin' && payload.adminKey !== ADMIN_KEY) {
                return callback?.({ ok: false, error: 'Invalid admin key' });
            }

            if (role !== 'admin' && !team) {
                return callback?.({ ok: false, error: 'Select a team' });
            }

            socket.data.room = room;
            socket.data.role = role;
            socket.data.team = team || null;

            socket.join(room);

            const state = await getState(room);

            callback?.({ ok: true, state });
        } catch (error) {
            console.error('Room join error:', error.message);
            callback?.({ ok: false, error: 'Unable
