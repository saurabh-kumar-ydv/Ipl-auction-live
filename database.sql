
-- IPL AUCTION DATABASE
-- PostgreSQL schema

CREATE TABLE IF NOT EXISTS teams (
    id BIGSERIAL PRIMARY KEY,
    code VARCHAR(10) UNIQUE NOT NULL,
    name VARCHAR(100) NOT NULL,
    purse_initial NUMERIC(12,2) NOT NULL DEFAULT 120.00,
    purse_remaining NUMERIC(12,2) NOT NULL DEFAULT 120.00,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS players (
    id BIGSERIAL PRIMARY KEY,
    external_id VARCHAR(100) UNIQUE,
    name VARCHAR(150) NOT NULL,
    nationality VARCHAR(80),
    role VARCHAR(30),
    batting_style VARCHAR(80),
    bowling_style VARCHAR(80),
    is_overseas BOOLEAN NOT NULL DEFAULT FALSE,
    photo_url TEXT,
    base_price NUMERIC(12,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'AVAILABLE'
        CHECK (status IN ('AVAILABLE', 'IN_AUCTION', 'SOLD', 'UNSOLD')),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS player_seasons (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL REFERENCES players(id)
        ON DELETE CASCADE,
    season INTEGER NOT NULL,
    team_id BIGINT REFERENCES teams(id),
    matches_played INTEGER DEFAULT 0,
    UNIQUE (player_id, season, team_id)
);

CREATE TABLE IF NOT EXISTS auction_settings (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    budget_per_team NUMERIC(12,2) NOT NULL DEFAULT 120.00,
    squad_minimum INTEGER NOT NULL DEFAULT 18,
    squad_maximum INTEGER NOT NULL DEFAULT 25,
    overseas_limit INTEGER NOT NULL DEFAULT 8,
    players_per_auction INTEGER NOT NULL DEFAULT 280,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auction_state (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    current_player_id BIGINT REFERENCES players(id),
    current_bid NUMERIC(12,2) NOT NULL DEFAULT 0,
    leading_team_id BIGINT REFERENCES teams(id),
    status VARCHAR(20) NOT NULL DEFAULT 'WAITING'
        CHECK (status IN ('WAITING', 'LIVE', 'SOLD', 'UNSOLD', 'COMPLETED')),
    player_index INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS bids (
    id BIGSERIAL PRIMARY KEY,
    player_id BIGINT NOT NULL REFERENCES players(id),
    team_id BIGINT NOT NULL REFERENCES teams(id),
    amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS squad (
    id BIGSERIAL PRIMARY KEY,
    team_id BIGINT NOT NULL REFERENCES teams(id),
    player_id BIGINT NOT NULL UNIQUE REFERENCES players(id),
    purchase_price NUMERIC(12,2) NOT NULL,
    purchased_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (team_id, player_id)
);

CREATE TABLE IF NOT EXISTS auction_events (
    id BIGSERIAL PRIMARY KEY,
    event_type VARCHAR(40) NOT NULL,
    player_id BIGINT REFERENCES players(id),
    team_id BIGINT REFERENCES teams(id),
    details JSONB DEFAULT '{}'::JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Performance indexes
CREATE INDEX IF NOT EXISTS idx_players_status
ON players(status);

CREATE INDEX IF NOT EXISTS idx_players_name
ON players(name);

CREATE INDEX IF NOT EXISTS idx_player_seasons_season
ON player_seasons(season);

CREATE INDEX IF NOT EXISTS idx_bids_player
ON bids(player_id);

CREATE INDEX IF NOT EXISTS idx_bids_team
ON bids(team_id);

CREATE INDEX IF NOT EXISTS idx_events_created
ON auction_events(created_at);

-- Default auction settings
INSERT INTO auction_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO auction_state (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- IPL franchises
INSERT INTO teams (code, name)
VALUES
('CSK', 'Chennai Super Kings'),
('MI', 'Mumbai Indians'),
('RCB', 'Royal Challengers Bengaluru'),
('KKR', 'Kolkata Knight Riders'),
('SRH', 'Sunrisers Hyderabad'),
('RR', 'Rajasthan Royals'),
('DC', 'Delhi Capitals'),
('PBKS', 'Punjab Kings'),
('GT', 'Gujarat Titans'),
('LSG', 'Lucknow Super Giants')
ON CONFLICT (code) DO NOTHING;
