// Windows or CI. Synthetic history only, using the production migration and comparison code.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { maintainSqlite } from '../src/service/sqlite-maintenance.ts';
import { FUNDING_ARB_DB_FILE, openFundingArbStore } from '../src/funding-arb/store.ts';
import { openSettlementStore, SETTLEMENT_FILE } from '../src/monitor/settlement-store.ts';

const base = Date.UTC(2026, 10, 1);
for (const varying of [true, false]) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-size-'));
  try {
    process.stdout.write(varying ? '变化费率与盘口\n' : '重复费率与盘口\n');
    openSettlementStore(join(dir, SETTLEMENT_FILE)).close();
    const file = join(dir, FUNDING_ARB_DB_FILE);
    new DatabaseSync(file).close();
    openFundingArbStore({ dir }).close();
    for (const name of [SETTLEMENT_FILE, FUNDING_ARB_DB_FILE]) {
      const db = new DatabaseSync(join(dir, name));
      try {
        db.exec(`WITH RECURSIVE legs(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM legs WHERE n<500),
          ticks(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM ticks WHERE i<767),
          points AS (SELECT n,i,${varying ? '((n*1234567+i*12345)*(i+103))%65537' : '1000'} AS x FROM legs CROSS JOIN ticks)
          ${name === SETTLEMENT_FILE ? `
            INSERT INTO settlements SELECT n,${base}+i*3600000,(x-10000)/100000000.0 FROM points` : `
            INSERT INTO leg_funding_samples SELECT printf('crypto:S%04d',n),'bybit',${base}+i*900000,
              round((x-10000)*1095/100000000.0,6),(x-10000)/100000000.0,8,x/10000.0,NULL,NULL,5.5,n,
              ${base}+i*900000+123,n+x/1e6,n+(x+10)/1e6,${base}+i*900000-x%5000 FROM points`}`);
        db.exec('VACUUM');
      } finally { db.close(); }
    }
    for (const flag of ['--pack', '--unpack']) {
      const start = performance.now();
      maintainSqlite(dir, [flag], line => process.stdout.write(line + '\n'));
      process.stdout.write(`${flag} ${Math.round(performance.now() - start)} ms\n`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
