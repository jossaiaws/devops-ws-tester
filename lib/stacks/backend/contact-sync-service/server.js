const express = require('express');
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
const { syncContact, pool } = require('./src/services/contactService');

const app = express();
const PORT = process.env.PORT || 3000;
const CODE_VERSION = process.env.CODE_VERSION || 'good';

// Runtime config: the dbErrorHandling setting lives in Parameter Store.
// The repo's config/contact-sync.json is applied to it by GitHub Actions.
const DB_ERROR_HANDLING_PARAMETER = process.env.DB_ERROR_HANDLING_PARAMETER || '/workshop/crm/scenarios/contact-sync/db-error-handling';
const CONFIG_CACHE_MS = 5000;
const CONFIG_TIMEOUT_MS = 2000;

const ssm = new SSMClient({});
let dbErrorHandling = 'enabled';
let configFetchedAt = 0;
let configFetch = null;

app.use(express.json());

// Structured logging helper
function log(level, message, extra = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    file: 'server.js',
    line: new Error().stack.split('\n')[2].match(/:(\d+):/)?.[1] || 'unknown',
    codeVersion: CODE_VERSION,
    ...extra
  };
  console.log(JSON.stringify(entry));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Read dbErrorHandling from Parameter Store, cached for 5 seconds.
// On error, keep the last value (the starting value is 'enabled').
async function getDbErrorHandling() {
  if (Date.now() - configFetchedAt < CONFIG_CACHE_MS) {
    return dbErrorHandling;
  }
  if (!configFetch) {
    configFetch = withTimeout(ssm.send(new GetParameterCommand({ Name: DB_ERROR_HANDLING_PARAMETER })), CONFIG_TIMEOUT_MS)
      .then((resp) => {
        const value = (resp && resp.Parameter && resp.Parameter.Value || '').trim();
        if (value && value !== dbErrorHandling) {
          log('info', 'dbErrorHandling changed', { from: dbErrorHandling, to: value, parameter: DB_ERROR_HANDLING_PARAMETER });
        }
        if (value) {
          dbErrorHandling = value;
        }
      })
      .catch((err) => {
        log('warn', 'Could not read dbErrorHandling from Parameter Store; keeping the last value', {
          parameter: DB_ERROR_HANDLING_PARAMETER,
          dbErrorHandling,
          error: err.message
        });
      })
      .finally(() => {
        configFetchedAt = Date.now();
        configFetch = null;
      });
  }
  await configFetch;
  return dbErrorHandling;
}

// Create the contacts table if it is missing (the CRM seed does not create it).
async function ensureSchema() {
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS contacts (id VARCHAR(64) PRIMARY KEY, name VARCHAR(255), email VARCHAR(255) NOT NULL, phone VARCHAR(50), company VARCHAR(255), created_at TIMESTAMPTZ DEFAULT NOW())'
    );
    log('info', 'Contacts table is ready');
  } catch (err) {
    log('warn', 'Could not create the contacts table', { error: err.message, code: err.code });
  }
}

// Health check endpoint (reports the cached setting; never waits on Parameter Store)
app.get('/health', (_req, res) => {
  getDbErrorHandling().catch(() => {});
  res.status(200).json({ status: 'healthy', codeVersion: CODE_VERSION, dbErrorHandling });
});

// Contact sync endpoint
app.post('/sync', async (req, res) => {
  const contact = req.body;
  const mode = await getDbErrorHandling();
  const codeVersion = mode === 'disabled' ? 'bad' : 'good';
  log('info', 'Received contact sync request', { contact, dbErrorHandling: mode });

  try {
    const result = await syncContact(contact, codeVersion);
    res.status(200).json(result);
  } catch (err) {
    log('error', 'Unhandled exception in /sync route', {
      error: err.message,
      stack: err.stack,
      dbErrorHandling: mode,
      scenarioType: 'ec2CodeFailure'
    });
    res.status(500).json({ error: 'Internal server error', message: err.message });
  }
});

app.listen(PORT, () => {
  log('info', `Contact Sync Service started on port ${PORT}`, { port: PORT, parameter: DB_ERROR_HANDLING_PARAMETER });
  ensureSchema();
  getDbErrorHandling();
});

module.exports = app;
