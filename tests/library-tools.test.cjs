const {test,before,after} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {chromium} = require("playwright");

const web = file => path.resolve(__dirname,"../web",file);
let browser;
before(async()=>{
  browser = await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL || (process.platform==="win32" ? "msedge" : "chromium")});
});
after(async()=>{ await browser?.close(); });

async function setup(t,width=780,height=550) {
  const page = await browser.newPage({offline:true,viewport:{width,height}});
  t.after(()=>page.close());
  page.setDefaultTimeout(4000);
  const css = fs.readFileSync(web("viewer.html"),"utf8").match(/<style>([\s\S]+?)<\/style>/)[1];
  await page.setContent('<!doctype html><html lang="zh-CN"><body class="desktop-app"></body></html>');
  await page.addStyleTag({content:css});
  for (const file of ["desktop.css","library-tools.css"]) await page.addStyleTag({path:web(file)});
  await page.addScriptTag({path:web("library-tools.js")});
  await page.evaluate(()=>{
    const data = window.fixture = {
      rows:[
        {id:"root",source:"codex",project:"优化",title:"GEMM <img src=x onerror=alert(1)>",updated:500000},
        {id:"child",source:"codex",project:"优化",title:"子代理",taskParent:"root",updated:400000},
        {id:"other",source:"dsh",project:"另一个项目",title:"其他会话",updated:100000}
      ],
      trash:[],calls:[],accept:true,saved:true,release:{tag:"v1.10.0",body:"<script>window.ran=true</script>\n修复"}
    };
    window.tools = window.initLibraryTools({
      rows:()=>data.rows,project:row=>row.customProject || row.project,title:row=>row.title,
      source:()=>({id:"child",title:"子代理"}),task:({allCopies})=>allCopies ? [
        {id:"root",title:"主任务 / 测试"},{id:"child"},{id:"child",slot:"embedded"}
      ] : [],
      version:"1.1.0", flush:async()=>data.saved,
      track:job=>job,changed:async ids=>data.calls.push(["changed",ids]),
      confirm:async text=>{ data.calls.push(["confirm",text]);return data.accept; },
      error:text=>data.calls.push(["error",text]),notice:text=>data.calls.push(["notice",text]),
      redact:()=>data.calls.push(["redact"]),updateSources:async ids=>{data.calls.push(["sync",ids]);return "来源已检查";},
      async operation(op,fields={}) {
        data.calls.push([op,fields]);
        if (op==="trash") return data.trash;
        const has = row=>fields.ids.includes(row.id);
        if (op==="bulkProject") for (const row of data.rows.filter(has)) row.customProject = fields.project;
        if (op==="bulkPin") for (const row of data.rows.filter(has)) row.pinned = fields.pinned;
        if (op==="recycle") {
          data.trash.push(...data.rows.filter(has).map(row=>({...row,deletedAt:Date.now(),revision:7})));
          data.rows = data.rows.filter(row=>!has(row));
        }
        if (op==="restore") data.rows.push(...data.trash.filter(has));
        if (op==="restore" || op==="purge") data.trash = data.trash.filter(row=>!has(row));
        return true;
      },
      async invoke(command,args) {
        data.calls.push([command,args]);
        if (command==="library_export") return {count:3,logs:5,bytes:2000000};
        if (command==="library_import") return {ids:["added"],added:1,trash:0,conflicts:1,skipped:1};
        if (command==="check_release") {
          if (!data.release) throw Error("网络不可用");
          return data.release;
        }
        throw Error("Unexpected command "+command);
      }
    });
  });
  return page;
}
const open = (page,section) => page.evaluate(next=>tools.open(next),section);
const calls = (page,name) => page.evaluate(name=>fixture.calls.filter(call=>call[0]===name).map(call=>call[1]),name);

test("bulk selection spans filters, updates projects, pin and recycle without losing hidden selections",async t=>{
  const page = await setup(t);
  await open(page,"manage");
  assert.equal(await page.locator("#lt-rows img").count(),0);
  await page.locator("#lt-query").fill("GEMM");
  await page.locator("#lt-all").check();
  await page.locator("#lt-query").fill("子代理");
  assert.match(await page.locator("#lt-selected").innerText(),/筛选外 1/);
  await page.locator("#lt-all").check();
  await page.locator("#lt-project").click();
  await page.locator("#lt-project-name").fill("论文");
  await page.locator("#lt-project-save").click();
  assert.deepEqual(await calls(page,"bulkProject"),[{ids:["root","child"],project:"论文"}]);
  await page.locator("#lt-query").fill("");
  await page.locator("#lt-project-filter").selectOption("论文");
  await page.locator("#lt-all").check();
  await page.locator("#lt-pin").click();
  assert.deepEqual(await calls(page,"bulkPin"),[{ids:["root","child"],pinned:true}]);
  await page.locator("#lt-all").check();
  await page.locator("#lt-unpin").click();
  assert.equal((await calls(page,"bulkPin"))[1].pinned,false);
  await page.locator("#lt-all").check();
  await page.locator("#lt-sync").click();
  assert.match(await page.locator("#lt-status").textContent(),/来源已检查/);
  await page.locator("#lt-all").check();
  await page.evaluate(()=>fixture.accept=false);
  await page.locator("#lt-recycle").click();
  assert.deepEqual(await calls(page,"recycle"),[]);
  await page.evaluate(()=>fixture.accept=true);
  await page.locator("#lt-recycle").click();
  assert.deepEqual(await calls(page,"recycle"),[{ids:["root","child"]}]);
  await page.locator('[data-section="trash"]').click();
  await page.locator('#lt-rows input[value="child"]').check();
  await page.locator("#lt-restore").click();
  await page.evaluate(()=>fixture.accept=false);
  await page.locator("#lt-empty-trash").click();
  assert.deepEqual(await calls(page,"purge"),[]);
  await page.evaluate(()=>fixture.accept=true);
  await page.locator("#lt-empty-trash").click();
  assert.deepEqual(await calls(page,"restore"),[{ids:["child"],expected:[{id:"child",revision:7}]}]);
  assert.deepEqual(await calls(page,"purge"),[{ids:["root"],expected:[{id:"root",revision:7}]}]);
  assert.deepEqual((await calls(page,"changed")).slice(-3),[["root","child"],["child"],["root"]]);
  assert.equal(await page.locator("#lt-rows").textContent(),"回收站为空");
});

test("portable exports deduplicate slots, distinguish full backups, flush first and handle cancelled imports",async t=>{
  const page = await setup(t);
  await open(page,"backup");
  await page.evaluate(()=>fixture.saved=false);
  await page.locator("#lt-backup-save").click();
  assert.deepEqual(await calls(page,"library_export"),[]);
  assert.match(await page.locator("#lt-status").innerText(),/未能保存/);
  await page.evaluate(()=>fixture.saved=true);
  await page.locator("#lt-backup-save").click();
  await page.locator("#lt-task-save").click();
  const [backup,task] = await calls(page,"library_export");
  assert.equal(backup.ids,null);
  assert.deepEqual(task.ids,["root","child"]);
  assert.match(task.name,/\.tjd$/);
  assert.doesNotMatch(task.name,/[\\/:*?"<>|]/);
  await page.evaluate(()=>fixture.accept=false);
  await page.locator("#lt-import").click();
  assert.deepEqual(await calls(page,"library_import"),[]);
  await page.evaluate(()=>fixture.accept=true);
  await page.locator("#lt-import").click();
  assert.deepEqual(await calls(page,"library_import"),[{}]);
  assert.deepEqual(await calls(page,"changed"),[["added"]]);
  assert.match(await page.locator("#lt-status").textContent(),/冲突副本 1 条，跳过重复 1 条/);
  await page.locator("#lt-close").click();
  await page.evaluate(()=>tools.exportTask());
  assert.match((await calls(page,"notice"))[0],/已导出任务/);
  await open(page,"backup");
  await page.evaluate(()=>tools.redact());
  assert.equal(await page.locator("#library-tools").isVisible(),false);
  assert.equal((await calls(page,"redact")).length,1);
});

test("release checks require explicit action, compare numeric versions and render release notes as text",async t=>{
  const page = await setup(t);
  await open(page,"updates");
  assert.deepEqual(await calls(page,"check_release"),[]);
  await page.locator("#lt-check").click();
  assert.deepEqual(await calls(page,"check_release"),[{}]);
  assert.match(await page.locator("#lt-latest").textContent(),/发现新版本 v1\.10\.0/);
  assert.equal(await page.locator("#lt-release script").count(),0);
  assert.match(await page.locator("#lt-changelog").innerText(),/<script>/);
  await page.evaluate(()=>{fixture.release.tag="v1.1.0";return tools.checkUpdates();});
  assert.match(await page.locator("#lt-latest").innerText(),/已是最新/);
  await page.evaluate(()=>{fixture.release.tag="0.9.1";return tools.checkUpdates();});
  assert.match(await page.locator("#lt-latest").innerText(),/本机版本高于/);
  await page.evaluate(()=>{fixture.release=null;return tools.checkUpdates();});
  assert.match(await page.locator("#lt-status").innerText(),/网络不可用/);
  assert.equal(await page.locator("#lt-release").isVisible(),false);
});

test("smallest desktop layout and large libraries keep controls reachable and select all matches",async t=>{
  const page = await setup(t);
  await page.evaluate(()=>{
    document.documentElement.dataset.theme="dark";
    for (let i=0;i<200;i++) fixture.rows.push({id:"id"+i,title:"标题".repeat(120),project:"测试项目".repeat(20),source:"pi"});
  });
  await open(page,"manage");
  assert.equal(await page.locator("#lt-rows input").count(),100);
  await page.locator("#lt-all").check();
  assert.match(await page.locator("#lt-selected").innerText(),/203 条/);
  await page.locator(".lt-more").click();
  assert.equal(await page.locator("#lt-rows input:checked").count(),200);
  await page.locator("#lt-project").click();
  for (const section of [null,"backup","trash","updates"]) {
    if (section) await open(page,section);
    assert.deepEqual(await page.evaluate(()=>{
      const dialog=document.getElementById("library-tools");
      return [...dialog.querySelectorAll("button,input,select")].filter(node=>{
        if (!node.getClientRects().length || node.closest("#lt-rows,.lt-scroll")) return false;
        const r=node.getBoundingClientRect(), parent=dialog.getBoundingClientRect();
        return r.top<parent.top || r.bottom>parent.bottom || r.left<parent.left || r.right>parent.right;
      }).map(node=>node.id);
    }),[]);
  }
});
