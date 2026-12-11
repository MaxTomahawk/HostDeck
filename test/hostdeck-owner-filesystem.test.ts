import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AsyncLocalStorage} from 'node:async_hooks';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import {UserRuntime} from '../src/hostdeck/user-runtime.js';
import {FileAdapter} from '../src/hostdeck/files.js';
import {DocumentAdapter} from '../src/hostdeck/documents.js';
import {SafeCommitter} from '../src/hostdeck/commit.js';
import {StateServices} from '../src/hostdeck/state/index.js';

const context={ownerId:'owner',deviceId:'device',executorId:'executor'};
async function fixture(t:any){
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'hostdeck-owner-fs-')));
 const workspace=path.join(root,'workspace'),external=path.join(root,'external');
 await fs.mkdir(workspace);await fs.mkdir(external);
 t.after(async()=>{
  assert.equal(path.dirname(root),await fs.realpath(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('hostdeck-owner-fs-'));
  await fs.rm(root,{recursive:true,force:true});
 });
 const owners=new AsyncLocalStorage<string>();let enabled=true;
 const unrestrictedFilesystem=()=>enabled&&owners.getStore()===context.ownerId;
 return {root,workspace,external,unrestrictedFilesystem,
  owner:<T>(fn:()=>Promise<T>)=>owners.run('owner',fn),
  other:<T>(fn:()=>Promise<T>)=>owners.run('other',fn),revoke:()=>{enabled=false;}};
}

test('owner can read, write and edit outside workspace; other owners and revocation retain confinement',async t=>{
 const f=await fixture(t);const target=path.join(f.external,'unicode.txt');
 const runtime=await UserRuntime.create({deviceId:'device',workspace:f.workspace,
  environment:{},shells:{},authorize:async()=>true,unrestrictedFilesystem:f.unrestrictedFilesystem});
 t.after(()=>runtime.dispose());
 const call=(name:string,args:any)=>runtime.invoke('hostdeck_'+name,{device_id:'device',...args},context);
 await f.owner(async()=>{
  await call('write_file',{path:target,content:'owner café 中文',mode:'rewrite'});
  assert.equal((await call('read_file',{path:target})).content,'owner café 中文');
  await call('edit_text',{path:target,old_text:'owner',new_text:'updated',expected_replacements:1});
  assert.equal((await call('read_file',{path:target})).content,'updated café 中文');
  assert.equal((await call('file_info',{path:target})).type,'file');
 });
 await assert.rejects(f.other(()=>call('read_file',{path:target})),/PATH_DENIED/);
 f.revoke();await assert.rejects(f.owner(()=>call('write_file',{path:target,content:'denied'})),/PATH_DENIED/);
 assert.equal(await fs.readFile(target,'utf8'),'updated café 中文');
});

test('owner directory, search and file lifecycle work at explicit external paths',async t=>{
 const f=await fixture(t);const file=path.join(f.external,'owned-needle.txt');await fs.writeFile(file,'synthetic');
 await fs.writeFile(path.join(f.external,'.instructions'),'synthetic hidden instructions');
 const adapter=await FileAdapter.create({workspace:f.workspace,reauthorize:async()=>{},unrestrictedFilesystem:f.unrestrictedFilesystem});
 const call=(name:string,args:any)=>adapter.handle('hostdeck_'+name,{device_id:'device',...args},context) as Promise<any>;
 await f.owner(async()=>{
  const listing=await call('list_directory',{path:f.external,depth:1,limit:10});
  assert.ok(listing.entries.some((x:any)=>x.path===file));
  assert.ok(listing.entries.some((x:any)=>x.name==='.instructions'));
  const started=await call('search_files',{path:f.external,pattern:'owned-needle',provider:'direct',timeout_ms:5000});
  let page:any;
  for(let n=0;n<100;n++){page=await call('search_results',{search_id:started.search_id,offset:0,limit:10});if(page.complete)break;await new Promise(r=>setTimeout(r,10));}
  assert.ok(page.items.some((x:any)=>x.path===file));
  const dir=path.join(f.external,'new');await call('create_directory',{path:dir});
  const moved=path.join(dir,'moved.txt');await call('move_file',{source:file,destination:moved});
  assert.equal(await fs.readFile(moved,'utf8'),'synthetic');
  await call('delete_path',{path:moved,recursive:false,recycle:false});
  await call('delete_path',{path:dir,recursive:false,recycle:false});
 });
 await assert.rejects(f.other(()=>call('list_directory',{path:f.external})),/OUTSIDE_WORKSPACE/);
});

test('documents and atomic artifact commits use the same owner filesystem scope',async t=>{
 const f=await fixture(t),sheet=path.join(f.external,'source.xlsx');
 const book=new ExcelJS.Workbook();book.addWorksheet('Synthetic').getCell('A1').value='external evidence';await book.xlsx.writeFile(sheet);
 const documents=await DocumentAdapter.create({workspace:f.workspace,unrestrictedFilesystem:f.unrestrictedFilesystem});
 const committer=await SafeCommitter.create({workspace:f.workspace,reauthorize:async()=>{},unrestrictedFilesystem:f.unrestrictedFilesystem});
 await f.owner(async()=>{
  assert.ok(await documents.handle('hostdeck_read_document',{path:sheet}));
  const target=path.join(f.external,'artifact.txt');
  const result=await committer.commit('hostdeck_apply_artifact',{path:target},{destination:target,bytes:Buffer.from('owned artifact')},{overwrite:false});
  assert.equal(result.written,true);assert.equal(await fs.readFile(target,'utf8'),'owned artifact');
 });
 await assert.rejects(f.other(()=>documents.handle('hostdeck_read_document',{path:sheet})),/OUTSIDE_WORKSPACE/);
});

test('durable jobs accept external working directories only for the configured owner',async t=>{
 const f=await fixture(t);
 const state=StateServices.create({root:path.join(f.root,'state'),deviceId:'device',workspace:f.workspace,
  shellExecutable:'powershell.exe',environment:{},launchJobs:false,unrestrictedFilesystem:f.unrestrictedFilesystem});
 try{
 const args={device_id:'device',command:'Write-Output synthetic',working_directory:f.external,timeout_seconds:10,resume:'never'};
 const result:any=await f.owner(()=>state.handle('hostdeck_submit_job',{...args,idempotency_key:'owner-external-cwd'},context));
 assert.ok(result.job_id);
 await f.owner(async()=>{
  const id=await state.storeArtifact(context,Buffer.from('external artifact'),'synthetic.txt');
  const staged:any=await state.handle('hostdeck_apply_artifact',{artifact_id:id,path:path.join(f.external,'artifact.txt')},context);
  assert.equal(staged.destination,path.join(f.external,'artifact.txt'));
  assert.equal(staged.bytes.toString(),'external artifact');
 });
 await assert.rejects(f.other(()=>state.handle('hostdeck_submit_job',{...args,idempotency_key:'other-external-cwd'},context)),/FORBIDDEN/);
 }finally{await state.close();}
});


test('Everything receives absolute scope for owner searches outside the default workspace',async t=>{
 const f=await fixture(t);const target=path.join(f.external,'vendor-needle.txt');await fs.writeFile(target,'synthetic');
 let queried=false;
 const adapter=await FileAdapter.create({workspace:f.workspace,reauthorize:async()=>{},unrestrictedFilesystem:f.unrestrictedFilesystem,
  everything:{sessionId:1,status:async()=>({}),query:async(root:any,_timeout:any,_signal:any,options:any)=>{
   assert.equal(root,f.external);assert.equal(options.nameScope,'absolute');queried=true;
   return {paths:[target],truncated:false,version:'1.5',instance:'',session_id:1,runtime_id:'synthetic'};
  }} as any});
 const c={...context,sessionId:1,sessionIds:[1]};
 await f.owner(async()=>{
  const job:any=await adapter.handle('hostdeck_search_files',{device_id:'device',path:f.external,pattern:'vendor-needle',provider:'everything'},c);
  let page:any;for(let n=0;n<100;n++){page=await adapter.handle('hostdeck_search_results',{device_id:'device',search_id:job.search_id,offset:0,limit:10},c);if(page.complete)break;await new Promise(r=>setTimeout(r,10));}
  assert.equal(queried,true);assert.ok(page.items.some((x:any)=>x.path===target));
 });
});
