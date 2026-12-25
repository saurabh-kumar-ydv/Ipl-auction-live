# IPL Auction Portal — Live Multiplayer

This version uses a shared Node.js + Socket.IO server. It does **not** use browser localStorage as the auction source of truth. All connected browsers in the same room receive room-state broadcasts instantly.

## Run locally
1. Install Node.js 18 or newer.
2. In this folder run `npm install`.
3. Run `ADMIN_KEY=your-secret npm start` (Windows PowerShell: `$env:ADMIN_KEY="your-secret"; npm start`).
4. Open `http://localhost:3000`.
5. For multiple devices on the same Wi-Fi, open `http://YOUR-COMPUTER-LAN-IP:3000` on each device.

## Deploy for access from anywhere
Deploy this folder to a Node.js host that supports persistent WebSocket connections (for example Render or Railway). Set the start command to `npm start` and environment variable `ADMIN_KEY` to a private key. Use the deployed HTTPS URL on every phone/browser. All clients must use the same room code.

## Current demo limitations
- Room state is held in server memory and resets if the server restarts or redeploys. Add a database for durable auctions.
- Demo player pool contains 10 sample players. The admin player-count setting cannot create missing player records. Import the actual player list to run a 100/280-player auction.
- The server checks the admin key on entry but is a prototype; production needs authenticated accounts, server-side validation of bids/admin actions, rate limiting, and persistent storage.
- The franchise lock is per browser profile. The reset button clears it on that browser.
