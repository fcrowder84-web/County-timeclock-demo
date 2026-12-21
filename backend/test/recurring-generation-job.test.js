'use strict';
const assert=require('node:assert/strict');
const {generationEnabled,runRecurringGeneration,LOOKBACK_DAYS,MAX_DAYS_PER_RUN}=require('../lib/recurring-generation-job');
(async()=>{
  assert.equal(generationEnabled({}),false);
  assert.equal(generationEnabled({RECURRING_GENERATION_ENABLED:'TRUE'}),false);
  assert.equal(generationEnabled({RECURRING_GENERATION_ENABLED:'true'}),true);
  const noDb={query:()=>{throw Error('Disabled job must not query database');}};
  assert.deepEqual(await runRecurringGeneration(noDb,{enabled:false}),{enabled:false,processed:0});
  const selected=[{employee_id:2,work_date:'2026-09-01',outside_window:true},{employee_id:2,work_date:'2026-12-10'},{employee_id:2,work_date:'2026-12-11'},{employee_id:3,work_date:'2026-12-11'}];
  const seen=[],recorded=[];
  const calls=[];
  const pool={connect:async()=>({query:async(sql,args)=>{
    calls.push(sql);
    if(sql.startsWith('WITH bounds')&&sql.includes('LIMIT $2')){
      assert(sql.includes('America/New_York'));
      assert(sql.includes('c.today-1'));
      assert(sql.includes('NOT EXISTS'));
      assert.deepEqual(args,[LOOKBACK_DAYS,MAX_DAYS_PER_RUN]);
      return {rows:selected};
    }
    return {rows:[]};
  },release(){}})};
  const counts=await runRecurringGeneration(pool,{enabled:true,record:async(_pool,id,day,state,reason)=>recorded.push([id,day,state,reason]),log:{warn(){},info(){},error(){}},process:async(_pool,id,day)=>{
    seen.push([id,day]);
    if(id===3)throw Error('Individual failure');
    return {state:day==='2026-12-10'?'generated':'retry',reason:'test'};
  }});
  assert.deepEqual(seen,[[2,'2026-12-10'],[2,'2026-12-11'],[3,'2026-12-11']]);
  assert.equal(counts.generated,1);
  assert.equal(counts.review,1);
  assert(recorded.some(r=>r[1]==='2026-09-01'&&r[3]==='outside_automatic_recovery_window'));
  assert(recorded.some(r=>r[2]==='error'&&r[3]==='generation_failed'));
  assert.equal(counts.retry,1);
  assert.equal(counts.errors,1);
  assert(calls.includes("SET LOCAL statement_timeout='5s'"));
  assert(calls.some(sql=>sql.includes('due AS MATERIALIZED')&&sql.includes('LIMIT $2')));
  console.log('Recurring generation job tests: PASS');
})().catch(e=>{console.error(e);process.exitCode=1;});
