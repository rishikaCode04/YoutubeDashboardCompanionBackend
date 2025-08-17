import Database from "better-sqlite3";
import path from "path";
import fs from "fs";

const dbPath = path.resolve(process.cwd(), "db.sqlite");
const db = new Database(dbPath);

export function initDb() {
  // Users table
  db.prepare(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT,
    name TEXT,
    picture TEXT,
    access_token TEXT,
    refresh_token TEXT,
    token_expiry INTEGER
  )`).run();

  // Notes table
  db.prepare(`CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    video_id TEXT,
    content TEXT,
    tags TEXT, -- comma-separated tags
    created_at INTEGER,
    updated_at INTEGER
  )`).run();

  // Event logs table
  db.prepare(`CREATE TABLE IF NOT EXISTS event_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    action TEXT,
    payload TEXT,
    ip TEXT,
    created_at INTEGER
  )`).run();
}

export function getDb() {
  return db;
}
