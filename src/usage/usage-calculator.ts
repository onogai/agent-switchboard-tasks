import {z} from 'zod';
import {pricingSchema,modelIdentifier,llmId} from '../connections/llm-profiles.js';

export type EconomicTokens={uncached_input:number|null;cached_input:number|null;output:number|null};
export type PricingConnection={id:string;pricing:unknown};
export const preparePricing=(connections:readonly PricingConnection[])=>connections.map(c=>({...c,parsed:pricingSchema.safeParse(c.pricing)}));
export type PreparedPricing=ReturnType<typeof preparePricing>[number];
type Reason='unconfigured'|'invalid_configuration'|'unknown_model'|'missing_tariff'|'missing_tokens'|'invalid_result';
type Amount={amount:number;reason:null}|{amount:null;reason:Reason};
type BudgetResult=Amount&{budget_id:string;label:string;unit:string;primary:boolean;daily_capacity:number;daily_percent:number|null};
type CurrencyResult=Amount&{currency:string};
export type EconomicsResult={connection_id:string;reason:Reason|null;budgets:BudgetResult[];currency:CurrencyResult|null};

function amount(tokens:EconomicTokens,rates:Record<keyof EconomicTokens,number>):Amount{
  let total=0;
  for(const key of ['uncached_input','cached_input','output'] as const){
    const token=tokens[key],rate=rates[key];
    if(rate===0)continue;
    if(typeof token!=='number'||!Number.isFinite(token)||token<0)return {amount:null,reason:'missing_tokens'};
    total+=token/1e6*rate;
  }
  return Number.isFinite(total)?{amount:total,reason:null}:{amount:null,reason:'invalid_result'};
}

// Pure comparison over identical observed tokens; callers determine actual versus hypothetical attribution.
export function calculateUsageEconomics(model:string|null,tokens:EconomicTokens,connections:readonly PricingConnection[]):EconomicsResult[]{
  return calculatePrepared(model,tokens,preparePricing(connections));
}
function calculatePrepared(model:string|null,tokens:EconomicTokens,connections:readonly PreparedPricing[]):EconomicsResult[]{
  return connections.map(connection=>{
    const result:EconomicsResult={connection_id:connection.id,reason:null,budgets:[],currency:null};
    if(connection.pricing==null)return {...result,reason:'unconfigured'};
    const parsed=connection.parsed;
    if(!parsed.success)return {...result,reason:'invalid_configuration'};
    if(!model)return {...result,reason:'unknown_model'};
    const pricing=parsed.data;
    if(!Object.hasOwn(pricing.models,model))return {...result,reason:'missing_tariff'};
    const tariff=pricing.models[model];
    for(const [id,rates] of Object.entries(tariff.budgets)){
      const budget=pricing.budgets[id],daily_capacity=budget.capacity/budget.period_hours*24;
      const value=amount(tokens,rates);
      const percent=value.amount===null?null:value.amount/daily_capacity*100;
      const valid=percent===null||Number.isFinite(percent);
      result.budgets.push({budget_id:id,label:budget.label,unit:budget.unit,primary:budget.primary,daily_capacity,daily_percent:valid?percent:null,...(valid?value:{amount:null,reason:'invalid_result' as const})});
    }
    if(tariff.currency)result.currency={currency:tariff.currency.code,...amount(tokens,tariff.currency.rates)};
    if(!result.budgets.length&&!result.currency)result.reason='missing_tariff';
    return result;
  });
}

export function attributeUsageEconomics(execution:{connection_id:string|null;requested_model:string|null;effective_model:string|null;tokens:EconomicTokens},connections:readonly PricingConnection[],prepared=preparePricing(connections)){
  const model_source=execution.effective_model==='Mixed'?'mixed':execution.effective_model?'effective':execution.requested_model?'requested':'unknown';
  const model=model_source==='mixed'?null:execution.effective_model??execution.requested_model;
  const results=calculatePrepared(model,execution.tokens,prepared);
  return {connection_id:execution.connection_id,model,model_source,
    actual:results.find(r=>r.connection_id===execution.connection_id)??null,
    actual_unavailable:execution.connection_id===null?'unknown_connection':!results.some(r=>r.connection_id===execution.connection_id)?'missing_connection':null,
    hypothetical:results.filter(r=>r.connection_id!==execution.connection_id)};
}

const tokenCount=z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();
export const economicsCalculatorShape={
  model:modelIdentifier,
  tokens:z.object({uncached_input:tokenCount,cached_input:tokenCount,output:tokenCount}).strict(),
  connection_ids:z.array(llmId).min(1).max(100).optional()
};
export async function configuredEconomics(a:z.infer<z.ZodObject<typeof economicsCalculatorShape>>,list:(a:{limit:number;offset:number})=>Promise<{connections:Record<string,unknown>[];next_offset:number|null}>){
  const page=await list({limit:100,offset:0});
  if(page.next_offset!==null)throw Error('Too many Connections for calculator');
  const selected=a.connection_ids?new Set(a.connection_ids):null;
  const connections=page.connections.filter(c=>!selected||selected.has(String(c.id))).map(c=>({id:String(c.id),pricing:c.pricing}));
  if(selected&&connections.length!==selected.size)throw Error('Unknown Connection');
  return {model:a.model,estimate:'current_configured_tariffs',results:calculateUsageEconomics(a.model,a.tokens,connections)};
}
