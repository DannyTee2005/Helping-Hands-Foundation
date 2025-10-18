Helping Hands — Payment Proxy (demo)

This small Node/Express scaffold demonstrates how to create server-side endpoints to produce payment links for different providers (MTN MoMo, Telecel, Stripe card payments).

Quick setup

1. Copy the example env file and set your provider credentials:

   cp .env.example .env
   # then edit .env and fill in keys

2. Install dependencies and run:

   npm install
   npm run start

Endpoints

- POST /checkout/stripe
  - Body: { amount: number, frequency: 'once'|'monthly', currency: 'GHS' }
  - Returns: { url: string } — a Stripe Checkout session URL

- POST /checkout/momo
  - Body: { amount }
  - Returns: { url: string } — demo URL (replace with real MTN MoMo API integration)

- POST /checkout/telecel
  - Body: { amount }
  - Returns: { url: string } — demo URL (replace with real Telecel integration)

- POST /checkout/flutterwave
  - Body: { amount, currency, phone, fullname, email }
  - Returns: { url: string } — a Flutterwave hosted payment link (requires FLUTTERWAVE_SECRET_KEY in .env)

Notes

- This scaffold uses demo responses for MoMo/Telecel. For production you must implement provider-specific API calls and securely store credentials.
- Stripe checkout session creation requires a server-side secret key (set STRIPE_SECRET_KEY in .env).
- You can modify the endpoints to return JSON with a `url` field and then update the client page (`Dan.html`) to POST to these endpoints and redirect to the returned URL.

Flutterwave setup (production)

1. Sign up for a Flutterwave account and obtain your secret key (Dashboard -> Developers -> API Keys).
2. Set FLUTTERWAVE_SECRET_KEY in `server/.env` and set BASE_URL to your public URL (use ngrok for local testing).
3. The server exposes POST /checkout/flutterwave which calls Flutterwave v3 /payments and returns the hosted payment `link` in the response.
4. Configure a webhook or the redirect URL in Flutterwave dashboard to point to your server `BASE_URL` so you can verify payments.

Security notes

- Keep FLUTTERWAVE_SECRET_KEY secret and never expose it to the client.
- Validate amounts and donor fields server-side before creating payments.
- Verify webhook signatures as documented by Flutterwave before marking a donation as complete.

Webhooks and donation logging

- This scaffold now includes a simple SQLite database `hhf.db` (created in the `server/` folder) and a `/webhook/flutterwave` endpoint.
- When creating a Flutterwave payment the server inserts a pending donation record. When the provider posts a webhook to `/webhook/flutterwave` the donation status is updated.
- For local testing use `ngrok http 3000` and register the ngrok URL as your webhook in the Flutterwave dashboard.
- You can view recorded donations at GET /donations (returns the last 200 records).

Security reminder

- The webhook handler currently does not verify request signatures — in production you must verify the signature (see Flutterwave docs) before accepting the webhook payload.
