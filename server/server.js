require('dotenv').config();
const express = require('express');
const axios = require('axios');
const Stripe = require('stripe');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const app = express();
// capture raw body for webhook signature verification
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf && buf.length ? buf.toString() : '';
  }
}));

// Initialize SQLite database
const DB_PATH = path.join(__dirname, 'hhf.db');
const db = new sqlite3.Database(DB_PATH);
db.serialize(()=>{
  db.run(`CREATE TABLE IF NOT EXISTS donations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_ref TEXT,
    amount INTEGER,
    currency TEXT,
    method TEXT,
    status TEXT,
    provider_response TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
});

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// configure email transporter if SMTP vars are provided
let mailer = null;
if(process.env.SMTP_HOST && process.env.SMTP_USER){
  mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465, // true for 465, false for other ports
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

// Minimal demo proxy - this file shows how you'd call provider APIs server-side
// For real integrations follow each provider's SDK and security guidance.

app.get('/', (req, res) => res.send('Helping Hands payment proxy running'));

// Create a Stripe Checkout session and return the URL to the client
app.post('/checkout/stripe', async (req, res) => {
  const { amount = 2500, frequency = 'once', currency = 'GHS' } = req.body;
  if(!process.env.STRIPE_SECRET_KEY){
    return res.status(501).json({error: 'Stripe not configured. Set STRIPE_SECRET_KEY in .env'});
  }
  try{
    const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{price_data: {currency: currency.toLowerCase(), product_data: {name: 'Donation to Helping Hands'}, unit_amount: Math.round(amount)}, quantity: 1}],
      mode: 'payment',
      success_url: process.env.SUCCESS_URL || `${BASE_URL}/success`,
      cancel_url: process.env.CANCEL_URL || `${BASE_URL}/cancel`,
    });
    res.json({url: session.url});
  }catch(err){
    console.error(err);
    res.status(500).json({error: err.message || 'stripe error'});
  }
});

// Create a Flutterwave payment (hosted) and return the redirect link
app.post('/checkout/flutterwave', async (req, res) => {
  const { amount = 2500, currency = 'GHS', phone, fullname, email } = req.body;
  if(!process.env.FLUTTERWAVE_SECRET_KEY){
    return res.status(501).json({error: 'Flutterwave not configured. Set FLUTTERWAVE_SECRET_KEY in .env'});
  }
  try{
    // Build the payment payload according to Flutterwave v3 API
    const payload = {
      tx_ref: `hhf_${Date.now()}`,
      amount: String(Math.round(amount)),
      currency: currency || 'GHS',
      redirect_url: `${BASE_URL}/webhook/flutterwave-return`,
      customer: {
        email: email || 'donor@example.com',
        phonenumber: phone || '0000000000',
        name: fullname || 'Helping Hands Donor'
      },
      payment_options: 'card,mobilemoneyghana,ussd',
      meta: {
        provider: 'Helping Hands'
      }
    };

    const resp = await axios.post('https://api.flutterwave.com/v3/payments', payload, {
      headers: {
        Authorization: `Bearer ${process.env.FLUTTERWAVE_SECRET_KEY}`,
        'Content-Type': 'application/json'
      }
    });

    if(resp.data && resp.data.status === 'success' && resp.data.data && resp.data.data.link){
      // store a pending donation record so we can reconcile when webhook arrives
      const txRef = payload.tx_ref;
      db.run(`INSERT INTO donations (tx_ref, amount, currency, method, status, provider_response) VALUES (?,?,?,?,?,?)`, [txRef, Math.round(amount), payload.currency, 'flutterwave', 'pending', JSON.stringify(resp.data)], (err)=>{
        if(err) console.error('db insert error', err.message);
      });
      return res.json({url: resp.data.data.link});
    }
    return res.status(500).json({error: 'Unexpected response from Flutterwave', detail: resp.data});
  }catch(err){
    console.error('Flutterwave error', err.response ? err.response.data : err.message);
    return res.status(500).json({error: err.message || 'flutterwave error', detail: err.response ? err.response.data : null});
  }
});

// Demo endpoint for MTN MoMo - in practice you'd call MTN MoMo API to request payment
app.post('/checkout/momo', async (req, res) => {
  // Expect body to include: amount, phone, callbackUrl, etc.
  const { amount = 2500 } = req.body;
  // This demo simply returns a URL that the client can redirect to.
  // Replace with actual provider call and return the link they provide.
  const demoUrl = `${BASE_URL}/demo/thank-you?method=momo&amount=${encodeURIComponent(amount)}`;
  res.json({url: demoUrl});
});

// Demo endpoint for Telecel - similar pattern
app.post('/checkout/telecel', async (req, res) => {
  const { amount = 2500 } = req.body;
  const demoUrl = `${BASE_URL}/demo/thank-you?method=telecel&amount=${encodeURIComponent(amount)}`;
  res.json({url: demoUrl});
});

// Demo thank-you page
app.get('/demo/thank-you', (req, res) => {
  const { method = 'card', amount } = req.query;
  res.send(`<h1>Demo ${method} payment received</h1><p>Amount: ${amount}</p><p>This is a demo response from the HHF payment proxy.</p>`);
});

// Webhook endpoint for Flutterwave to notify payment status
app.post('/webhook/flutterwave', async (req, res) => {
  // Flutterwave will POST event data; verify signature and re-query transaction to confirm
  const signature = req.headers['flutterwave-signature'];
  const secret = process.env.FLUTTERWAVE_WEBHOOK_SECRET || process.env.FLUTTERWAVE_WEBHOOK_SECRET;
  const event = req.body;
  try{
    // verify signature when secret is set
    if(secret){
      if(!signature){
        console.warn('Missing flutterwave-signature header');
        return res.status(401).end('Missing signature');
      }
      const computed = crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('base64');
      if(computed !== signature){
        console.warn('Invalid flutterwave signature');
        return res.status(401).end('Invalid signature');
      }
    }

    const txRef = event.data ? event.data.tx_ref : (event.txRef || null);
    const status = event.data ? event.data.status : (event.status || 'unknown');
    const providerId = event.data ? event.data.id : null;

    // verify transaction details with Flutterwave API (best practice)
    if(providerId && process.env.FLUTTERWAVE_SECRET_KEY){
      try{
        const verifyResp = await axios.get(`https://api.flutterwave.com/v3/transactions/${providerId}/verify`, {
          headers: { Authorization: `Bearer ${process.env.FLUTTERWAVE_SECRET_KEY}` }
        });
        const v = verifyResp.data;
        // if verification indicates successful transaction, use that status
        if(v && v.data && v.data.status){
          // choose the provider status as the canonical one
          const verifiedStatus = v.data.status;
          // update donation only if txRef exists
          if(txRef){
            db.run(`UPDATE donations SET status = ?, provider_response = ? WHERE tx_ref = ?`, [verifiedStatus, JSON.stringify(v), txRef], function(err){
              if(err) console.error('db update error', err.message);
              else {
                // send notification email when status becomes successful
                if(verifiedStatus === 'successful' && mailer){
                  db.get(`SELECT * FROM donations WHERE tx_ref = ?`, [txRef], (e, row) => {
                    if(e) return console.error('db get error', e.message);
                    const to = process.env.NOTIFY_EMAIL;
                    if(!to) return;
                    const info = `Donation received. TX: ${row.tx_ref}\nAmount: ${row.amount} ${row.currency}\nMethod: ${row.method}`;
                    mailer.sendMail({from: process.env.SMTP_USER, to, subject: 'Donation received', text: info}).catch(err=>console.error('mail send error', err));
                  });
                }
              }
            });
          }
          return res.status(200).json({received: true, verified: true});
        }
      }catch(verifyErr){
        console.error('verification error', verifyErr.response ? verifyErr.response.data : verifyErr.message);
        // fall through to updating with webhook status
      }
    }

    if(txRef){
      db.run(`UPDATE donations SET status = ?, provider_response = ? WHERE tx_ref = ?`, [status, JSON.stringify(event), txRef], function(err){
        if(err) console.error('db update error', err.message);
        else {
          if(status === 'successful' && mailer){
            db.get(`SELECT * FROM donations WHERE tx_ref = ?`, [txRef], (e, row) => {
              if(e) return console.error('db get error', e.message);
              const to = process.env.NOTIFY_EMAIL;
              if(!to) return;
              const info = `Donation received. TX: ${row.tx_ref}\nAmount: ${row.amount} ${row.currency}\nMethod: ${row.method}`;
              mailer.sendMail({from: process.env.SMTP_USER, to, subject: 'Donation received', text: info}).catch(err=>console.error('mail send error', err));
            });
          }
        }
      });
    }
    // respond quickly to webhook
    res.status(200).json({received: true});
  }catch(err){
    console.error('webhook error', err.message);
    res.status(500).json({error: err.message});
  }
});

// Simple endpoint to list donations for debugging
app.get('/donations', (req, res) => {
  db.all(`SELECT * FROM donations ORDER BY created_at DESC LIMIT 200`, [], (err, rows) => {
    if(err) return res.status(500).json({error: err.message});
    res.json(rows);
  });
});

// Export donations as CSV
app.get('/donations.csv', (req, res) => {
  db.all(`SELECT * FROM donations ORDER BY created_at DESC`, [], (err, rows) => {
    if(err) return res.status(500).send('Export error');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="donations.csv"');
    const header = 'id,tx_ref,amount,currency,method,status,created_at\n';
    const body = rows.map(r => `${r.id},"${r.tx_ref}",${r.amount},${r.currency},${r.method},${r.status},"${r.created_at}"`).join('\n');
    res.send(header + body);
  });
});

// Simple admin UI to view donations and export
app.get('/admin', (req, res) => {
  res.send(`
    <html><head><title>HHF Donations</title></head><body>
      <h1>Donations</h1>
      <div><a href="/donations.csv">Export CSV</a></div>
      <div id="list"></div>
      <script>
        async function load(){
          const r = await fetch('/donations');
          const data = await r.json();
          const el = document.getElementById('list');
          el.innerHTML = data.map(function(d){
            return '<div style="border-bottom:1px solid #eee;padding:8px"><strong>' + d.tx_ref + '</strong> - ' + d.amount + ' ' + d.currency + ' - ' + d.method + ' - ' + d.status + ' <button data-id="' + d.id + '" onclick="resend(this)">Resend Email</button></div>';
          }).join('');
        }
        load();
        async function resend(btn){
          const id = btn.getAttribute('data-id');
          const r = await fetch('/admin/send-email/'+id,{method:'POST'});
          if(r.ok) alert('Email resent'); else alert('Failed');
        }
      </script>
    </body></html>
  `);
});

// Admin resend email endpoint
app.post('/admin/send-email/:id', (req, res) => {
  const id = Number(req.params.id);
  if(!mailer) return res.status(501).json({error:'mailer not configured'});
  db.get(`SELECT * FROM donations WHERE id = ?`, [id], (err, row) => {
    if(err) return res.status(500).json({error:err.message});
    if(!row) return res.status(404).json({error:'not found'});
    const to = process.env.NOTIFY_EMAIL;
    if(!to) return res.status(400).json({error:'NOTIFY_EMAIL not configured'});
    const info = `Donation received. TX: ${row.tx_ref}\nAmount: ${row.amount} ${row.currency}\nMethod: ${row.method}`;
    mailer.sendMail({from: process.env.SMTP_USER, to, subject: 'Donation received', text: info}).then(()=>res.json({ok:true})).catch(e=>res.status(500).json({error:e.message}));
  });
});

app.listen(PORT, ()=> console.log(`Server listening on ${PORT}`));
