# Imladris Archives checkout server

This is the small server behind the cart at imladrisarchives.com. It runs on Render.

- It works out prices, shipping and insurance from Airtable. It never trusts a price sent by a browser.
- It holds a piece for 35 minutes while someone pays, and lets it go if they don't.
- It takes payment through Stripe or PayPal and marks the piece sold once the money's in.
- It lets people look up an order, or sign in with a code sent to their email.

The settings live in Render under Environment. They're listed at the top of `server.js`. Never put a key or a password in this repo, because anyone can read it.

To check it's running, open `/api/health`.
