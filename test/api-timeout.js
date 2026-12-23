// Tizen 3.0 has no AbortController: a server that never answers must still
// end in an error instead of a screen that waits forever.
const assert=require('node:assert/strict'), vm=require('vm'), fs=require('fs');
let fire=null, cleared=0, reply=null;
const win={console,Promise,fetch:()=>reply||new Promise(()=>{}),setTimeout:fn=>{fire=fn;return 1;},clearTimeout(){cleared++;}};
win.window=win;vm.runInNewContext(fs.readFileSync('js/api.js','utf8'),win);
win.Api.configure({serverUrl:'http://x',token:'t',userId:'u'});
(async()=>{
    for(const call of [()=>win.Api.currentUser(),()=>win.Api.publicInfo('http://x')]){
        const pending=call();fire();
        await assert.rejects(pending,/did not respond/);
    }
    reply=Promise.resolve({ok:true,status:200,text:()=>Promise.resolve('{"Name":"a"}')});
    assert.equal((await win.Api.currentUser()).Name,'a');assert(cleared>0);
    reply=Promise.resolve({ok:false,status:500,text:()=>Promise.resolve('{"Message":"no"}')});
    await assert.rejects(win.Api.currentUser(),e=>e.status===500&&e.message==='no');
    // Where AbortController exists, giving up must also end the request itself,
    // so a Seerr request sent again does not overlap the first one.
    let signal=null;
    win.AbortController=AbortController;
    win.fetch=(url,options)=>{signal=options.signal;return new Promise(()=>{});};
    win.Store={pref:(key,fallback)=>({seerrUrl:'http://s',seerrKey:'k'})[key]||fallback};
    vm.runInNewContext(fs.readFileSync('js/seerr.js','utf8'),win);
    for(const call of [()=>win.Api.currentUser(),()=>win.Api.publicInfo('http://x'),
        ()=>win.Seerr.request({mediaType:'movie',mediaId:1})]){
        signal=null;
        const pending=call();assert(signal&&!signal.aborted);fire();
        await assert.rejects(pending,/did not respond/);assert(signal.aborted);
    }
    console.log('PASS requests time out, and are aborted where AbortController exists');
})();
