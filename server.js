
const express = require("express");
const http = require("http");
const path = require("path");
const { Pool } = require("pg");
const { Server } = require("socket.io");
require("dotenv").config();

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY;
const SPORTMONKS_API_KEY = process.env.SPORTMONKS_API_KEY;
const SPORTMONKS_BASE = "https://cricket.sportmonks.com/api/v2.0";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is missing");
}

if (!ADMIN_KEY) {
  throw new Error("ADMIN_KEY is missing");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false }
});

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// --------------------------------------------------
// DEFAULT AUCTION STATE
// --------------------------------------------------

function defaultState() {
  return {
    idx: 0,
    bid: 2,
    leader: null,
    phase: "waiting",
    sold: {},
    unsold: [],
    budget: 120,
    playerCount: 10,
    overseasLimit: 8,
    squadLimit: 25,
    teams: [],
    purses: {},
    squads: {},
    feed: ["Auction room created. Waiting for admin."]
  };
}

function normalizeState(input) {
  const base = defaultState();

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return base;
  }

  return {
    ...base,
    ...input,
    idx: Math.max(0, Number(input.idx) || 0),
    bid: Math.max(0, Number(input.bid) || 0),
    teams: Array.isArray(input.teams) ? input.teams : [],
    purses:
      input.purses && typeof input.purses === "object"
        ? input.purses
        : {},
    squads:
      input.squads && typeof input.squads === "object"
        ? input.squads
        : {},
    sold:
      input.sold && typeof input.sold === "object"
        ? input.sold
        : {},
    unsold: Array.isArray(input.unsold) ? input.unsold : [],
    feed: Array.isArray(input.feed) ? input.feed.slice(-100) : []
  };
}

// --------------------------------------------------
// DATABASE SETUP
// Dedicated tables for this live auction application.
// Existing tables are not deleted or modified.
// --------------------------------------------------

async function setupDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ipl_live_state (
      room_id TEXT PRIMARY KEY,
      state JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ipl_live_events (
      id BIGSERIAL PRIMARY KEY,
      room_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      details JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ipl_live_bids (
      id BIGSERIAL PRIMARY KEY,
      room_id TEXT NOT NULL,
      team TEXT NOT NULL,
      amount NUMERIC NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Safely migrate old auction state only if its
  // existing table has the required columns.
  // Never alter or delete the old table.

  const oldColumns = await pool.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'auction_state'
  `);

  const columnNames = oldColumns.rows.map(row => row.column_name);

  if (
    columnNames.includes("room_id") &&
    columnNames.includes("state")
  ) {
    await pool.query(`
      INSERT INTO ipl_live_state (room_id, state)
      SELECT room_id, state
      FROM auction_state
      WHERE room_id IS NOT NULL
        AND state IS NOT NULL
      ON CONFLICT (room_id) DO NOTHING
    `);

    console.log("Compatible old auction state checked.");
  } else {
    console.log(
      "Old auction_state schema is different. Existing data preserved; new live state will be created."
    );
  }

  console.log("IPL live database tables ready.");
}

// --------------------------------------------------
// DATABASE STATE FUNCTIONS
// --------------------------------------------------

async function getState(room) {
  const result = await pool.query(
    `SELECT state
     FROM ipl_live_state
     WHERE room_id = $1`,
    [room]
  );

  if (result.rows.length > 0 && result.rows[0].state) {
    return normalizeState(result.rows[0].state);
  }

  const initial = defaultState();

  await pool.query(
    `INSERT INTO ipl_live_state (room_id, state)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (room_id) DO NOTHING`,
    [room, JSON.stringify(initial)]
  );

  // Read again in case another client created the room
  // at the same time.
  const saved = await pool.query(
    `SELECT state
     FROM ipl_live_state
     WHERE room_id = $1`,
    [room]
  );

  return saved.rows.length
    ? normalizeState(saved.rows[0].state)
    : initial;
}

async function saveState(room, state) {
  const cleanState = normalizeState(state);

  await pool.query(
    `INSERT INTO ipl_live_state (room_id, state, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (room_id)
     DO UPDATE SET
       state = EXCLUDED.state,
       updated_at = NOW()`,
    [room, JSON.stringify(cleanState)]
  );

  io.to(room).emit("state:update", cleanState);

  return cleanState;
}

async function addEvent(room, type, details) {
  await pool.query(
    `INSERT INTO ipl_live_events (room_id, event_type, details)
     VALUES ($1, $2, $3::jsonb)`,
    [room, type, JSON.stringify(details || {})]
  );
}

// --------------------------------------------------
// BASIC API ROUTES
// --------------------------------------------------

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    message: "IPL Auction server is running"
  });
});

app.get("/api/db/tables", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);

    res.json(result.rows.map(row => row.table_name));
  } catch (error) {
    console.error("Database table error:", error);
    res.status(500).json({ error: "Could not list tables" });
  }
});

app.get("/api/auction/:room", async (req, res) => {
  try {
    const room = String(req.params.room || "").trim();

    if (!room) {
      return res.status(400).json({ error: "Room is required" });
    }

    const state = await getState(room);
    res.json(state);
  } catch (error) {
    console.error("Load auction error:", error);
    res.status(500).json({ error: "Could not load auction" });
  }
});

app.get("/api/auction/:room/events", async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT event_type, details, created_at
       FROM ipl_live_events
       WHERE room_id = $1
       ORDER BY id DESC
       LIMIT 100`,
      [req.params.room]
    );

    res.json(result.rows);
  } catch (error) {
    console.error("Load events error:", error);
    res.status(500).json({ error: "Could not load events" });
  }
});

app.get("/api/players", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT *
      FROM players
      LIMIT 500
    `);

    res.json({
      players: result.rows
    });
  } catch (error) {
    // The players table may have a different schema.
    console.error("Players query error:", error.message);

    res.json({
      players: [],
      message: "Player data is not available through this route yet."
    });
  }
});

// --------------------------------------------------
// SPORTMONKS API
// API KEY STAYS ON THE SERVER
// --------------------------------------------------

app.get("/api/sportmonks/:endpoint", async (req, res) => {
  try {
    if (!SPORTMONKS_API_KEY) {
      return res.status(503).json({
        error: "SPORTMONKS_API_KEY is not configured on the server"
      });
    }

    const allowed = ["leagues", "seasons", "teams", "players"];
    const endpoint = req.params.endpoint;

    if (!allowed.includes(endpoint)) {
      return res.status(400).json({ error: "Invalid endpoint" });
    }

    const url = new URL(`${SPORTMONKS_BASE}/${endpoint}`);

    url.searchParams.set("api_token", SPORTMONKS_API_KEY);

    for (const key of ["include", "filter", "per_page", "page"]) {
      if (req.query[key]) {
        url.searchParams.set(key, String(req.query[key]));
      }
    }

    const response = await fetch(url, {
      signal: AbortSignal.timeout(20000)
    });

    const data = await response.json();

    if (!response.ok) {
      return res.status(response.status).json({
        error: "Sportmonks request failed",
        details: data
      });
    }

    res.json(data);
  } catch (error) {
    console.error("Sportmonks error:", error);

    res.status(500).json({
      error: "Could not connect to Sportmonks"
    });
  }
});

// --------------------------------------------------
// SOCKET.IO CONNECTION
// --------------------------------------------------

io.on("connection", socket => {
  console.log("Client connected:", socket.id);

  socket.on("room:join", async (data = {}, callback) => {
    try {
      const room = String(data.room || "").trim();
      const role = String(data.role || "").trim();
      const team = String(data.team || "").trim();

      if (!room || room.length > 50) {
        return callback?.({
          ok: false,
          message: "Invalid room code"
        });
      }

      if (!["admin", "owner", "team"].includes(role)) {
        return callback?.({
          ok: false,
          message: "Invalid role"
        });
      }

      if (role === "admin" && data.adminKey !== ADMIN_KEY) {
        return callback?.({
          ok: false,
          message: "Incorrect admin key"
        });
      }

      const state = await getState(room);

      if (role !== "admin" && team) {
        if (
          Array.isArray(state.teams) &&
          state.teams.length > 0 &&
          !state.teams.includes(team)
        ) {
          return callback?.({
            ok: false,
            message: "This team is not participating"
          });
        }
      }

      socket.join(room);

      socket.data.room = room;
      socket.data.role = role;
      socket.data.team = team;

      callback?.({
        ok: true,
        state
      });

      console.log(`${role} joined room ${room}`);
    } catch (error) {
      console.error("Join error:", error);

      callback?.({
        ok: false,
        message: "Could not join auction room"
      });
    }
  });

  // ------------------------------------------------
  // ADMIN STATE UPDATE
  // ------------------------------------------------

  socket.on("state:update", async (incomingState, callback) => {
    try {
      const room = socket.data.room;

      if (!room || socket.data.role !== "admin") {
        return callback?.({
          ok: false,
          message: "Only the admin can update auction state"
        });
      }

      if (!incomingState || typeof incomingState !== "object") {
        return callback?.({
          ok: false,
          message: "Invalid auction state"
        });
      }

      if (JSON.stringify(incomingState).length > 500000) {
        return callback?.({
          ok: false,
          message: "Auction state is too large"
        });
      }

      const cleanState = normalizeState(incomingState);

      await saveState(room, cleanState);

      await addEvent(room, "state:update", {
        phase: cleanState.phase,
        idx: cleanState.idx
      });

      callback?.({ ok: true });
    } catch (error) {
      console.error("State update error:", error);

      callback?.({
        ok: false,
        message: "Could not save auction state"
      });
    }
  });

  // ------------------------------------------------
  // TEAM BIDDING
  // ------------------------------------------------

  socket.on("bid:place", async (data = {}, callback) => {
    const room = socket.data.room;
    const team = socket.data.team;

    if (!room || !["owner", "team"].includes(socket.data.role)) {
      return callback?.({
        ok: false,
        message: "Only team owners can bid"
      });
    }

    const amount = Number(data.amount);

    if (!Number.isFinite(amount) || amount <= 0) {
      return callback?.({
        ok: false,
        message: "Invalid bid amount"
      });
    }

    let client;

    try {
      client = await pool.connect();

      await client.query("BEGIN");

      const result = await client.query(
        `SELECT state
         FROM ipl_live_state
         WHERE room_id = $1
         FOR UPDATE`,
        [room]
      );

      if (!result.rows.length) {
        await client.query("ROLLBACK");

        return callback?.({
          ok: false,
          message: "Auction room not found"
        });
      }

      const state = normalizeState(result.rows[0].state);

      if (state.phase !== "bidding") {
        await client.query("ROLLBACK");

        return callback?.({
          ok: false,
          message: "Bidding is not currently open"
        });
      }

      if (!team || !state.teams.includes(team)) {
        await client.query("ROLLBACK");

        return callback?.({
          ok: false,
          message: "Your team is not participating"
        });
      }

      const purse = Number(state.purses[team] ?? state.budget ?? 120);

      const squad = Array.isArray(state.squads[team])
        ? state.squads[team]
        : [];

      const squadLimit = Number(state.squadLimit || 25);
      const increment = Number(state.bidIncrement || 0.5);
      const currentBid = Number(state.bid || 0);
      const minimumBid = currentBid + increment;

      if (squad.length >= squadLimit) {
        await client.query("ROLLBACK");

        return callback?.({
          ok: false,
          message: "Your squad is full"
        });
      }

      if (amount < minimumBid) {
        await client.query("ROLLBACK");

        return callback?.({
          ok: false,
          message: `Minimum next bid is ${minimumBid.toFixed(2)} Cr`
        });
      }

      if (amount > purse) {
        await client.query("ROLLBACK");

        return callback?.({
          ok: false,
          message: "Insufficient purse"
        });
      }

      state.bid = amount;
      state.leader = team;

      state.feed = Array.isArray(state.feed) ? state.feed : [];

      state.feed.unshift(
        `${team} bid ₹${amount.toFixed(2)} Cr`
      );

      state.feed = state.feed.slice(0, 100);

      await client.query(
        `UPDATE ipl_live_state
         SET state = $2::jsonb, updated_at = NOW()
         WHERE room_id = $1`,
        [room, JSON.stringify(state)]
      );

      await client.query(
        `INSERT INTO ipl_live_bids (room_id, team, amount)
         VALUES ($1, $2, $3)`,
        [room, team, amount]
      );

      await client.query(
        `INSERT INTO ipl_live_events (room_id, event_type, details)
         VALUES ($1, $2, $3::jsonb)`,
        [
          room,
          "bid:place",
          JSON.stringify({ team, amount })
        ]
      );

      await client.query("COMMIT");

      io.to(room).emit("state:update", state);

      callback?.({
        ok: true,
        state
      });
    } catch (error) {
      if (client) {
        await client.query("ROLLBACK").catch(() => {});
      }

      console.error("Bid error:", error);

      callback?.({
        ok: false,
        message: "Bid could not be processed"
      });
    } finally {
      if (client) {
        client.release();
      }
    }
  });

  socket.on("disconnect", () => {
    console.log("Client disconnected:", socket.id);
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

async function startServer() {
  try {
    await setupDatabase();

    server.listen(PORT, () => {
      console.log(`IPL Auction server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
}

startServer();
