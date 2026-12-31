const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const { query, getClient } = require('../config/database');
const config = require('../config');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const unauthorized = res => res.status(401).json({ error: 'Invalid or expired credentials' });

function credentials(body) {
  if (typeof body?.email !== 'string' || typeof body.password !== 'string') return null;
  const email = body.email.trim().toLowerCase();
  if (email.length > 255 || !/^[^\s@\0]+@[^\s@\0]+\.[^\s@\0]+$/.test(email) ||
      !body.password || Buffer.byteLength(body.password) > 72) return null;
  return { email, password: body.password };
}

async function issue(db, user) {
  const token = jwt.sign({ id: user.id, email: user.email }, config.jwt.secret,
    { expiresIn: config.jwt.expiry, algorithm: 'HS256' });
  const refreshToken = crypto.randomBytes(64).toString('hex');
  await db.query(
    'INSERT INTO refresh_tokens(user_id,token_hash,expires_at) VALUES ($1,$2,NOW()+$3::interval)',
    [user.id, hash(refreshToken), config.jwt.refreshExpiry]);
  return { token, refreshToken };
}

async function register(req, res, next) {
  let client;
  try {
    const input = credentials(req.body);
    if (config.publicSandbox && !/^[a-z0-9-]{8,40}@example\.test$/.test(input?.email || '')) {
      return res.status(400).json({ error:'Use a disposable sandbox identity.' });
    }
    if (!input || input.password.length < 8) {
      return res.status(400).json({ error: 'Provide an email and a password of 8 or more characters, up to 72 bytes' });
    }
    const passwordHash = await bcrypt.hash(input.password, 12);
    client = await getClient();
    await client.query('BEGIN');
    const { rows: [user] } = await client.query(
      `INSERT INTO users(email,password_hash) VALUES ($1,$2) ON CONFLICT(email) DO NOTHING
       RETURNING id,email,created_at AS "createdAt"`, [input.email, passwordHash]);
    if (!user) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Email already registered' });
    }
    await client.query('INSERT INTO wallets(user_id) VALUES ($1)', [user.id]);
    const tokens = await issue(client, user);
    await client.query('COMMIT');
    return res.status(201).json({ message: 'User registered successfully', user, ...tokens });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return next(err);
  } finally {
    client?.release();
  }
}

async function login(req, res, next) {
  try {
    const input = credentials(req.body);
    if (!input) return res.status(400).json({ error: 'Invalid email or password format' });
    const { rows: [user] } = await query(
      'SELECT id,email,password_hash,is_active FROM users WHERE email=$1', [input.email]);
    if (!user?.is_active || !(await bcrypt.compare(input.password, user.password_hash))) return unauthorized(res);
    const tokens = await issue({ query }, user);
    return res.json({ message: 'Login successful', user: { id: user.id, email: user.email }, ...tokens });
  } catch (err) {
    return next(err);
  }
}

async function refresh(req, res, next) {
  const value = req.body?.refreshToken;
  if (typeof value !== 'string' || !value) return res.status(400).json({ error: 'Missing refresh token' });
  let client;
  try {
    client = await getClient();
    await client.query('BEGIN');
    // The second concurrent UPDATE rechecks revoked after the winner commits.
    const { rows: [user] } = await client.query(
      `UPDATE refresh_tokens t SET revoked=TRUE FROM users u
       WHERE t.user_id=u.id AND u.is_active AND t.token_hash=$1
         AND t.expires_at>NOW() AND NOT t.revoked RETURNING u.id,u.email`, [hash(value)]);
    if (!user) {
      await client.query('ROLLBACK');
      return unauthorized(res);
    }
    const tokens = await issue(client, user);
    await client.query('COMMIT');
    return res.json({ message: 'Token refreshed successfully', ...tokens });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    return next(err);
  } finally {
    client?.release();
  }
}

// Possession of the token is the authorization. Unknown or already revoked values
// get the same reply, so the call is repeatable and reveals nothing.
async function logout(req, res, next) {
  const value = req.body?.refreshToken;
  if (typeof value !== 'string' || !value) return res.status(400).json({ error: 'Missing refresh token' });
  try {
    await query('UPDATE refresh_tokens SET revoked=TRUE WHERE token_hash=$1 AND NOT revoked', [hash(value)]);
    return res.json({ message: 'Signed out' });
  } catch (err) {
    return next(err);
  }
}

module.exports = { register, login, refresh, logout };
