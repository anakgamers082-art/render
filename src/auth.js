'use strict';

const crypto = require('crypto');
const config = require('../config');

/**
 * Autentikasi PIN/token sederhana.
 * Jika config.pin kosong, proteksi otomatis nonaktif.
 */
const configuredPin = (config.pin || '').trim();
const pinEnabled = configuredPin.length > 0;

// Salt acak per proses agar verifikasi PIN selalu menggunakan scrypt + timingSafeEqual
const processSalt = crypto.randomBytes(16).toString('hex');
const expectedHash = pinEnabled
  ? crypto.scryptSync(configuredPin, processSalt, 64)
  : null;

// Penyimpanan token sesi di memori server
const sessions = new Map();

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [token, info] of sessions.entries()) {
    if (info.expiresAt <= now) {
      sessions.delete(token);
    }
  }
}

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch (_) {
        result[key] = val;
      }
    }
  }
  return result;
}

function extractToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.rs_token) {
    return cookies.rs_token;
  }
  if (typeof req.query.token === 'string' && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return '';
}

function isTokenValid(token) {
  if (!pinEnabled) return true;
  if (!token) return false;
  cleanupExpiredSessions();
  const session = sessions.get(token);
  if (!session) return false;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function verifyPin(inputPin) {
  if (!pinEnabled) return true;
  if (typeof inputPin !== 'string' || !inputPin) return false;
  const candidate = crypto.scryptSync(inputPin.trim(), processSalt, 64);
  if (candidate.length !== expectedHash.length) return false;
  return crypto.timingSafeEqual(candidate, expectedHash);
}

function createSession() {
  cleanupExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + config.sessionTtlMs;
  sessions.set(token, { createdAt: Date.now(), expiresAt });
  return { token, expiresAt };
}

function revokeSession(token) {
  if (token) sessions.delete(token);
}

function setSessionCookie(req, res, token) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `rs_token=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`,
  ];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = ['rs_token=', 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function requireAuth(req, res, next) {
  if (!pinEnabled) return next();

  // Izinkan endpoint cek status, login, logout, dan health
  if (
    req.path === '/auth/status' ||
    req.path === '/auth/login' ||
    req.path === '/auth/logout' ||
    req.path === '/health'
  ) {
    return next();
  }

  const token = extractToken(req);
  if (!isTokenValid(token)) {
    return res.status(401).json({
      error: 'Akses ditolak. Masukkan PIN terlebih dahulu.',
      authRequired: true,
    });
  }

  next();
}

module.exports = {
  pinEnabled,
  verifyPin,
  createSession,
  revokeSession,
  extractToken,
  isTokenValid,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
};
