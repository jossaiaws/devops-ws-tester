// CRM Report Generator: builds the scheduled pipeline report from the CRM database
const express = require('express');
const { Pool } = require('pg');
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

const app = express();
const PORT = process.env.PORT || 3001;

// Runtime config: the queryStrategy setting lives in Parameter Store.
// The repo's config/report-generator.json is applied to it by GitHub Actions.
const QUERY_STRATEGY_PARAMETER = process.env.QUERY_STRATEGY_PARAMETER || '/workshop/crm/scenarios/report-generator/query-strategy';
const REPORT_INTERVAL_MS = parseInt(process.env.REPORT_INTERVAL_MS || '30000', 10);
const REPORT_BUDGET_MS = parseInt(process.env.REPORT_BUDGET_MS || '5000', 10);
const FIRST_RUN_DELAY_MS = 10000;

const ssm = new SSMClient({});
const secretsManager = new SecretsManagerClient({});
let queryStrategy = 'join';
let poolPromise = null;
let reportRunning = false;

// Structured logging helper: one JSON object per line
function log(level, message, extra = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'crm-report-generator',
    message,
    ...extra
  };
  console.log(JSON.stringify(entry));
}

// Build the database pool once, with credentials from Secrets Manager.
// SSL comes from PGSSLMODE; NODE_EXTRA_CA_CERTS supplies the Amazon RDS CA.
async function createPool() {
  let user = process.env.DB_USER;
  let password = process.env.DB_PASSWORD;
  if (process.env.DB_SECRET_ARN) {
    const resp = await secretsManager.send(new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN }));
    const secret = JSON.parse(resp.SecretString || '{}');
    user = secret.username;
    password = secret.password;
  }
  return new Pool({
    host: process.env.RDS_ENDPOINT,
    database: process.env.DB_NAME || 'crmdb',
    user,
    password,
    port: 5432,
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });
}

function getPool() {
  if (!poolPromise) {
    poolPromise = createPool().catch((err) => {
      poolPromise = null;
      throw err;
    });
  }
  return poolPromise;
}

// Read queryStrategy on every run. On error, keep the last value (the starting value is 'join').
async function getQueryStrategy() {
  try {
    const resp = await ssm.send(new GetParameterCommand({ Name: QUERY_STRATEGY_PARAMETER }));
    const value = (resp && resp.Parameter && resp.Parameter.Value || '').trim();
    if (value && value !== queryStrategy) {
      log('info', 'queryStrategy changed', { from: queryStrategy, to: value, parameter: QUERY_STRATEGY_PARAMETER });
    }
    if (value) {
      queryStrategy = value;
    }
  } catch (err) {
    log('warn', 'Could not read queryStrategy from Parameter Store; keeping the last value', {
      parameter: QUERY_STRATEGY_PARAMETER,
      queryStrategy,
      error: err.message
    });
  }
  return queryStrategy;
}

function toReportRow(row) {
  return {
    accountId: row.account_id,
    accountName: row.account_name,
    industryId: row.industry_id,
    totalOpportunities: parseInt(row.total_opportunities, 10),
    totalPipeline: parseFloat(row.total_pipeline),
    closedWon: parseInt(row.closed_won, 10),
    healthScore: parseInt(row.health_score, 10)
  };
}

// 'join': aggregate opportunity data by account in one round trip.
async function buildReportJoin(pool) {
  const result = await pool.query(`
    SELECT
      a.id AS account_id,
      a.name AS account_name,
      a.industry_id,
      COUNT(o.id) AS total_opportunities,
      COALESCE(SUM(o.amount), 0) AS total_pipeline,
      COUNT(CASE WHEN o.stage = 'Closed Won' THEN 1 END) AS closed_won,
      CASE
        WHEN COUNT(o.id) > 0
        THEN ROUND((COUNT(CASE WHEN o.stage = 'Closed Won' THEN 1 END)::numeric / COUNT(o.id)) * 100)
        ELSE 0
      END AS health_score
    FROM accounts a
    LEFT JOIN opportunities o ON o.account_id = a.id
    GROUP BY a.id, a.name, a.industry_id
    ORDER BY total_pipeline DESC
  `);
  return result.rows.map(toReportRow);
}

// 'per-account': sequential lookups, one query per account and one per opportunity.
// Stops once the run is over REPORT_BUDGET_MS.
async function buildReportPerAccount(pool, start) {
  const checkBudget = () => {
    if (Date.now() - start > REPORT_BUDGET_MS) {
      throw new Error(`Report generation exceeded the ${REPORT_BUDGET_MS} ms time budget`);
    }
  };

  const accountsResult = await pool.query('SELECT id, name, industry_id FROM accounts');
  checkBudget();

  const report = [];
  for (const account of accountsResult.rows) {
    const oppIds = await pool.query('SELECT id FROM opportunities WHERE account_id = $1', [account.id]);
    checkBudget();

    let totalPipeline = 0;
    let closedWon = 0;
    for (const opp of oppIds.rows) {
      const detail = await pool.query('SELECT stage, amount FROM opportunities WHERE id = $1', [opp.id]);
      checkBudget();
      const row = detail.rows[0] || {};
      totalPipeline += parseFloat(row.amount || 0);
      if (row.stage === 'Closed Won') {
        closedWon += 1;
      }
    }

    const total = oppIds.rows.length;
    report.push(toReportRow({
      account_id: account.id,
      account_name: account.name,
      industry_id: account.industry_id,
      total_opportunities: total,
      total_pipeline: totalPipeline,
      closed_won: closedWon,
      health_score: total > 0 ? Math.round((closedWon / total) * 100) : 0
    }));
  }
  report.sort((a, b) => b.totalPipeline - a.totalPipeline);
  return report;
}

async function runReport(trigger) {
  const start = Date.now();
  const strategy = await getQueryStrategy();
  try {
    const pool = await getPool();
    const accounts = strategy === 'per-account'
      ? await buildReportPerAccount(pool, start)
      : await buildReportJoin(pool);
    const elapsedMs = Date.now() - start;
    log('info', 'Pipeline report complete', { trigger, strategy, elapsedMs, accountCount: accounts.length });
    return { generatedAt: new Date().toISOString(), strategy, elapsedMs, accountCount: accounts.length, accounts };
  } catch (err) {
    const elapsedMs = Date.now() - start;
    log('error', 'Pipeline report failed', { trigger, strategy, elapsedMs, error: err.message });
    throw err;
  }
}

// Scheduled report: every REPORT_INTERVAL_MS, with no overlapping runs
async function scheduledRun() {
  if (reportRunning) {
    return;
  }
  reportRunning = true;
  try {
    await runReport('schedule');
  } catch (_err) {
    // Already logged by runReport
  } finally {
    reportRunning = false;
  }
}

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'healthy', service: 'crm-report-generator', queryStrategy });
});

app.get('/generate', async (_req, res) => {
  try {
    const report = await runReport('api');
    res.status(200).json(report);
  } catch (err) {
    res.status(500).json({ error: 'Report generation failed', message: err.message });
  }
});

app.listen(PORT, () => {
  log('info', `Report generator started on port ${PORT}`, {
    port: PORT,
    parameter: QUERY_STRATEGY_PARAMETER,
    intervalMs: REPORT_INTERVAL_MS,
    budgetMs: REPORT_BUDGET_MS
  });
  setTimeout(() => {
    scheduledRun();
    setInterval(scheduledRun, REPORT_INTERVAL_MS);
  }, FIRST_RUN_DELAY_MS);
});

module.exports = app;
