
const { Pool } = require('pg');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 10000,
    max: 10
});

pool.on('error', (err) => {
    console.error('Unexpected PostgreSQL error:', err.message);
});

async function testDatabase() {
    const result = await pool.query(
        'SELECT NOW() AS server_time'
    );

    return result.rows[0];
}

module.exports = {
    pool,
    testDatabase
};
