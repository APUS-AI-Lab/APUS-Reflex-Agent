// 只接收专用测试邀请。凭据通过标准输入传入，不记录网址或页面正文。
const {chromium} = require('playwright-core');
const {readFileSync,existsSync} = require('node:fs');
const assert = require('node:assert/strict');
const {join} = require('node:path');
const invite = readFileSync(0,'utf8').trim();
const base = new URL(invite).origin;
const dir = process.argv[2];
process.umask(0o077);
(async()=>{
  const b = await chromium.launch({executablePath:'/usr/bin/chromium'});
  try {
    const users=[];
    for(const i of [0,1,2]) {
      const state=join(dir,`test-${i}.json`);
      const c=await b.newContext({locale:'zh-CN',storageState:existsSync(state)?state:undefined});
      const p=await c.newPage();
      p.setDefaultTimeout(30000);
      const r=await p.goto(invite,{waitUntil:'domcontentloaded'});
      console.log('visit',i,r.status());assert.equal(r.status(),200);
      await c.storageState({path:state});
      if(await p.locator('#claim').isVisible()) await p.locator('#claim').click();
      if(i===2){await p.getByText('邀请名额已用完。').waitFor();console.log('full: denied');await c.close();continue;}
      await p.locator('#enter').waitFor();const personal=p.url();assert.match(personal,/\/u\/[0-9a-f]{32}$/);
      await c.storageState({path:state});users.push({p,c,personal});
      await p.goto(invite);await p.locator('#enter').waitFor();assert.equal(p.url(),personal);
    }
    assert.notEqual(users[0].personal,users[1].personal);
    for(const [i,{c,p,personal}] of users.entries()){
      const denied=await c.request.get(users[1-i].personal);assert.equal(denied.status(),403);
      const stranger=await b.newContext();
      assert.equal((await stranger.request.get(personal)).status(),403);
      for(const route of ['/api/remote.mux','/api/session/list']) assert.equal((await stranger.request.get(base+route)).status(),401);
      await stranger.close();console.log('cross-space denied',i);
      if(process.argv.includes('claim-only'))continue;
      let rx=0,tx=0;
      p.on('websocket',s=>{s.once('framereceived',()=>rx++);s.once('framesent',()=>tx++)});
      p.on('response',r=>{const path=new URL(r.url()).pathname;if(r.status()>=400&&!path.startsWith('/api/terminalbench'))console.log('status',r.status(),path.split('/').slice(0,3).join('/').slice(0,45))});
      p.on('pageerror',e=>console.log('page error',e.name));
      await p.locator('#enter').click({timeout:85000});
      if(await p.getByText('继续',{exact:true}).first().isVisible()) await p.getByText('继续',{exact:true}).first().click();
      await p.locator('[contenteditable=true]:visible').first().waitFor({timeout:40000});
      assert.ok(rx>0&&tx>0);assert.equal(p.url().split('?')[0],base+'/');
      console.log('APUS ready',i,rx,tx);
      if(await p.getByText('继续',{exact:true}).first().isVisible()) await p.getByText('继续',{exact:true}).first().click();
      const label='verification-only-A';
      if(i===0&&!await p.getByText(label,{exact:true}).first().isVisible()){
        const click=async name=>p.getByRole('button',{name,exact:true}).first().click();
        await click('添加工作区');await click('新建文件夹');
        await p.locator('input:visible').last().fill(label);await click('创建');
        await p.getByText(label,{exact:true}).first().waitFor();await click('打开');
        await p.getByRole('button',{name:'添加工作区',exact:true}).waitFor();
      }
      if(i===0)await p.getByText(label,{exact:true}).first().waitFor();
      else assert.equal(await p.getByText(label,{exact:true}).count(),0);
      console.log('workspace marker',i,await p.getByText(label,{exact:true}).count());
    }
  }finally{await b.close()}
})().catch(e=>{console.error(e.name,e.stack.split('\n').filter(l=>l.includes('verify.cjs')).map(l=>l.split('verify.cjs').at(-1)).slice(0,2));process.exitCode=1});
