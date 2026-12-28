'use strict';
// SQLite storage (Node's built-in node:sqlite, no external packages) for traffic history, incidents and search cache.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS traffic_history (
      ts INTEGER PRIMARY KEY,
      avg REAL NOT NULL,
      heavy INTEGER NOT NULL,
      slow INTEGER NOT NULL,
      clear INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      edge_id INTEGER NOT NULL,
      severity REAL NOT NULL DEFAULT 0.8,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_incidents_expires ON incidents(expires_at);
    CREATE TABLE IF NOT EXISTS search_cache (
      q TEXT PRIMARY KEY,
      results TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
  `);

  const stmt = {
    insertHistory: db.prepare('INSERT OR REPLACE INTO traffic_history (ts, avg, heavy, slow, clear) VALUES (?, ?, ?, ?, ?)'),
    historyRange: db.prepare('SELECT ts, avg, heavy, slow, clear FROM traffic_history WHERE ts >= ? ORDER BY ts ASC'),
    pruneHistory: db.prepare('DELETE FROM traffic_history WHERE ts < ?'),
    clearHistory: db.prepare('DELETE FROM traffic_history'),
    addIncident: db.prepare('INSERT INTO incidents (type, edge_id, severity, note, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)'),
    listAllIncidents: db.prepare('SELECT * FROM incidents ORDER BY created_at DESC'),
    listActiveIncidents: db.prepare('SELECT * FROM incidents WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at DESC'),
    deleteIncident: db.prepare('DELETE FROM incidents WHERE id = ?'),
    clearIncidents: db.prepare('DELETE FROM incidents'),
    pruneIncidents: db.prepare('DELETE FROM incidents WHERE expires_at IS NOT NULL AND expires_at <= ?'),
    getSearch: db.prepare('SELECT results, ts FROM search_cache WHERE q = ?'),
    setSearch: db.prepare('INSERT OR REPLACE INTO search_cache (q, results, ts) VALUES (?, ?, ?)'),
    pruneSearch: db.prepare('DELETE FROM search_cache WHERE ts < ?'),
  };

  return {
    db,
    insertHistory(ts, avg, heavy, slow, clear) {
      stmt.insertHistory.run(ts, avg, heavy, slow, clear);
    },
    historyRange(sinceTs) {
      return stmt.historyRange.all(sinceTs);
    },
    pruneHistory(beforeTs) { stmt.pruneHistory.run(beforeTs); },
    clearHistory() { stmt.clearHistory.run(); },
    addIncident({ type, edgeId, severity, note, createdAt, expiresAt }) {
      const r = stmt.addIncident.run(type, edgeId, severity, note, createdAt, expiresAt);
      return Number(r.lastInsertRowid);
    },
    listAllIncidents() { return stmt.listAllIncidents.all(); },
    listActiveIncidents(now) { return stmt.listActiveIncidents.all(now); },
    deleteIncident(id) { return Number(stmt.deleteIncident.run(id).changes); },
    clearIncidents() { stmt.clearIncidents.run(); },
    pruneIncidents(now) { stmt.pruneIncidents.run(now); },
    getSearch(q) {
      const row = stmt.getSearch.get(q);
      if (!row) return null;
      try { return { results: JSON.parse(row.results), ts: row.ts }; } catch { return null; }
    },
    setSearch(q, results, ts) { stmt.setSearch.run(q, JSON.stringify(results), ts); },
    pruneSearch(beforeTs) { stmt.pruneSearch.run(beforeTs); },
    close() { try { db.close(); } catch {} },
  };
}

module.exports = { openDb };
