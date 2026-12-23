import {randomUUID} from 'node:crypto';
import type {PgBoss} from 'pg-boss';
import {z} from 'zod';
import {QueueError} from '../common/db-config.js';
import {isJsonObject,llmProfileIdPattern} from '../tasks/definition.js';

type Db=ReturnType<PgBoss['getDb']>;
export const llmId=z.string().regex(llmProfileIdPattern,'Expected literal UUID').transform(id=>id.toLowerCase());
const name=z.string().trim().min(1).max(120);
const description=z.string().trim().min(1).max(500);
export const modelIdentifier=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/);
export const reasoningEffort=z.enum(['none','minimal','low','medium','high','xhigh','default']);
export const structuredOutput=z.enum(['native','prompt']);
const profileFields={name,description,connection_id:llmId,model:modelIdentifier,reasoning_effort:reasoningEffort,structured_output:structuredOutput.default('native')};
export const profileCreateShape=profileFields;
export const profileUpdateShape={id:llmId,name:name.optional(),description:description.optional(),
  connection_id:llmId.optional(),model:modelIdentifier.optional(),reasoning_effort:reasoningEffort.optional(),structured_output:structuredOutput.optional()};
export const idShape={id:llmId};
const pagination={limit:z.number().int().min(1).max(100).default(20),offset:z.number().int().min(0).max(2147483647).default(0)};
export const profileListShape={...pagination,query:z.string().trim().max(200).default(''),include_archived:z.boolean().default(false)};
export const connectionListShape=pagination;

const budgetId=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const rates=z.object({uncached_input:z.number().finite().nonnegative(),cached_input:z.number().finite().nonnegative(),output:z.number().finite().nonnegative()}).strict();
const budget=z.object({label:name,unit:z.string().trim().min(1).max(32),capacity:z.number().finite().positive(),period_hours:z.number().finite().positive(),primary:z.boolean().default(true)}).strict().refine(b=>Number.isFinite(b.capacity/b.period_hours*24)&&b.capacity/b.period_hours*24>0,'Invalid daily capacity');
const modelPricing=z.object({budgets:z.record(budgetId,rates).default({}),currency:z.object({code:z.string().regex(/^[A-Z]{3}$/),rates}).strict().optional()}).strict();
export const pricingSchema=z.object({budgets:z.record(budgetId,budget).default({}),models:z.record(modelIdentifier,modelPricing)}).strict().superRefine((p,ctx)=>{
  if(Object.keys(p.budgets).length>32||Object.keys(p.models).length>128||JSON.stringify(p).length>65536)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Pricing configuration too large'});
  for(const [model,tariff] of Object.entries(p.models)){
    for(const id of Object.keys(tariff.budgets))if(!Object.hasOwn(p.budgets,id))ctx.addIssue({code:z.ZodIssueCode.custom,path:['models',model,'budgets',id],message:'Unknown budget'});
  }
});
export type Pricing=z.infer<typeof pricingSchema>;
const pricing=pricingSchema.nullable().optional();
export const connectionPricingShape={id:llmId,pricing:pricingSchema.nullable()};
export const validatePricingShape={pricing:z.unknown()};

const costModel=z.enum(['pay-per-use','quota','self-hosted']).nullable().optional();
const privacy=z.enum(['local','private-cloud','data-sharing']).nullable().optional();
function validateClassification(auth:unknown,cost:unknown,privacy:unknown){if(auth==='chatgpt-oauth'&&(cost==='self-hosted'||privacy==='local'))throw new QueueError('ChatGPT OAuth cannot be self-hosted or local');}
export const connectionCreateShape={name,pricing,cost_model:costModel,privacy,runtime:z.literal('codex-cli'),auth_type:z.enum(['chatgpt-oauth','external-api']),base_url:z.string().url().max(2048).refine(value=>{try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{return false;}},'Invalid endpoint').optional()};
export const connectionUpdateShape={id:llmId,name,pricing,cost_model:costModel,privacy,base_url:connectionCreateShape.base_url};
export const connectionStatusShape={id:llmId,status:z.enum(['connected','unconfigured','unavailable','unknown'])};
export const resolveProfileShape={step_profile_id:llmId.optional(),job_profile_id:llmId.optional(),step_profile:name.optional(),job_profile:name.optional()};
export const assignmentShape={llm_profile_id:llmId.optional(),llm_profile:name.optional()};
export const focusedAssignmentShape={task_id:z.string().min(1).max(100),llm_profile_id:llmId.nullable()};
type ProfileCreate=z.infer<z.ZodObject<typeof profileCreateShape>>;
type ProfileUpdate=z.infer<z.ZodObject<typeof profileUpdateShape>>;
type ProfileList=z.infer<z.ZodObject<typeof profileListShape>>;
type ConnectionCreate=z.infer<z.ZodObject<typeof connectionCreateShape>>;
type ConnectionUpdate=z.infer<z.ZodObject<typeof connectionUpdateShape>>;
type ConnectionList=z.infer<z.ZodObject<typeof connectionListShape>>;
type Resolve=z.infer<z.ZodObject<typeof resolveProfileShape>>;

// One transaction-scoped lock shared by profile lifecycle and authoring writes.
// Always acquire it before a task-specific lock; scheduler copying existing
// references can become invalid after an explicitly confirmed deletion.
export async function lockLlmMetadata(db:Db){
  await db.executeSql("SELECT pg_advisory_xact_lock(hashtext('tasks_admin'),hashtext('llm_metadata'))");
}
export async function withLlmMetadata<T>(db:Db,fn:(conn:Db)=>Promise<T>):Promise<T>{
  if(!db.beginTransaction)throw new QueueError('Transactional LLM metadata unavailable');
  const tx=await db.beginTransaction();
  try{
    await lockLlmMetadata(tx.db);
    const result=await fn(tx.db);
    await tx.commit();
    return result;
  }catch(e){await tx.rollback();throw e;}
}
type Reference={key:string,field:string,id:string;byName?:boolean};
type ReferenceDiagnostic={field:string,code:'unknown_profile'|'archived_profile'|'invalid_profile_id'|'missing_default',message:string,severity:'error'|'advisory'};
// Read permissively for prior stored definitions; structural validation of the
// candidate is a separate step. Keys use the named step, not array position.
export function profileReferences(data:unknown){
  const references:Reference[]=[];
  const invalid:ReferenceDiagnostic[]=[];
  let needsDefault=false;
  if(!isJsonObject(data))return {references,invalid,needsDefault};
  const add=(key:string,field:string,value:unknown)=>{
    if(typeof value==='string'&&llmProfileIdPattern.test(value))references.push({key,field,id:value.toLowerCase()});
    else invalid.push({field,code:'invalid_profile_id',message:'Expected literal LLM Profile UUID',severity:'error'});
  };
  const addName=(key:string,field:string,value:unknown)=>{
    if(typeof value==='string'&&value.trim()&&value.length<=120&&!value.includes('${'))references.push({key,field,id:value.trim().toLowerCase(),byName:true});
    else invalid.push({field,code:'invalid_profile_id',message:'Expected literal LLM Profile name',severity:'error'});
  };
  if(Object.hasOwn(data,'llm_profile_id'))add('job','llm_profile_id',data.llm_profile_id);
  if(Object.hasOwn(data,'llm_profile'))addName('job','llm_profile',data.llm_profile);
  if(Object.hasOwn(data,'llm_profile')&&Object.hasOwn(data,'llm_profile_id'))invalid.push({field:'llm_profile',code:'invalid_profile_id',message:'Specify name or UUID, not both',severity:'error'});
  const jobAssigned=references.some(r=>r.key==='job');
  if(isJsonObject(data.definition)&&Array.isArray(data.definition.do)){
    for(const [index,item] of data.definition.do.entries()){
      if(!isJsonObject(item))continue;
      for(const [name,step] of Object.entries(item)){
        if(!isJsonObject(step)||step.call!=='switchboard.agent')continue;
        if(isJsonObject(step.with)&&Object.hasOwn(step.with,'llm_profile_id'))
          add('step:'+name,'do.'+index+'.with.llm_profile_id',step.with.llm_profile_id);
        else if(isJsonObject(step.with)&&Object.hasOwn(step.with,'llm_profile'))addName('step:'+name,'do.'+index+'.with.llm_profile',step.with.llm_profile);
        else if(!jobAssigned)needsDefault=true;
      }
    }
  }
  return {references,invalid,needsDefault};
}
const connectionColumns='id,name,runtime,auth_type,base_url,cost_model,privacy,pricing,status,last_checked_at,created_at,updated_at';
const profileSelect="SELECT p.id,p.name,p.description,p.connection_id,p.model,p.reasoning_effort,p.structured_output,p.lifecycle,p.created_at,p.updated_at,c.name AS connection_name,c.cost_model,c.privacy,c.runtime,c.auth_type,c.status AS connection_status,c.last_checked_at AS connection_last_checked_at,COALESCE(d.profile_id=p.id,false) AS is_default FROM tasks_admin.llm_profiles p JOIN tasks_admin.llm_connections c ON c.id=p.connection_id LEFT JOIN tasks_admin.llm_default d ON d.singleton";
export function llmMetadata(db:Db){
  async function init(){
    await db.executeSql('CREATE SCHEMA IF NOT EXISTS tasks_admin');
    await db.executeSql("CREATE TABLE IF NOT EXISTS tasks_admin.llm_connections (id uuid PRIMARY KEY,name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 120),runtime text NOT NULL CHECK(runtime='codex-cli'),auth_type text NOT NULL CHECK(auth_type IN ('chatgpt-oauth','external-api')),base_url text,status text NOT NULL DEFAULT 'unconfigured' CHECK(status IN ('unconfigured','connected','unavailable','unknown')),last_checked_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())");
    await db.executeSql('CREATE UNIQUE INDEX IF NOT EXISTS llm_connection_name ON tasks_admin.llm_connections(lower(name))');
    await db.executeSql("CREATE TABLE IF NOT EXISTS tasks_admin.llm_profiles (id uuid PRIMARY KEY,name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 120),description text NOT NULL CHECK(length(btrim(description)) BETWEEN 1 AND 500),connection_id uuid NOT NULL REFERENCES tasks_admin.llm_connections(id),model text NOT NULL CHECK(model ~ '^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$'),reasoning_effort text NOT NULL CHECK(reasoning_effort IN ('none','minimal','low','medium','high','xhigh','default')),structured_output text NOT NULL DEFAULT 'native' CHECK(structured_output IN ('native','prompt')),lifecycle text NOT NULL DEFAULT 'active' CHECK(lifecycle IN ('active','archived')),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now())");
    await db.executeSql("ALTER TABLE tasks_admin.llm_connections ADD COLUMN IF NOT EXISTS base_url text");
    await db.executeSql("ALTER TABLE tasks_admin.llm_connections ADD COLUMN IF NOT EXISTS cost_model text CHECK(cost_model IN ('pay-per-use','quota','self-hosted')), ADD COLUMN IF NOT EXISTS privacy text CHECK(privacy IN ('local','private-cloud','data-sharing'))");
    await db.executeSql("ALTER TABLE tasks_admin.llm_connections ADD COLUMN IF NOT EXISTS pricing jsonb");
    await db.executeSql("ALTER TABLE tasks_admin.llm_connections DROP CONSTRAINT IF EXISTS llm_connections_auth_type_check, ADD CONSTRAINT llm_connections_auth_type_check CHECK(auth_type IN ('chatgpt-oauth','external-api'))");
    await db.executeSql("ALTER TABLE tasks_admin.llm_profiles ADD COLUMN IF NOT EXISTS structured_output text NOT NULL DEFAULT 'native' CHECK(structured_output IN ('native','prompt'))");
    await db.executeSql("ALTER TABLE tasks_admin.llm_profiles DROP CONSTRAINT IF EXISTS llm_profiles_model_check, ADD CONSTRAINT llm_profiles_model_check CHECK(model ~ '^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$'), DROP CONSTRAINT IF EXISTS llm_profiles_reasoning_effort_check, ADD CONSTRAINT llm_profiles_reasoning_effort_check CHECK(reasoning_effort IN ('none','minimal','low','medium','high','xhigh','default'))");
    await db.executeSql('CREATE UNIQUE INDEX IF NOT EXISTS llm_profile_name ON tasks_admin.llm_profiles(lower(name))');
    await db.executeSql('CREATE TABLE IF NOT EXISTS tasks_admin.llm_default (singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),profile_id uuid NOT NULL REFERENCES tasks_admin.llm_profiles(id))');
  }
  async function uniqueName(conn:Db,kind:'connection'|'profile',value:string,id?:string){
    const table=kind==='connection'?'llm_connections':'llm_profiles';
    if((await conn.executeSql('SELECT id FROM tasks_admin.'+table+' WHERE lower(name)=lower($1) AND ($2::uuid IS NULL OR id<>$2::uuid)',[value,id??null])).rows.length)
      throw new QueueError('LLM '+kind+' name already exists');
  }
  async function getConnection(id:string,conn=db){
    const row=(await conn.executeSql('SELECT '+connectionColumns+' FROM tasks_admin.llm_connections WHERE id=$1::uuid',[id])).rows[0];
    if(!row)throw new QueueError('Unknown LLM Connection');
    return row;
  }
  async function listConnections(a:ConnectionList){
    const {rows}=await db.executeSql('SELECT '+connectionColumns+' FROM tasks_admin.llm_connections ORDER BY lower(name),id LIMIT $1 OFFSET $2',[a.limit+1,a.offset]);
    return {connections:rows.slice(0,a.limit),next_offset:rows.length>a.limit?a.offset+a.limit:null};
  }
  async function createConnection(raw:ConnectionCreate){
    const a=z.object(connectionCreateShape).strict().parse(raw);
    validateClassification(a.auth_type,a.cost_model,a.privacy);
    if((a.auth_type==='external-api')!==!!a.base_url)throw new QueueError('External API requires a base URL');
    return withLlmMetadata(db,async conn=>{
      await uniqueName(conn,'connection',a.name);
      const id=randomUUID();
      await conn.executeSql('INSERT INTO tasks_admin.llm_connections (id,name,runtime,auth_type,base_url,cost_model,privacy,pricing) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[id,a.name,a.runtime,a.auth_type,a.base_url??null,a.cost_model??null,a.privacy??null,a.pricing==null?null:JSON.stringify(a.pricing)]);
      return getConnection(id,conn);
    });
  }
  async function updateConnection(raw:ConnectionUpdate){
    const a=z.object(connectionUpdateShape).strict().parse(raw);
    return withLlmMetadata(db,async conn=>{
      const current=await getConnection(a.id,conn);
      validateClassification(current.auth_type,a.cost_model===undefined?current.cost_model:a.cost_model,a.privacy===undefined?current.privacy:a.privacy);
      if(a.base_url!==undefined&&current.auth_type!=='external-api')throw new QueueError('Base URL is only supported for External API');
      await uniqueName(conn,'connection',a.name,a.id);
      await conn.executeSql("UPDATE tasks_admin.llm_connections SET name=$2,base_url=COALESCE($3,base_url),cost_model=CASE WHEN $4::boolean THEN $5::text ELSE cost_model END,privacy=CASE WHEN $6::boolean THEN $7::text ELSE privacy END,pricing=CASE WHEN $8::boolean THEN $9::jsonb ELSE pricing END,status=CASE WHEN $3::text IS NOT NULL AND base_url IS DISTINCT FROM $3 THEN 'unknown' ELSE status END,updated_at=now() WHERE id=$1",[a.id,a.name,a.base_url??null,a.cost_model!==undefined,a.cost_model??null,a.privacy!==undefined,a.privacy??null,a.pricing!==undefined,a.pricing==null?null:JSON.stringify(a.pricing)]);
      return getConnection(a.id,conn);
    });
  }
  async function setConnectionPricing(raw:z.infer<z.ZodObject<typeof connectionPricingShape>>){
    const a=z.object(connectionPricingShape).strict().parse(raw);
    return withLlmMetadata(db,async conn=>{
      await getConnection(a.id,conn);
      await conn.executeSql('UPDATE tasks_admin.llm_connections SET pricing=$2::jsonb,updated_at=now() WHERE id=$1',[a.id,a.pricing===null?null:JSON.stringify(a.pricing)]);
      return getConnection(a.id,conn);
    });
  }
  async function assertConnectionUnused(id:string,conn=db){
    await getConnection(id,conn);
    const {rows}=await conn.executeSql('SELECT name FROM tasks_admin.llm_profiles WHERE connection_id=$1',[id]);
    if(rows.length)throw new QueueError('Connection used by profiles: '+rows.map(r=>r.name).join(', '));
  }
  async function deleteConnection(id:string){
    return withLlmMetadata(db,async conn=>{
      await assertConnectionUnused(id,conn);
      await conn.executeSql('DELETE FROM tasks_admin.llm_connections WHERE id=$1',[id]);
      return {deleted:true};
    });
  }
  async function setConnectionStatus(a:z.infer<z.ZodObject<typeof connectionStatusShape>>){
    const result=await db.executeSql('UPDATE tasks_admin.llm_connections SET status=$2,last_checked_at=now() WHERE id=$1 RETURNING id',[a.id,a.status]);
    if(!result.rows.length)throw new QueueError('Unknown LLM Connection');
    return {accepted:true};
  }
  async function getProfile(id:string,conn=db){
    const row=(await conn.executeSql(profileSelect+' WHERE p.id=$1::uuid',[id])).rows[0];
    if(!row)throw new QueueError('Unknown LLM Profile');
    return row;
  }
  async function listProfiles(a:ProfileList){
    const {rows}=await db.executeSql(profileSelect+" WHERE ($1::boolean OR p.lifecycle='active') AND ($2='' OR strpos(lower(p.name),lower($2))>0 OR strpos(lower(p.description),lower($2))>0) ORDER BY lower(p.name),p.id LIMIT $3 OFFSET $4",[a.include_archived,a.query,a.limit+1,a.offset]);
    return {profiles:rows.slice(0,a.limit),next_offset:rows.length>a.limit?a.offset+a.limit:null};
  }
  async function createProfile(raw:ProfileCreate){
    const a=z.object(profileCreateShape).strict().parse(raw);
    return withLlmMetadata(db,async conn=>{
      await getConnection(a.connection_id,conn);
      await uniqueName(conn,'profile',a.name);
      const id=randomUUID();
      await conn.executeSql('INSERT INTO tasks_admin.llm_profiles (id,name,description,connection_id,model,reasoning_effort,structured_output) VALUES ($1,$2,$3,$4,$5,$6,$7)',[id,a.name,a.description,a.connection_id,a.model,a.reasoning_effort,a.structured_output]);
      return getProfile(id,conn);
    });
  }
  async function updateProfile(raw:ProfileUpdate){
    const a=z.object(profileUpdateShape).strict().parse(raw);
    if(Object.entries(a).every(([key,value])=>key==='id'||value===undefined))throw new QueueError('No profile changes supplied');
    return withLlmMetadata(db,async conn=>{
      const current=await getProfile(a.id,conn);
      if(current.lifecycle!=='active')throw new QueueError('Archived LLM Profile is read-only');
      if(a.connection_id)await getConnection(a.connection_id,conn);
      if(a.name)await uniqueName(conn,'profile',a.name,a.id);
      await conn.executeSql('UPDATE tasks_admin.llm_profiles SET name=COALESCE($2,name),description=COALESCE($3,description),connection_id=COALESCE($4::uuid,connection_id),model=COALESCE($5,model),reasoning_effort=COALESCE($6,reasoning_effort),structured_output=COALESCE($7,structured_output),updated_at=now() WHERE id=$1',[a.id,a.name??null,a.description??null,a.connection_id??null,a.model??null,a.reasoning_effort??null,a.structured_output??null]);
      return getProfile(a.id,conn);
    });
  }
  async function profileUsage(queue:string,conn=db){
    const {rows}=await conn.executeSql("SELECT key AS id,data FROM pgboss.schedule WHERE name=$1 UNION ALL SELECT task_id AS id,data FROM tasks_admin.paused_tasks",[queue]);
    const usage:Record<string,string[]>={};
    const names=new Map((await conn.executeSql('SELECT id,lower(name) AS name FROM tasks_admin.llm_profiles')).rows.map(r=>[String(r.name),String(r.id)]));
    const defaultId=(await conn.executeSql('SELECT profile_id FROM tasks_admin.llm_default WHERE singleton')).rows[0]?.profile_id;
    for(const row of rows){
      const {references,needsDefault}=profileReferences(row.data);
      const ids=new Set(references.map(r=>r.byName?names.get(r.id):r.id).filter((id):id is string=>!!id));
      if(needsDefault&&defaultId)ids.add(String(defaultId));
      for(const id of ids){
        const tasks=usage[id]??=[];
        if(!tasks.includes(String(row.id)))tasks.push(String(row.id));
      }
    }
    return usage;
  }
  async function deleteProfile(id:string,queue:string,confirmedTasks:string[]){
    return withLlmMetadata(db,async conn=>{
      const current=await getProfile(id,conn);
      if(current.is_default)throw new QueueError('Set another default before deleting this LLM Profile');
      const tasks=(await profileUsage(queue,conn))[id]??[];
      if(tasks.some(task=>!confirmedTasks.includes(task)))throw new QueueError('Profile assignments changed. Refresh and confirm deletion again.');
      await conn.executeSql('DELETE FROM tasks_admin.llm_profiles WHERE id=$1',[id]);
      return {deleted:true,tasks};
    });
  }
  async function archiveProfile(id:string){
    return withLlmMetadata(db,async conn=>{
      const current=await getProfile(id,conn);
      if(current.is_default)throw new QueueError('Set another active default before archiving this LLM Profile');
      if(current.lifecycle==='active')await conn.executeSql("UPDATE tasks_admin.llm_profiles SET lifecycle='archived',updated_at=now() WHERE id=$1",[id]);
      return getProfile(id,conn);
    });
  }
  async function setDefault(id:string){
    return withLlmMetadata(db,async conn=>{
      if((await getProfile(id,conn)).lifecycle!=='active')throw new QueueError('Archived LLM Profile cannot be the default');
      await conn.executeSql('INSERT INTO tasks_admin.llm_default (singleton,profile_id) VALUES (true,$1) ON CONFLICT(singleton) DO UPDATE SET profile_id=excluded.profile_id',[id]);
      return getProfile(id,conn);
    });
  }
  async function diagnoseReferences(candidate:unknown,previous:unknown,conn=db){
    const {references,invalid,needsDefault}=profileReferences(candidate);
    const prior=new Map(profileReferences(previous).references.map(r=>[r.key,r.id]));
    const ids=[...new Set(references.filter(r=>!r.byName).map(r=>r.id))];
    const names=[...new Set(references.filter(r=>r.byName).map(r=>r.id))];
    const {rows}=await conn.executeSql('SELECT id,lifecycle,lower(name) AS name FROM tasks_admin.llm_profiles WHERE id=ANY($1::uuid[]) OR lower(name)=ANY($2::text[])',[ids,names]);
    const known=new Map(rows.map(row=>[String(row.id),String(row.lifecycle)]));
    for(const row of rows)known.set('name:'+String(row.name),String(row.lifecycle));
    const diagnostics:ReferenceDiagnostic[]=[...invalid];
    for(const {key,field,id,byName} of references){
      const lookup=byName?'name:'+id:id;
      if(!known.has(lookup))diagnostics.push({field,code:'unknown_profile',message:'Unknown LLM Profile '+id,severity:'error'});
      else if(known.get(lookup)==='archived'&&prior.get(key)!==id)
        diagnostics.push({field,code:'archived_profile',message:'Archived LLM Profile cannot be newly assigned: '+id,severity:'error'});
    }
    if(needsDefault&&!(await conn.executeSql('SELECT profile_id FROM tasks_admin.llm_default WHERE singleton')).rows.length)
      diagnostics.push({field:'llm_profile_id',code:'missing_default',message:'No global default configured for an inherited agent step',severity:'advisory'});
    return {valid:!diagnostics.some(d=>d.severity==='error'),diagnostics};
  }
  async function checkReferences(candidate:unknown,previous:unknown,conn:Db){
    const result=await diagnoseReferences(candidate,previous,conn);
    const errors=result.diagnostics.filter(d=>d.severity==='error');
    if(errors.length)throw new QueueError(errors.map(d=>d.field+': '+d.message).join('; '));
  }
  // Existing captured references remain resolvable even after archive. The
  // default and the selected metadata are read in one SQL snapshot.
  async function resolve(a:Resolve){
    if((a.step_profile&&a.step_profile_id)||(a.job_profile&&a.job_profile_id))throw new QueueError('Specify name or UUID, not both');
    const step=!!(a.step_profile_id||a.step_profile);
    const id=step?a.step_profile_id:a.job_profile_id;
    const profileName=step?a.step_profile:a.job_profile;
    const source=step?'step':id||profileName?'job':'default';
    const row=(await db.executeSql(profileSelect+' WHERE CASE WHEN $2::text IS NOT NULL THEN lower(p.name)=lower($2) ELSE p.id=COALESCE($1::uuid,d.profile_id) END',[id??null,profileName??null])).rows[0];
    if(!row)throw new QueueError(id||profileName?'Selected LLM Profile does not exist':'No default LLM Profile configured');
    if(row.runtime!=='codex-cli'||!['chatgpt-oauth','external-api'].includes(String(row.auth_type)))throw new QueueError('Unsupported LLM runtime');
    return {profile_id:row.id,profile_name:row.name,connection_id:row.connection_id,connection_name:row.connection_name,runtime:row.runtime,auth_type:row.auth_type,model:row.model,reasoning_effort:row.reasoning_effort,structured_output:row.structured_output,selection_source:source};
  }
  return {init,listConnections,getConnection,createConnection,updateConnection,setConnectionPricing,assertConnectionUnused,deleteConnection,setConnectionStatus,listProfiles,getProfile,createProfile,updateProfile,profileUsage,deleteProfile,archiveProfile,setDefault,diagnoseReferences,checkReferences,resolve};
}
