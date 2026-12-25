
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '12345';

const rooms = new Map();

// Serve index.html from repository root
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Health check
app.get('/health', (req, res) => {
    res.json({ status: 'OK' });
});

function cleanRoom(s) {
    return String(s || 'default')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '')
        .slice(0, 40);
}

io.on('connection', socket => {

    socket.on('room:join', ({ room, role, team, adminKey } = {}, cb) => {
        const key = cleanRoom(room);

        if (!key) {
            return cb?.({ ok: false, error: 'Invalid room' });
        }

        if (role === 'admin' && adminKey !== ADMIN_KEY) {
            return cb?.({ ok: false, error: 'Invalid admin key' });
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

        // Only admins can update auction state
        if (socket.data.role !== 'admin') return;

        rooms.set(room, incoming);

        io.to(room).emit('state:update', incoming);
    });

    socket.on('disconnect', () => {
        // Client disconnected
    });
});

server.listen(PORT, () => {
    console.log(`IPL Auction server running on port ${PORT}`);
});
