import { readFileSync } from 'node:fs';
import { createPool } from './db.js';

const pool = createPool();
const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
await pool.query(sql);
console.log('migrations applied');
await pool.end();
