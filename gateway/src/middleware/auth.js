const jwt = require('jsonwebtoken');
const config = require('../config');
const { query } = require('../config/database');
const { validId } = require('../utils/money');

async function authenticate(req, res, next) {
  const token = /^Bearer ([^\s]+)$/.exec(req.headers.authorization || '')?.[1];
  let decoded;
  try {
    decoded = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] });
    if (!validId(decoded.id)) throw Error('Invalid subject');
  } catch {
    return res.status(401).json({ error: 'Invalid or expired access token' });
  }
  try {
    const { rows: [user] } = await query('SELECT id,email,is_operator FROM users WHERE id=$1 AND is_active', [decoded.id]);
    if (!user) return res.status(401).json({ error: 'Account unavailable' });
    req.user = user;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { authenticate };
