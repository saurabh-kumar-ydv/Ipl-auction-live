const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'auction123';
const rooms = new Map();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req,res) => res.json({ok:true, service:'IPL Auction live server'}));
function cleanRoom(s){ return String(s || '').trim().replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,40); }
io.on('connection', socket => {
  socket.on('room:join', ({room, role, team, adminKey}, cb) => {
    const key = cleanRoom(room);
    if (!key) return cb?.({ok:false,error:'Room code required'});
    if (role === 'admin' && adminKey !== ADMIN_KEY) return cb?.({ok:false,error:'Incorrect admin key'});
    socket.data.room = key; socket.data.role = role; socket.data.team = team;
    socket.join(key);
    if (!rooms.has(key)) rooms.set(key, null);
    let state = rooms.get(key);
    if (!state) {
      state = {idx:0,bid:2,leader:null,phase:'waiting',sold:{},unsold:[],budget:120,playerCount:10,overseasLimit:8,squadLimit:25,teams:['Mumbai Indians','Chennai Super Kings','Royal Challengers Bengaluru','Kolkata Knight Riders','Delhi Capitals','Punjab Kings','Rajasthan Royals','Sunrisers Hyderabad','Lucknow Super Giants','Gujarat Titans'],purses:{},squads:{},feed:['Auction room created. Waiting for admin.']};
      state.teams.forEach(t=>{state.purses[t]=120;state.squads[t]=[]}); rooms.set(key,state);
    }
    cb?.({ok:true,state});
  });
  socket.on('state:update', incoming => {
    const room = socket.data.room;
    if (!room || !rooms.has(room) || !incoming || typeof incoming !== 'object') return;
    // Only joined room members can publish room state. In a production deployment, add
    // authenticated users and server-side validation for every auction action.
    rooms.set(room, incoming);
    io.to(room).emit('state:update', incoming);
  });
  socket.on('disconnect',()=>{});
});
server.listen(PORT,()=>console.log(`IPL Auction server listening on ${PORT}`));
