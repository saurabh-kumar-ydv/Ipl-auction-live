
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { testDatabase } = require('./db');

const app = express();
const server = http.createServer(app);

app.use(express.json());

const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY;

const rooms = new Map();

// Serve homepage
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Server health check
app.get('/health', (req, res) => {
    res.json({
        status: 'OK',
        service: 'IPL Auction Server'
    });
});

// PostgreSQL health check
app.get('/health/db', async (req, res) => {
    try {
        const result = await testDatabase();

        res.json({
            status: 'connected',
            database: 'PostgreSQL',
            serverTime: result.server_time
        });
    } catch (error) {
        console.error('Database error:', error.message);

        res.status(500).json({
            status: 'disconnected',
            error: 'Database connection failed'
        });
    }
});

function cleanRoom(s) {
    return String(s || 'default')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 40);
}

// Socket.IO multiplayer
io.on('connection', socket => {

    socket.on('room:join', (data = {}, cb) => {
        const {
            room,
            role,
            team,
            adminKey
        } = data;

        const key = cleanRoom(room);

        if (!key) {
            return cb?.({
                ok: false,
                error: 'Invalid room'
            });
        }

        if (!['admin', 'owner'].includes(role)) {
            return cb?.({
                ok: false,
                error: 'Invalid role'
            });
        }

        if (role === 'admin' &&
            (!ADMIN_KEY || adminKey !== ADMIN_KEY)) {
            return cb?.({
                ok: false,
                error: 'Invalid admin key'
            });
        }

        socket.data.room = key;
        socket.data.role = role;
        socket.data.team = team;

        socket.join(key);

        if (!rooms.has(key)) {
            rooms.set(key, {
                idx: 0,
                bid: 2,
                leader: null,
                teams: []
            });
        }

        cb?.({
            ok: true,
            state: rooms.get(key)
        });
    });

    socket.on('state:update', incoming => {
        const room = socket.data.room;

        if (!room || !rooms.has(room)) return;

        // Only admins can update state
        if (socket.data.role !== 'admin') return;

        if (!incoming || typeof incoming !== 'object') return;

        rooms.set(room, incoming);

        io.to(room).emit('state:update', incoming);
    });

    socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);
    });
});

// Error handler
app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({
        error: 'Internal server error'
    });
});

// Start server
server.listen(PORT, () => {
    console.log(
        `IPL Auction server running on port ${PORT}`
    );
});

