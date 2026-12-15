'use strict';
const assert=require('node:assert/strict');
const {generationEnabled,runRecurringGeneration,LOOKBACK_DAYS}=require('../lib/recurring-generation-job');
(async()=>{
  assert.equal(generationEnabled({}),false);
  assert.equal(generationEnabled({RECURRING_GENERATION_ENABLED:'TRUE'}),false);
  assert.equal(generationEnabled({RECURRING_GENERATION_ENABLED:'true'}),true);
  const noDb={query:()=>{throw Error('Disabled job must not query database');}};
  assert.deepEqual(await runRecurringGeneration(noDb,{enabled:false}),{enabled:false,processed:0});
  const selected=[{employee_id:2,work_date:'2026-12-10'},{employee_id:2,work_date:'2026-12-11'},{employee_id:3,work_date:'2026-12-11'}];
  const seen=[];
  const pool={query:async(sql,args)=>{
    assert(sql.includes('America/New_York'));
    assert(sql.includes('b.today-1'));
    assert(sql.includes('NOT EXISTS'));
    assert.deepEqual(args,[LOOKBACK_DAYS]);
    return {rows:selected};
  }};
  const counts=await runRecurringGeneration(pool,{enabled:true,log:{warn(){},info(){},error(){}},process:async(_pool,id,day)=>{
    seen.push([id,day]);
    if(id===3)throw Error('Individual failure');
    return {state:day==='2026-12-10'?'generated':'retry',reason:'test'};
  }});
  assert.deepEqual(seen,[[2,'2026-12-10'],[2,'2026-12-11'],[3,'2026-12-11']]);
  assert.equal(counts.generated,1);
  assert.equal(counts.retry,1);
  assert.equal(counts.errors,1);
  console.log('Recurring generation job tests: PASS');
})().catch(e=>{console.error(e);process.exitCode=1;});
