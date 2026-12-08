import { MongoClient } from 'mongodb';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const MONGODB_URI = process.env.MONGODB_URI || '';
if (!MONGODB_URI) {
  console.error('MONGODB_URI not set in server/.env. Database setup aborted.');
  process.exit(1);
}

const client = new MongoClient(MONGODB_URI);

async function run() {
  try {
    await client.connect();
    const database = client.db(process.env.MONGODB_DATABASE || 'edunova_ai');
    await database.command({ ping: 1 });
    await Promise.all([
      database.collection('users').createIndex({ email: 1 }, { unique: true }),
      database.collection('messages').createIndex({ email: 1 }, { unique: true }),
      database.collection('quiz_history').createIndex({ email: 1 }, { unique: true }),
      database.collection('quiz_questions').createIndex({ cache_key: 1 }, { unique: true }),
      database.collection('finance_transactions').createIndex({ email: 1, id: 1 }, { unique: true }),
      database.collection('finance_transactions').createIndex({ email: 1, date: -1, createdAt: -1 }),
    ]);
    console.log(`MongoDB setup completed for ${database.databaseName}`);
  } finally {
    await client.close();
  }
}

run().catch((error) => {
  console.error('MongoDB setup failed:', error.message || error);
  process.exitCode = 1;
});
