require('dotenv').config();
const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { BakongKHQR, khqrData, IndividualInfo } = require('bakong-khqr');

const app = express();
app.use(express.json());
app.use(express.static('public'));

// ---- Catalog (prices are kept on the server so customers cannot change them) ----
const GAMES = {
  mlbb: { name: 'Mobile Legends', needZone: true, packs: [
    { sku: 'mlbb_86', label: '86 Diamonds', price: 1.20 },
    { sku: 'mlbb_172', label: '172 Diamonds', price: 2.35 },
    { sku: 'mlbb_257', label: '257 Diamonds', price: 3.50 },
    { sku: 'mlbb_wp', label: 'Weekly Pass', price: 1.60 } ] },
  ff: { name: 'Free Fire', needZone: false, packs: [
    { sku: 'ff_100', label: '100 Diamonds', price: 1.00 },
    { sku: 'ff_310', label: '310 Diamonds', price: 3.00 },
    { sku: 'ff_520', label: '520 Diamonds', price: 5.00 },
    { sku: 'ff_wk', label: 'Weekly Card', price: 1.50 } ] },
  pubg: { name: 'PUBG Mobile', needZone: false, packs: [
    { sku: 'pubg_60', label: '60 UC', price: 1.00 },
    { sku: 'pubg_325', label: '325 UC', price: 5.00 },
    { sku: 'pubg_660', label: '660 UC', price: 10.00 } ] },
  hok: { name: 'Honor of Kings', needZone: false, packs: [
    { sku: 'hok_80', label: '80 Tokens', price: 1.10 },
    { sku: 'hok_400', label: '400 Tokens', price: 5.20 } ] },
};

// ---- Simple order storage (use a real database later, e.g. MongoDB/Postgres) ----
const FILE = 'orders.json';
const load = () => (fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE)) : {});
const save = (o) => fs.writeFileSync(FILE, JSON.stringify(o, null, 2));

app.get('/api/games', (req, res) => res.json(GAMES));

// 1) Create order + KHQR
app.post('/api/order', async (req, res) => {
  const { game, sku, playerId, zoneId } = req.body;
  const g = GAMES[game];
  const pack = g && g.packs.find((p) => p.sku === sku);
  if (!pack || !playerId || (g.needZone && !zoneId)) return res.status(400).json({ error: 'ទិន្នន័យមិនត្រឹមត្រូវ' });

  const info = new IndividualInfo(process.env.BAKONG_ACCOUNT, process.env.MERCHANT_NAME,
    process.env.MERCHANT_CITY || 'Phnom Penh', {
      currency: khqrData.currency.usd,
      amount: pack.price,
      expirationTimestamp: Date.now() + 10 * 60 * 1000,
    });
  const r = new BakongKHQR().generateIndividual(info);
  if (!r || !r.data) return res.status(500).json({ error: 'បង្កើត QR មិនបាន' });

  const id = crypto.randomBytes(6).toString('hex');
  const orders = load();
  orders[id] = { id, game, sku, label: pack.label, price: pack.price, playerId, zoneId: zoneId || '',
    md5: r.data.md5, status: 'pending', createdAt: Date.now() };
  save(orders);
  res.json({ id, price: pack.price, qr: await QRCode.toDataURL(r.data.qr, { margin: 1, width: 320 }) });
});

// 2) Check Bakong payment
async function isPaid(md5) {
  const r = await fetch('https://api-bakong.nbc.gov.kh/v1/check_transaction_by_md5', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.BAKONG_TOKEN}` },
    body: JSON.stringify({ md5 }),
  });
  const j = await r.json();
  return j.responseCode === 0;
}

// 3) Auto top-up: CHANGE THIS to match your supplier's API documentation
async function topup(order) {
  const r = await fetch(process.env.SUPPLIER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SUPPLIER_KEY}` },
    body: JSON.stringify({ product: order.sku, user_id: order.playerId, zone_id: order.zoneId, ref: order.id }),
  });
  const j = await r.json();
  return r.ok && (j.success === true || j.status === 'success');
}

// 4) Client polls this endpoint every few seconds
const busy = new Set();
app.get('/api/order/:id', async (req, res) => {
  const orders = load();
  const o = orders[req.params.id];
  if (!o) return res.status(404).json({ error: 'not found' });
  try {
    if (o.status === 'pending') {
      if (Date.now() - o.createdAt > 11 * 60 * 1000) o.status = 'expired';
      else if (await isPaid(o.md5)) o.status = 'paid';
    }
    if (o.status === 'paid' && !busy.has(o.id)) {   // pay once, top-up once
      busy.add(o.id);
      try { o.status = (await topup(o)) ? 'done' : 'topup_failed'; }
      catch (e) { o.status = 'topup_failed'; }
      finally { busy.delete(o.id); }
    }
  } catch (e) { console.error(e.message); }
  orders[o.id] = o; save(orders);
  res.json({ status: o.status });
});

app.listen(process.env.PORT || 3000, () => console.log('kai running'));
