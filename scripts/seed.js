// =============================================================================
// Database Seeder
// =============================================================================
// Creates test users with pre-funded wallets for development.
// Usage: node scripts/seed.js  (or via docker-compose exec)
// =============================================================================

const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const DATABASE_URL = process.env.DATABASE_URL || 'postgresql://gateway_user:gateway_secret_password@localhost:5432/payments_db';
const SALT_ROUNDS = 12;

const testUsers = [
  { email: 'alice@fintech.test', password: 'password123', balance: 10000.00 },
  { email: 'bob@fintech.test', password: 'password123', balance: 10000.00 },
  { email: 'charlie@fintech.test', password: 'password123', balance: 10000.00 },
];

async function seed() {
  const pool = new Pool({ connectionString: DATABASE_URL });

  try {
    console.log('🌱 Starting database seed...\n');

    for (const user of testUsers) {
      // Check if user exists
      const existing = await pool.query('SELECT id FROM users WHERE email = $1', [user.email]);

      if (existing.rows.length > 0) {
        console.log(`  ⏭  User ${user.email} already exists, skipping.`);
        continue;
      }

      // Hash password
      const passwordHash = await bcrypt.hash(user.password, SALT_ROUNDS);

      // Create user
      const userResult = await pool.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
        [user.email, passwordHash]
      );

      const newUser = userResult.rows[0];

      // Create wallet with initial balance
      await pool.query(
        'INSERT INTO wallets (user_id, balance, currency) VALUES ($1, $2, $3)',
        [newUser.id, user.balance, 'USD']
      );

      // Create top-up ledger entry
      await pool.query(
        `INSERT INTO ledger_entries (payment_id, recipient_id, amount, currency, type, status, description)
         VALUES (gen_random_uuid(), $1, $2, 'USD', 'topup', 'completed', 'Initial seed balance')`,
        [newUser.id, user.balance]
      );

      console.log(`  ✅ Created user: ${newUser.email} (ID: ${newUser.id}) — Balance: $${user.balance.toFixed(2)}`);
    }

    console.log('\n✅ Seed completed successfully!');
    console.log('\n📋 Test credentials:');
    console.log('   Email: alice@fintech.test / bob@fintech.test / charlie@fintech.test');
    console.log('   Password: password123');
  } catch (err) {
    console.error('❌ Seed failed:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

seed();
