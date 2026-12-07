import { readFile, writeFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { exportDeletionJournal, replayDeletionJournal } from '../apps/api/dist/deletion-restore.js';

const [command, file, flag] = process.argv.slice(2);
if (
  !process.env.DATABASE_URL ||
  !file ||
  !((command === 'export' && !flag) || (command === 'replay' && flag === '--offline-restored'))
) {
  throw new Error('Use DATABASE_URL and export <new-file> or replay <journal> --offline-restored');
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  if (command === 'export') {
    const entries = await exportDeletionJournal(pool);
    await writeFile(file, JSON.stringify(entries) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('Exported deletion records:', entries.length);
  } else {
    const entries = JSON.parse(await readFile(file, 'utf8'));
    await replayDeletionJournal(pool, entries);
    console.log('Deletion journal reapplied');
  }
} finally {
  await pool.end();
}
