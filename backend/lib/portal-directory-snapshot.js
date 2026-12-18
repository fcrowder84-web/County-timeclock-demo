'use strict';

const {portalCapSnapshotIsFresh}=require('./weekly-cap-history');
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const present=(obj,key)=>Object.prototype.hasOwnProperty.call(obj,key);
const nonempty=value=>typeof value==='string'&&value.trim().length>0;
function invalid(field) { throw new Error('Portal directory contains invalid '+field+'; refusing destructive sync'); }

function validateDirectorySnapshot(body) {
  if(!body||!Array.isArray(body.employees))throw new Error('Portal directory response is missing the employees array; refusing destructive sync');
  const ids=new Set(),numbers=new Set();
  const employees=body.employees.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))invalid('employee record');
    if(typeof item.portal_user_id!=='string'||!uuid.test(item.portal_user_id))invalid('portal_user_id');
    if(!nonempty(item.first_name)||!nonempty(item.last_name))invalid('employee name');
    const id=item.portal_user_id.toLowerCase();
    if(ids.has(id))throw new Error('Portal directory contains duplicate portal_user_id');
    ids.add(id);
    let employeeNumber=item.employee_number;
    if(employeeNumber==='')employeeNumber=null;
    if(employeeNumber!=null){
      if(!(nonempty(employeeNumber)&&employeeNumber.trim()===employeeNumber)&&!Number.isSafeInteger(employeeNumber))invalid('employee_number');
      employeeNumber=String(employeeNumber);
      if(numbers.has(employeeNumber))invalid('duplicate employee_number');
      numbers.add(employeeNumber);
    }
    const departmentId=item.portal_department_id;
    if(departmentId!=null&&(typeof departmentId!=='string'||!uuid.test(departmentId)))invalid('portal_department_id');
    for(const field of ['department_name','email'])if(item[field]!=null&&typeof item[field]!=='string')invalid(field);
    if(item.permissions!=null&&(!Array.isArray(item.permissions)||item.permissions.some(v=>!nonempty(v))))invalid('permissions');
    if(present(item,'is_department_head')&&typeof item.is_department_head!=='boolean')invalid('is_department_head');
    if(item.timeclock_role!=null&&!['employee','supervisor','department_head','payroll','timeclock_manager','admin'].includes(item.timeclock_role))invalid('timeclock_role');
    if(item.app_admin_scope!=null&&!['all','own'].includes(item.app_admin_scope))invalid('app_admin_scope');
    for(const field of ['weekly_hours_cap','weekly_hours_cap_previous']){
      const raw=item[field];
      if(raw!=null&&(!(typeof raw==='number'||(typeof raw==='string'&&raw.trim()!==''))||
          !Number.isFinite(Number(raw))||Number(raw)<0||Number(raw)>168||!Number.isInteger(Number(raw)*4)))invalid(field);
    }
    if(item.weekly_hours_cap_target_period!=null&&!['auto','previous','current','next'].includes(item.weekly_hours_cap_target_period))invalid('weekly_hours_cap_target_period');
    portalCapSnapshotIsFresh(item.weekly_hours_cap_changed_at??null,null);
    return {...item,portal_user_id:id,employee_number:employeeNumber,portal_department_id:departmentId?.toLowerCase()};
  });
  return {employees,ids};
}

function retryableDirectoryFailure(error) {
  return error?.statusCode===503||['55P03','57014','40001','40P01'].includes(error?.code);
}
module.exports={validateDirectorySnapshot,retryableDirectoryFailure};
