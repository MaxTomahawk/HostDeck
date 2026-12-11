import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { observeDiagnosticsProvenance, unavailableDiagnosticsProvenance } from './diagnostics-provenance.js';
import { interpretJobReceipt, type RunnerProtocol } from './job-receipt.js';

export interface StateContext { ownerId: string; deviceId: string; executorId: string }
export interface StateOptions { unrestrictedFilesystem?:()=>boolean; root: string; deviceId: string; workspace: string; shellExecutable: string; environment: NodeJS.ProcessEnv; desktopWorkerExecutable?: string; launchJobs?: boolean }
type Job = { id:string; ownerId:string; deviceId:string; executorId:string; idem:string; digest:string; command:string; cwd:string; timeout:number; status:'queued'|'running'|'cancelling'|'uncertain'|'succeeded'|'failed'|'timed_out'|'cancelled'|'interrupted'; created:string; updated:string; pid?:number; runnerReceipt:string; runnerRequest:string; runnerCancel:string; runnerMarker:string; runnerProtocol?:RunnerProtocol; exitCode?:number|null; stdoutArtifact?:string; stderrArtifact?:string; error?:string; descendantsContained?:boolean; runnerContainmentUncertain?:boolean };
type Artifact = { id:string; ownerId:string; deviceId:string; executorId:string; name:string; size:number; sha256:string; created:string; path:string; expires:string; mimeType?:string; truncated?:boolean };
type Event = { sequence:number; ownerId:string; deviceId:string; time:string; type:string; jobId?:string; artifactId?:string; status?:string };
const MAX_ARTIFACT_BYTES=64*1024*1024, MAX_OWNER_BYTES=256*1024*1024, RETENTION_MS=7*86400_000;
const RUNNER_START_GRACE_MS=10_000, RUNNER_EXIT_SETTLE_MS=500;
const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const psQuote=(s:string)=>`'${s.replace(/'/g,"''")}'`;
const safe=(v:unknown)=>typeof v==='object'&&v!==null&&!Array.isArray(v)?v as Record<string,unknown>:{};
const publicJob=(j:Job)=>({job_id:j.id,status:j.status,created_at:j.created,updated_at:j.updated,...(j.exitCode!==undefined?{exit_code:j.exitCode}:{}),...(j.stdoutArtifact?{stdout_artifact_id:j.stdoutArtifact}:{}),...(j.stderrArtifact?{stderr_artifact_id:j.stderrArtifact}:{}),...(j.error?{message:j.error}:{}),...(j.descendantsContained!==undefined?{descendants_contained:j.descendantsContained}:{})});

/** Local durable state adapter. The root directory must be protected by the installer. */
export class StateServices {
  readonly implementedTools=new Set(['submit_job','read_job','list_jobs','cancel_job','read_artifact','read_events','device_status','diagnostics','apply_artifact'].map(x=>`hostdeck_${x}`));
  private db!:DatabaseSync; private hmacKey!:Buffer; private readonly jobs=new Map<string,Job>(); private readonly artifacts=new Map<string,Artifact>(); private readonly events:Event[]=[]; private readonly children=new Map<string,ChildProcess>(); private readonly reconciling=new Map<string,Promise<boolean>>(); private readonly artifactReservations=new Map<string,number>(); private sequence=0; private ready:Promise<void>; private closed=false;
  private constructor(private readonly options:StateOptions){this.ready=this.initialize();}
  static create(options:StateOptions){return new StateServices(options)}
  async close(){await this.ready;this.closed=true;this.db.close();}
  private async initialize(){
    await mkdir(path.join(this.options.root,'artifacts'),{recursive:true}); await mkdir(path.join(this.options.root,'receipts'),{recursive:true});
    const keyPath=path.join(this.options.root,'idempotency.key');try{this.hmacKey=await readFile(keyPath)}catch{const key=randomBytes(32);try{await writeFile(keyPath,key,{flag:'wx',mode:0o600});this.hmacKey=key}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;this.hmacKey=await readFile(keyPath)}}if(this.hmacKey.length!==32)throw new Error('STATE_KEY_INVALID');
    this.db=new DatabaseSync(path.join(this.options.root,'state.sqlite')); this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS job_keys (key TEXT PRIMARY KEY, job_id TEXT NOT NULL); CREATE TABLE IF NOT EXISTS artifact_usage (owner_id TEXT PRIMARY KEY, used_bytes INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS artifact_expiry (artifact_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, expires TEXT NOT NULL); CREATE TABLE IF NOT EXISTS artifact_reservations (token TEXT PRIMARY KEY, owner_id TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS reconciliation_claims (job_id TEXT PRIMARY KEY, token TEXT NOT NULL, created_at INTEGER NOT NULL);');
    for(const row of this.db.prepare('SELECT kind,id,payload FROM records').all() as {kind:string;id:string;payload:string}[]){const v=JSON.parse(row.payload); if(row.kind==='job'){v.runnerMarker??=path.join(this.options.root,'receipts',`${row.id}.live.json`);this.jobs.set(row.id,v)} else if(row.kind==='artifact')this.artifacts.set(row.id,v); else if(row.kind==='event'){this.events.push(v);this.sequence=Math.max(this.sequence,v.sequence)}}
    this.db.exec('BEGIN IMMEDIATE');try{const usage=new Map<string,number>();for(const row of this.db.prepare('SELECT id,payload FROM records WHERE kind=?').all('artifact') as {id:string;payload:string}[]){const a=JSON.parse(row.payload) as Artifact;usage.set(a.ownerId,(usage.get(a.ownerId)??0)+a.size);this.db.prepare('INSERT OR IGNORE INTO artifact_expiry(artifact_id,owner_id,expires) VALUES(?,?,?)').run(row.id,a.ownerId,a.expires)}for(const [ownerId,size] of usage)this.db.prepare('INSERT OR IGNORE INTO artifact_usage(owner_id,used_bytes) VALUES(?,?)').run(ownerId,size);this.db.prepare('DELETE FROM artifact_reservations WHERE created_at<?').run(Date.now()-600_000);this.db.exec('COMMIT')}catch(e){try{this.db.exec('ROLLBACK')}catch{}throw e}
    this.events.sort((a,b)=>a.sequence-b.sequence);while(this.events.length>10_000){const dropped=this.events.shift()!;this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('event',String(dropped.sequence));}
    // Receipt reconciliation is lazy: a running user runner may outlive service restart.
    for(const a of this.artifacts.values())if(Date.parse(a.expires)<Date.now())await this.removeArtifact(a);
  }
  private put(kind:string,id:string,value:unknown){this.db.prepare('INSERT INTO records(kind,id,payload) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET payload=excluded.payload').run(kind,id,JSON.stringify(value));}
  private saveJob(j:Job){const {command:_command,...safeJob}=j;this.put('job',j.id,safeJob);}
  private createEvent(ownerId:string,type:string,extra:Partial<Event>={}):Event{const row=this.db.prepare('SELECT COALESCE(MAX(CAST(id AS INTEGER)),0) AS seq FROM records WHERE kind=?').get('event') as {seq:number};return {sequence:Math.max(this.sequence,row.seq)+1,ownerId,deviceId:this.options.deviceId,time:new Date().toISOString(),type,...extra}}
  private persistEvent(e:Event){this.put('event',String(e.sequence),e);this.db.exec("DELETE FROM records WHERE kind='event' AND id NOT IN (SELECT id FROM records WHERE kind='event' ORDER BY CAST(id AS INTEGER) DESC LIMIT 10000)")}
  private rememberEvent(e:Event){this.sequence=Math.max(this.sequence,e.sequence);this.events.push(e);this.events.sort((a,b)=>a.sequence-b.sequence);while(this.events.length>10_000)this.events.shift()}
  private event(ownerId:string,type:string,extra:Partial<Event>={}){this.db.exec('BEGIN IMMEDIATE');let e:Event;try{e=this.createEvent(ownerId,type,extra);this.persistEvent(e);this.db.exec('COMMIT')}catch(error){try{this.db.exec('ROLLBACK')}catch{}throw error}this.rememberEvent(e)}
  private reconcile(j:Job):Promise<boolean>{const active=this.reconciling.get(j.id);if(active)return active;const task=this.performReconcile(j).finally(()=>this.reconciling.delete(j.id));this.reconciling.set(j.id,task);return task;}
  private async performReconcile(j:Job):Promise<boolean>{const token=randomUUID();this.db.exec('BEGIN IMMEDIATE');try{const claim=this.db.prepare('SELECT token,created_at FROM reconciliation_claims WHERE job_id=?').get(j.id) as {token:string;created_at:number}|undefined;if(claim&&Date.now()-claim.created_at<600_000){this.db.exec('ROLLBACK');for(let i=0;i<20;i++){await new Promise(r=>setTimeout(r,50));const row=this.db.prepare('SELECT payload FROM records WHERE kind=? AND id=?').get('job',j.id) as {payload:string}|undefined;if(row){const latest=JSON.parse(row.payload) as Job;if(['succeeded','failed','timed_out','cancelled','interrupted','uncertain'].includes(latest.status)){Object.assign(j,latest);return true}}const still=this.db.prepare('SELECT token FROM reconciliation_claims WHERE job_id=?').get(j.id);if(!still)break}return false}if(claim)this.db.prepare('UPDATE reconciliation_claims SET token=?,created_at=? WHERE job_id=?').run(token,Date.now(),j.id);else this.db.prepare('INSERT INTO reconciliation_claims(job_id,token,created_at) VALUES(?,?,?)').run(j.id,token,Date.now());this.db.exec('COMMIT')}catch(e){try{this.db.exec('ROLLBACK')}catch{}throw e}try{return await this.consumeReceipt(j)}finally{this.db.prepare('DELETE FROM reconciliation_claims WHERE job_id=? AND token=?').run(j.id,token)}}
  private async consumeReceipt(j:Job):Promise<boolean>{let r:any;try{r=JSON.parse(await readFile(j.runnerReceipt,'utf8'))}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT'){const recovery=await this.recoverMissingReceipt(j);if(recovery==='alive'){if(j.status==='uncertain'){j.status='running';delete j.error;j.updated=new Date().toISOString();this.saveJob(j)}return false}if(recovery==='starting')return false;await new Promise(r=>setTimeout(r,RUNNER_EXIT_SETTLE_MS));try{r=JSON.parse(await readFile(j.runnerReceipt,'utf8'))}catch{j.status=recovery==='absent'?'interrupted':'uncertain';j.error=recovery==='absent'?'Verified runner process is absent and no completion receipt exists; command outcome is uncertain.':'Runner liveness is unknown and no completion receipt exists; command outcome is uncertain.';j.updated=new Date().toISOString();this.saveJob(j);this.event(j.ownerId,j.status==='interrupted'?'job_interrupted':'job_uncertain',{jobId:j.id,status:j.status});return false}}else{j.status='uncertain';j.error='Completion receipt could not be read; command outcome is uncertain.';this.saveJob(j);return false}}
    const verdict=interpretJobReceipt(r,j.runnerProtocol);
    j.status=verdict.status;
    if(verdict.exitCode===undefined)delete j.exitCode;else j.exitCode=verdict.exitCode;
    if(verdict.descendantsContained===undefined)delete j.descendantsContained;
    else j.descendantsContained=verdict.descendantsContained;
    // A final receipt supersedes any prior cancellation-request warning.
    if(verdict.message)j.error=verdict.message;else delete j.error;
    j.runnerContainmentUncertain=j.status==='uncertain';
    let outputFailure=false;
    if(j.status!=='uncertain'){
      try{
        if(r.stdout)j.stdoutArtifact=await this.saveArtifact(j.ownerId,j.deviceId,j.executorId,Buffer.from(r.stdout,'base64'),'stdout.txt');
        else j.stdoutArtifact=await this.saveArtifact(j.ownerId,j.deviceId,j.executorId,await readFile(path.join(this.options.root,'receipts',j.id+'.out')),'stdout.txt');
      }catch{outputFailure=true}
      try{
        if(r.stderr)j.stderrArtifact=await this.saveArtifact(j.ownerId,j.deviceId,j.executorId,Buffer.from(r.stderr,'base64'),'stderr.txt');
        else j.stderrArtifact=await this.saveArtifact(j.ownerId,j.deviceId,j.executorId,await readFile(path.join(this.options.root,'receipts',j.id+'.err')),'stderr.txt');
      }catch{outputFailure=true}
      if(outputFailure)j.error='Runner finished, but output artifact retention failed; original private receipt files remain for targeted recovery.';
    }
    j.updated=new Date().toISOString();this.jobs.set(j.id,j);this.saveJob(j);
    this.event(j.ownerId,j.status==='uncertain'?'job_uncertain':'job_reconciled',{jobId:j.id,status:j.status});
    // Do not destroy the only stdout/stderr copies when artifact retention fails.
    if(j.status!=='uncertain'&&!outputFailure){
      await rm(j.runnerReceipt,{force:true});await rm(j.runnerRequest,{force:true});
      await rm(j.runnerCancel,{force:true});await rm(j.runnerMarker,{force:true});
      await rm(path.join(this.options.root,'receipts',j.id+'.out'),{force:true});
      await rm(path.join(this.options.root,'receipts',j.id+'.err'),{force:true});
      await rm(path.join(this.options.root,'receipts',j.id+'.ps1'),{force:true});
    }
    return true;}
  private async recoverMissingReceipt(j:Job):Promise<'alive'|'absent'|'unknown'|'starting'>{if(!this.options.desktopWorkerExecutable&&Date.now()-Date.parse(j.updated)<RUNNER_START_GRACE_MS)return 'starting';if(this.options.desktopWorkerExecutable&&Date.now()-Date.parse(j.updated)<RUNNER_START_GRACE_MS){try{await readFile(j.runnerMarker); }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return 'starting'}}const status=await new Promise<'alive'|'absent'|'unknown'>(resolve=>{if(!this.options.desktopWorkerExecutable){resolve('unknown');return}execFile(this.options.desktopWorkerExecutable,['--job-status',j.runnerMarker],{windowsHide:true,timeout:4000,maxBuffer:16*1024},(error,stdout)=>{if(error){resolve('unknown');return}try{const value=JSON.parse(stdout.trim());resolve(value.status==='alive'||value.status==='absent'?value.status:'unknown')}catch{resolve('unknown')}})});return status}
  private async removeArtifact(a:Artifact){this.db.exec('BEGIN IMMEDIATE');let removed=false;try{const result=this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('artifact',a.id) as {changes?:number};removed=(result.changes??0)>0;this.db.prepare('DELETE FROM artifact_expiry WHERE artifact_id=?').run(a.id);if(removed)this.db.prepare('UPDATE artifact_usage SET used_bytes=MAX(0,used_bytes-?) WHERE owner_id=?').run(a.size,a.ownerId);this.db.exec('COMMIT')}catch(e){try{this.db.exec('ROLLBACK')}catch{}throw e}if(removed)await rm(a.path,{force:true});this.artifacts.delete(a.id);}
  private async saveArtifact(ownerId:string,deviceId:string,executorId:string,data:Buffer,name:string,mimeType?:string){const expired=this.db.prepare('SELECT r.id,r.payload FROM artifact_expiry e JOIN records r ON r.kind=? AND r.id=e.artifact_id WHERE e.expires<?').all('artifact',new Date().toISOString()) as {id:string;payload:string}[];for(const row of expired){const a=JSON.parse(row.payload) as Artifact;this.artifacts.set(a.id,a);await this.removeArtifact(a)}const truncated=data.length>MAX_ARTIFACT_BYTES;if(truncated)data=data.subarray(0,MAX_ARTIFACT_BYTES);const size=data.length,token=randomUUID();this.db.exec('BEGIN IMMEDIATE');try{this.db.prepare('DELETE FROM artifact_reservations WHERE created_at<?').run(Date.now()-600_000);const row=this.db.prepare('SELECT used_bytes FROM artifact_usage WHERE owner_id=?').get(ownerId) as {used_bytes:number}|undefined;const reserved=this.db.prepare('SELECT COALESCE(SUM(size),0) AS size FROM artifact_reservations WHERE owner_id=?').get(ownerId) as {size:number};if((row?.used_bytes??0)+reserved.size+size>MAX_OWNER_BYTES)throw new Error('ARTIFACT_QUOTA');this.db.prepare('INSERT INTO artifact_reservations(token,owner_id,size,created_at) VALUES(?,?,?,?)').run(token,ownerId,size,Date.now());this.db.exec('COMMIT')}catch(e){try{this.db.exec('ROLLBACK')}catch{}throw e}
    const id=randomUUID().replace(/-/g,'');const file=path.join(this.options.root,'artifacts',id);try{await writeFile(file,data,{flag:'wx'});const now=new Date();const a:Artifact={id,ownerId,deviceId,executorId,name:name.replace(/[^A-Za-z0-9._-]/g,'_').slice(0,120),size,sha256:hash(data),created:now.toISOString(),path:file,expires:new Date(now.getTime()+RETENTION_MS).toISOString(),...(mimeType?{mimeType}:{}),...(truncated?{truncated:true}:{})};let artifactEvent:Event;this.db.exec('BEGIN IMMEDIATE');try{this.put('artifact',id,a);this.db.prepare('INSERT INTO artifact_expiry(artifact_id,owner_id,expires) VALUES(?,?,?)').run(id,ownerId,a.expires);this.db.prepare('INSERT INTO artifact_usage(owner_id,used_bytes) VALUES(?,?) ON CONFLICT(owner_id) DO UPDATE SET used_bytes=used_bytes+excluded.used_bytes').run(ownerId,size);artifactEvent=this.createEvent(ownerId,'artifact_created',{artifactId:id});this.persistEvent(artifactEvent);this.db.prepare('DELETE FROM artifact_reservations WHERE token=?').run(token);this.db.exec('COMMIT')}catch(e){try{this.db.exec('ROLLBACK')}catch{}throw e}this.artifacts.set(id,a);this.rememberEvent(artifactEvent);return id}catch(e){await rm(file,{force:true});this.db.prepare('DELETE FROM artifact_reservations WHERE token=?').run(token);throw e}}
  async storeArtifact(context:StateContext,bytes:Buffer,name:string,mimeType?:string){await this.ready;this.assertContext(context);return this.saveArtifact(context.ownerId,context.deviceId,context.executorId,bytes,name,mimeType);}
  async artifactBytes(context:StateContext,id:string){await this.ready;this.assertContext(context);const a=this.owned(this.artifacts,id,context);if(!a||Date.parse(a.expires)<Date.now())return null;const bytes=await readFile(a.path);if(hash(bytes)!==a.sha256)throw new Error('ARTIFACT_INTEGRITY');return {bytes,mimeType:a.mimeType,name:a.name,sha256:a.sha256};}
  private assertContext(c:StateContext){if(!c||typeof c.ownerId!=='string'||typeof c.deviceId!=='string'||typeof c.executorId!=='string'||c.deviceId!==this.options.deviceId)throw new Error('FORBIDDEN');}
  private owned<T extends {ownerId:string;deviceId:string;executorId:string}>(m:Map<string,T>,id:unknown,c:StateContext){const x=typeof id==='string'?m.get(id):undefined;return x&&x.ownerId===c.ownerId&&x.deviceId===c.deviceId&&x.executorId===c.executorId?x:undefined;}
  private async launch(j:Job){
    // A detached PowerShell runner keeps the accepted job alive when the MCP client disconnects.
    const receipt=path.join(this.options.root,'receipts',`${j.id}.json`), out=path.join(this.options.root,'receipts',`${j.id}.out`), err=path.join(this.options.root,'receipts',`${j.id}.err`), runner=path.join(this.options.root,'receipts',`${j.id}.ps1`);
    let child:ChildProcess;
    if(this.options.desktopWorkerExecutable){
      await writeFile(j.runnerRequest,JSON.stringify({command:j.command,cwd:j.cwd,shellExecutable:this.options.shellExecutable,timeoutSeconds:j.timeout,stdoutPath:out,stderrPath:err,receiptPath:j.runnerReceipt,cancelPath:j.runnerCancel,statusMarkerPath:j.runnerMarker,environment:this.minimalEnvironment()}),{flag:'wx'});
      child=spawn(this.options.desktopWorkerExecutable,['--run-job',j.runnerRequest],{cwd:j.cwd,env:this.minimalEnvironment(),stdio:'ignore',windowsHide:true,detached:true});
    }else{
      const commandArg=Buffer.from(j.command,'utf16le').toString('base64'), script=`$ErrorActionPreference='Continue'; $outFile=${psQuote(out)}; $errFile=${psQuote(err)}; $receipt=${psQuote(receipt)}; $code=1; $timedOut=$false; try { $p=Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand','${commandArg}') -WorkingDirectory ${psQuote(j.cwd)} -PassThru -Wait -RedirectStandardOutput $outFile -RedirectStandardError $errFile; $code=$p.ExitCode } catch { [IO.File]::WriteAllText($errFile,'Runner failed'); $code=1 }; $o='';$e='';if(Test-Path $outFile){$f=[IO.File]::OpenRead($outFile);$b=New-Object byte[]([Math]::Min($f.Length,67108864));[void]$f.Read($b,0,$b.Length);$f.Dispose();$o=[Convert]::ToBase64String($b)};if(Test-Path $errFile){$f=[IO.File]::OpenRead($errFile);$b=New-Object byte[]([Math]::Min($f.Length,67108864));[void]$f.Read($b,0,$b.Length);$f.Dispose();$e=[Convert]::ToBase64String($b)};$r=@{exitCode=$code;timedOut=$timedOut;stdout=$o;stderr=$e}|ConvertTo-Json -Compress;[IO.File]::WriteAllText($receipt+'.tmp',$r);Move-Item -Force ($receipt+'.tmp') $receipt`;
      await writeFile(runner,script,{flag:'wx'});child=spawn(this.options.shellExecutable,['-NoLogo','-NoProfile','-NonInteractive','-File',runner],{cwd:j.cwd,env:this.minimalEnvironment(),stdio:'ignore',windowsHide:true});
    }
    child.unref(); j.pid=child.pid;j.status='running';j.updated=new Date().toISOString();this.children.set(j.id,child);this.saveJob(j);this.event(j.ownerId,'job_started',{jobId:j.id,status:j.status});
    const timer=this.options.desktopWorkerExecutable?undefined:setTimeout(()=>{if(child.exitCode===null){j.status='timed_out';j.error='Timeout requested; descendant completion is uncertain.';j.updated=new Date().toISOString();this.saveJob(j);this.event(j.ownerId,'job_timeout',{jobId:j.id,status:j.status});child.kill();}},j.timeout*1000);timer?.unref();
    child.on('error',()=>{if(this.closed)return;j.status='interrupted';j.error='Runner could not be started.';j.updated=new Date().toISOString();this.saveJob(j);this.event(j.ownerId,'job_runner_error',{jobId:j.id,status:j.status})});
    child.on('close',async()=>{if(timer)clearTimeout(timer);this.children.delete(j.id);if(this.closed||j.status==='timed_out')return;try{if(!await this.reconcile(j)&&['queued','running','cancelling','uncertain'].includes(j.status)){j.status='uncertain';j.error='Runner exited without a completion receipt; command outcome is uncertain.';j.updated=new Date().toISOString();this.saveJob(j);this.event(j.ownerId,'job_uncertain',{jobId:j.id,status:j.status})}}catch{if(['queued','running','cancelling','uncertain'].includes(j.status)){j.status='uncertain';j.error='Runner exited without a completion receipt; command outcome is uncertain.';j.updated=new Date().toISOString();this.saveJob(j);this.event(j.ownerId,'job_uncertain',{jobId:j.id,status:j.status})}} });
  }
  private minimalEnvironment(){
    // The host may run under PowerShell 7 while jobs use Windows PowerShell 5.1.
    // Let the selected shell discover its own modules instead of inheriting an
    // incompatible host search path. Explicit configured environment still wins.
    const env:NodeJS.ProcessEnv={SystemRoot:process.env.SystemRoot, SystemDrive:process.env.SystemDrive, windir:process.env.windir, TEMP:process.env.TEMP,TMP:process.env.TMP, ...this.options.environment};for(const k of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY/i.test(k))delete env[k];return env;
  }
  async handle(name:string,args:unknown,context:StateContext):Promise<unknown>{await this.ready;name=name.startsWith('hostdeck_')?name.slice('hostdeck_'.length):name;const a=safe(args),c=context;this.assertContext(c);
    if(name==='submit_job'){
      const command=a.command, idem=String(a.idempotency_key??''), timeout=Number(a.timeout_seconds);
      if(typeof command!=='string'||!command||!idem||!Number.isInteger(timeout)||timeout<1||timeout>604800)throw new Error('INVALID_ARGUMENTS');
      let cwd:string,workspace:string;try{workspace=await realpath(this.options.workspace);cwd=await realpath(path.resolve(workspace,String(a.working_directory??'')))}catch{throw new Error('INVALID_ARGUMENTS')}const relative=path.relative(workspace,cwd);if(!this.options.unrestrictedFilesystem?.()&&(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative)))throw new Error('FORBIDDEN');
      const digest=createHmac('sha256',this.hmacKey).update(JSON.stringify({command,cwd,timeout,resume:'never'})).digest('hex');const key=createHmac('sha256',this.hmacKey).update(JSON.stringify([c.ownerId,c.deviceId,c.executorId,idem])).digest('hex');let j:Job|undefined,queuedEvent:Event|undefined;
      this.db.exec('BEGIN IMMEDIATE');try{const reserved=this.db.prepare('SELECT job_id FROM job_keys WHERE key=?').get(key) as {job_id:string}|undefined;if(reserved){const row=this.db.prepare('SELECT payload FROM records WHERE kind=? AND id=?').get('job',reserved.job_id) as {payload:string}|undefined;this.db.exec('ROLLBACK');if(row){j=this.jobs.get(reserved.job_id)??JSON.parse(row.payload) as Job;if(j.digest!==digest)throw new Error('IDEMPOTENCY_CONFLICT');this.jobs.set(j.id,j);return publicJob(j)}throw new Error('STATE_IDEMPOTENCY_CORRUPT')}
        const id=randomUUID().replace(/-/g,'');const base=path.join(this.options.root,'receipts',id);j={id,ownerId:c.ownerId,deviceId:c.deviceId,executorId:c.executorId,idem,digest,command,cwd,timeout,runnerProtocol:this.options.desktopWorkerExecutable?'native-job-object-v1':'legacy-powershell-v1',status:'queued',created:new Date().toISOString(),updated:new Date().toISOString(),runnerReceipt:`${base}.json`,runnerRequest:`${base}.request.json`,runnerCancel:`${base}.cancel`,runnerMarker:`${base}.live.json`};this.db.prepare('INSERT INTO job_keys(key,job_id) VALUES(?,?)').run(key,id);this.jobs.set(id,j);this.saveJob(j);queuedEvent=this.createEvent(c.ownerId,'job_queued',{jobId:id,status:j.status});this.persistEvent(queuedEvent);this.db.exec('COMMIT');
      }catch(e){try{this.db.exec('ROLLBACK')}catch{}if(j)this.jobs.delete(j.id);throw e}if(queuedEvent)this.rememberEvent(queuedEvent);if(!j)throw new Error('STATE_IDEMPOTENCY_CORRUPT');if(this.options.launchJobs!==false)await this.launch(j);return publicJob(j);
    }
    if(name==='read_job'){const j=this.owned(this.jobs,a.job_id,c);if(j&&['queued','running','cancelling','uncertain'].includes(j.status)&&!j.runnerContainmentUncertain)await this.reconcile(j);return j?publicJob(j):null}
    if(name==='list_jobs'){const rows=[...this.jobs.values()].filter(x=>x.ownerId===c.ownerId&&x.deviceId===c.deviceId&&x.executorId===c.executorId).sort((x,y)=>x.created.localeCompare(y.created));const cursorIndex=a.cursor?rows.findIndex(x=>x.id===a.cursor):-1;const start=a.cursor?(cursorIndex<0?rows.length:cursorIndex+1):0;return {jobs:rows.slice(start,start+Number(a.limit??100)).map(publicJob),next_cursor:rows.length>start+Number(a.limit??100)?rows[start+Number(a.limit??100)-1]?.id:null}}
    if(name==='cancel_job'){
      const j=this.owned(this.jobs,a.job_id,c);
      if(!j)return {cancelled:false,status:'unknown'};
      if(j.runnerContainmentUncertain)return {cancelled:false,status:'uncertain',descendants:'unknown',outcome:'uncertain'};
      // A completion receipt may race with cancellation: reconcile first.
      if(['running','cancelling','uncertain'].includes(j.status))await this.reconcile(j);
      if(j.runnerContainmentUncertain)return {cancelled:false,status:'uncertain',descendants:'unknown',outcome:'uncertain'};
      if(this.options.desktopWorkerExecutable&&['running','cancelling','uncertain'].includes(j.status)){
        if(j.status!=='cancelling'){
          await writeFile(j.runnerCancel,'cancel',{flag:'w'});
          j.status='cancelling';
          j.error='Cancellation requested; descendant outcome remains uncertain until the native receipt is reconciled.';
          j.updated=new Date().toISOString();this.saveJob(j);
          this.event(c.ownerId,'job_cancel_requested',{jobId:j.id,status:j.status});
        }
        // cancelled:true means request accepted, not confirmed descendant stop.
        return {cancelled:true,status:'cancelling',descendants:'awaiting-runner-receipt',outcome:'uncertain'};
      }
      const child=this.children.get(j.id);
      if(child&&child.exitCode===null){
        const signalSent=child.kill();
        j.status='uncertain';
        j.error='Legacy runner stop requested; descendant containment and completion remain unverified.';
        j.updated=new Date().toISOString();this.saveJob(j);
        this.event(c.ownerId,'job_cancel_requested',{jobId:j.id,status:j.status});
        return {cancelled:signalSent,status:'uncertain',descendants:'unknown',outcome:'uncertain'};
      }
      return {cancelled:false,status:j.status,descendants:j.descendantsContained===true?'contained':'unknown'};
    }
    if(name==='read_artifact'){const x=this.owned(this.artifacts,a.artifact_id,c);if(!x||Date.parse(x.expires)<Date.now())return null;const b=await readFile(x.path);if(hash(b)!==x.sha256)throw new Error('ARTIFACT_INTEGRITY');const offset=Number(a.offset??0),length=Math.min(1_048_576,Number(a.length??65536));return {artifact_id:x.id,name:x.name,size:x.size,sha256:x.sha256,truncated:x.truncated??false,offset,data_base64:b.subarray(offset,offset+length).toString('base64')}}
    if(name==='apply_artifact'){const x=this.owned(this.artifacts,a.artifact_id,c);if(!x)return null;const workspace=path.resolve(this.options.workspace),requested=String(a.path??''),dest=path.resolve(workspace,requested),rel=path.relative(workspace,dest);if(!this.options.unrestrictedFilesystem?.()&&(rel==='..'||rel.startsWith(`..${path.sep}`)||path.isAbsolute(rel)))throw new Error('FORBIDDEN');const b=await readFile(x.path);if(hash(b)!==x.sha256)throw new Error('ARTIFACT_INTEGRITY');return {destination:dest,bytes:b,mimeType:x.mimeType,sha256:x.sha256}}
    if(name==='read_events'){return this.events.filter(e=>e.ownerId===c.ownerId&&e.deviceId===c.deviceId&&e.sequence>Number(a.after??0)).sort((x,y)=>x.sequence-y.sequence).slice(0,Number(a.limit??100)).map(({ownerId,...e})=>e)}
    if(name==='device_status'){for(const j of this.jobs.values())if(j.ownerId===c.ownerId&&j.deviceId===c.deviceId&&j.executorId===c.executorId&&['queued','running','cancelling','uncertain'].includes(j.status)&&!j.runnerContainmentUncertain)await this.reconcile(j);return {device_id:this.options.deviceId,status:'ready',jobs:[...this.jobs.values()].filter(j=>j.ownerId===c.ownerId&&j.deviceId===c.deviceId&&j.executorId===c.executorId).length,storage:'local'}}
    if(name==='diagnostics'){
       const jobs=a.include_jobs===true?[...this.jobs.values()]
         .filter(j=>j.ownerId===c.ownerId&&j.deviceId===c.deviceId&&j.executorId===c.executorId)
         .map(j=>({job_id:j.id,status:j.status,created_at:j.created,updated_at:j.updated})):undefined;
       // Paths originate exclusively from this loaded module, the running Node
       // executable and trusted internal StateOptions. Request args supply no paths.
       // Only seven fixed release components plus manifest.json may be inspected.
       let provenance;
       try {
         provenance=await observeDiagnosticsProvenance({
           moduleFile:fileURLToPath(import.meta.url),
           nodeExecutable:process.execPath,
           nativeExecutable:this.options.desktopWorkerExecutable,
         });
       } catch {
         // A provenance reader failure must not break ordinary owner diagnostics.
         // Never expose exception messages, paths or environment data.
         provenance=unavailableDiagnosticsProvenance();
       }
       const data=Buffer.from(JSON.stringify({
         device_id:this.options.deviceId,generated_at:new Date().toISOString(),
         state:'ready',provenance,...(jobs?{jobs}:{}),
       },null,2));
       const id=await this.saveArtifact(c.ownerId,c.deviceId,c.executorId,data,'diagnostics.json');
       return {artifact_id:id,sha256:this.artifacts.get(id)!.sha256,size:data.length};
     }
    throw new Error('UNKNOWN_OPERATION');
  }
}
