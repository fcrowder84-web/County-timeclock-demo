'use strict';
// The application, not just the installed database function, must know
// which unreleased schema revision is required.
const EXPECTED_SCHEMA_VERSION=3;
async function isPayrollSchemaReady(db) {
  const result=await db.query(`SELECT public.recurring_schema_ready()
    AND EXISTS(SELECT 1 FROM public.recurring_schema_version WHERE version=$1)
    AND NOT EXISTS(SELECT 1 FROM public.recurring_schema_version WHERE version<>$1)
    AND EXISTS(SELECT 1 FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_index i ON i.indexrelid=c.conindid
      WHERE c.conrelid='public.pay_period_approvals'::regclass
        AND c.conname='pay_period_approvals_employee_period_unique'
        AND c.contype='u' AND c.convalidated AND NOT c.condeferrable
        AND i.indisvalid AND i.indisready AND i.indisunique
        AND pg_catalog.pg_get_constraintdef(c.oid)='UNIQUE (employee_id, pay_period_start, pay_period_end)')
    AS ready`,[EXPECTED_SCHEMA_VERSION]);
  return result.rows[0]?.ready===true;
}
module.exports={isPayrollSchemaReady,EXPECTED_SCHEMA_VERSION};
