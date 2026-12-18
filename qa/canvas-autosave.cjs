const { chromium } = require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES ? process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES + '/playwright' : 'playwright');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');

function fixture({mode,source,css}) {
  const exits=mode==='iframe-focus-exit';
  const restore=mode==='iframe-focus-refresh'||exits;
  const nested=mode==='iframe-nested'||restore, framed=mode.startsWith('iframe-'), pasted=framed&&!nested;
  const root=document.querySelector('#card');
  const shell=root.querySelector('#source');
  let doc=document, owner=window;
  if(framed){
    shell.className='canvas-node-content markdown-embed';
    const frame=document.createElement('iframe');
    frame.id='card-editor-frame';frame.style='width:100%;height:440px;border:0';shell.append(frame);
    doc=frame.contentDocument; owner=frame.contentWindow;
    doc.body.innerHTML='<div id="cmhost"></div><div id="table"></div>';
    const style=doc.createElement('style');style.textContent=css;doc.head.append(style);
  }
  const proto=owner.HTMLElement.prototype;
  proto.addClass = function(cls){this.classList.add(cls);};
  proto.empty = function(){this.replaceChildren();};
  proto.createEl = function(tag, opt={}){
    const x=this.ownerDocument.createElement(tag);
    if(opt.cls)x.className=opt.cls;if(opt.text)x.textContent=opt.text;
    for(const [k,v] of Object.entries(opt.attr||{}))x.setAttribute(k,v);
    this.append(x);return x;
  };
  proto.createDiv=function(opt){return this.createEl('div',opt);};
  const card=root, host=doc.querySelector('#table');
  const slash='/real table';
  const above=nested?Array.from({length:6},(_,i)=>'\t'.repeat(i)+'- Parent '+i).join('\n'):'Card text above';
  const below=nested?['\t'.repeat(7)+'- Child after table','\t'.repeat(6)+'- Same-level bullet','\t- Outer bullet','- Top-level bullet'].join('\n'):'Card text below';
  const target=nested?'\t'.repeat(6)+'- '+slash:slash;
  const supplied=['- Sample table','','### Sign test','','```realtable','id: rt-fixture-pasted-table','widths: 220, 220, 75, 135','heights: 0, 0, 0, 0','| (x − x̄) First deviation | (y − ȳ) Second deviation | Sign | Result |','| Above (+) | Above (+) | +ve | Together |','| Below (−) | Below (−) | +ve | Together |','| Above (+) | Below (−) | −ve | Opposite |','```'].join('\n');
  const code=new window.CM.EditorView({doc:above+'\n'+(pasted?'':target)+'\n'+below,parent:framed?doc.querySelector('#cmhost'):shell,root:doc});
  const pos=(o)=>{const l=code.state.doc.lineAt(o);return {line:l.number-1,ch:o-l.from};};
  const off=(p)=>code.state.doc.line(p.line+1).from+p.ch;
  let usedTransaction=false;
  const editor={getValue:()=>code.state.doc.toString(),lastLine:()=>code.state.doc.lines-1,getLine:l=>code.state.doc.line(l+1).text,getCursor:()=>pos(code.state.selection.main.head),setCursor:p=>code.dispatch({selection:{anchor:off(p)}}),transaction({changes:[change],selection}){
    const from=off(change.from),to=off(change.to);
    const old=code.state.doc.toString();
    const next=old.slice(0,from)+change.text+old.slice(to);
    const lines=next.split('\n');
    const {line,ch}=selection.from;
    if(nested&&!lines[line].includes('Child after table')) throw Error('Caret must not enter the table fence');
    const anchor=lines.slice(0,line).reduce((sum,value)=>sum+value.length+1,ch);
    code.dispatch({changes:{from,to,insert:change.text},selection:{anchor}});
    usedTransaction=true;
  },replaceRange(insert,a,b=a){
    const focusedCell=doc.activeElement?.matches('.real-table-cell') && doc.hasFocus();
    code.dispatch({changes:{from:off(a),to:off(b),insert}});
    if(restore && child) {
      // Host reclaims focus and recreates its rendered code block on every write.
      if(focusedCell) code.focus();
      render();
    }
  }};
  let nativeText='',savedText='',saves=0,lastWriteAt=0,notices=[],child;
  const node={id:'first',type:'text',isEditing:true,nodeEl:card,getData(){return {id:this.id,type:'text',text:nativeText,color:'4'};},setData(data){if(data.color!=='4')throw Error('lost card metadata');nativeText=data.text;if(exits)render();},};
  if(framed){
    node.contentEl=shell; node.child={node,containerEl:shell,getMode:()=>node.isEditing?'source':'preview',get editor(){return node.isEditing?editor:null;}};
  }
  const neighbor={id:'other',type:'text',nodeEl:document.querySelector('#neighbor'),getData:()=>({id:'other',type:'text',text:'Untouched neighboring card'}),setData(){throw Error('wrong card');}};
  const canvas={nodes:new Map([['first',node],['other',neighbor]]),requestSave(){saves++;savedText=nativeText;lastWriteAt=performance.now();}};
  const canvasView={canvas,file:{path:'Quant.canvas',extension:'canvas'},contentEl:document.querySelector('#canvas')};
  const vault={getAbstractFileByPath(){throw Error('Canvas must never fall through to vault');},process(){throw Error('Canvas JSON must not be overwritten');}};
  const app={workspace:{getLeavesOfType:t=>t==='canvas'?[{view:canvasView}]:[],getActiveViewOfType:()=>null},vault};
  class Plugin{
    constructor(){this.app=app;}
    loadData(){return {};}
    registerMarkdownCodeBlockProcessor(lang,fn){this.processor=fn;}
    registerEditorSuggest(s){this.suggest=s;}
    addSettingTab(){} addCommand(){}
    registerDomEvent(obj,ev,fn,useCapture){obj.addEventListener(ev,fn,useCapture);}
  }
  class MarkdownRenderChild{
    constructor(el){this.containerEl=el;}
    registerDomEvent(obj,ev,fn,useCapture){obj.addEventListener(ev,fn,useCapture);}
  }
  const api={Plugin,PluginSettingTab:class{},MarkdownRenderChild,EditorSuggest:class{close(){}},Notice:class{constructor(msg){notices.push(String(msg));}},MarkdownRenderer:{render(_app,text,el){el.textContent=text;}}};
  const loaded={exports:{}};
  new Function('require','module',source)((key)=>key==='@codemirror/view'?window.CM:api,loaded);
  const plugin=new loaded.exports();
  const bodyOf=(v)=>{
    if(!nested) return v.match(/\x60\x60\x60realtable\s*\n([\s\S]*?)\n\x60\x60\x60/)[1];
    const tokens=window.markdownit().parse(v,{});
    const fences=tokens.filter(t=>t.type==='fence'&&t.info==='realtable');
    if(fences.length!==1 || fences[0].level!==14 || tokens.some(t=>t.type==='code_block')) throw Error('Table did not render in the seventh list item');
    for(const bullet of ['Child after table','Same-level bullet','Outer bullet','Top-level bullet']){
      if(!tokens.some(t=>t.type==='inline'&&t.content===bullet)) throw Error('Table swallowed '+bullet);
    }
    return fences[0].content;
  };
  const read=()=>node.isEditing?editor.getValue():nativeText;
  function render() {
    child?.onunload();host.replaceChildren();
    plugin.processor(bodyOf(read()),host,{sourcePath:(mode.startsWith('native-')||framed)?'':'Quant.canvas',addChild(c){child=c;c.onload();}});
  }
  window.rt= {
    async boot(){
      await plugin.onload();
      if(pasted){
        code.focus();
        editor.setCursor({line:1,ch:0});
        editor.replaceRange(supplied,{line:1,ch:0});
      } else {
        code.focus();editor.setCursor({line:above.split('\n').length,ch:target.length});
        const info=plugin.suggest.onTrigger(editor.getCursor(),editor);
        if(!info)throw Error('slash suggestion did not trigger');
        plugin.suggest.context={...info,editor};plugin.suggest.selectSuggestion();
        if(!editor.getValue().includes('\x60\x60\x60realtable'))throw Error('slash insertion did not create realtable');
        if(!usedTransaction)throw Error('slash insertion must update source and caret in one transaction');
      }
      nativeText=savedText=editor.getValue();
      if(mode.startsWith('native-')){
        node.isEditing=false;code.destroy();delete node.nodeEl;card.removeAttribute('data-node-id');
      }
      if(mode==='iframe-preview'){
        node.isEditing=false;code.destroy();
      }
      render();
    },
    read, saved:()=>savedText, saves:()=>saves, notices:()=>notices, render, above, below,
    hostExit(){if(exits&&node.isEditing){rt.endEditing();render();}},
    isEditing:()=>node.isEditing,
    endEditing(){nativeText=editor.getValue();node.isEditing=false;code.destroy();canvas.requestSave();},
    externalEdit(){nativeText=nativeText.replace('first','EXTERNAL');},
    unload(){card.remove();child.onunload();},
    lastWriteAt:()=>lastWriteAt
  };
}

(async()=>{
 const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']});
 const source=readFileSync(process.env.RT_SOURCE||path.join(__dirname,'../main.js'),'utf8');
 const css=readFileSync(path.join(__dirname,'../styles.css'),'utf8');
 const cm=readFileSync(process.env.RT_CM_BUNDLE,'utf8');
 try{
   for(const mode of (process.env.RT_MODES||'active-editor,native-unmapped,native-conflict,iframe-editor,iframe-preview'+(process.env.RT_MD_BUNDLE?',iframe-nested,iframe-focus-refresh,iframe-focus-exit':'')).split(',')){
     const p=await b.newPage({viewport:{width:760,height:680}});
     p.setDefaultTimeout(5000);
     const errors=[];p.on('pageerror',e=>errors.push(e.message));
     await p.setContent('<button id="out">Outside table</button><main id="canvas"><article class="canvas-node" id="card" data-node-id="first"><div id="source"></div><div id="table"></div></article><article id="neighbor" class="canvas-node" data-node-id="other"></article></main>');
     await p.addStyleTag({content:css});await p.addScriptTag({content:cm});
     if(['iframe-nested','iframe-focus-refresh','iframe-focus-exit'].includes(mode)) await p.addScriptTag({path:process.env.RT_MD_BUNDLE});
     await p.evaluate(fixture,{mode,source,css});await p.evaluate(()=>rt.boot());
     if(mode==='iframe-focus-refresh'||mode==='iframe-focus-exit'){
       const cell=p.frameLocator('#card-editor-frame').locator('.real-table-cell').first();
       const overlay=p.locator('.real-table-canvas-input');
       if(await overlay.count()) await p.keyboard.press('Escape');
       await cell.click();await p.keyboard.type('a');
       const firstInput=await overlay.elementHandle();
       await p.evaluate(()=>rt.hostExit());
       await p.waitForFunction(()=>rt.read().includes('| a |'));
       assert(await firstInput.evaluate(el=>el===document.activeElement),'same editor stays focused after host refresh');
       await p.keyboard.type('bc');await p.keyboard.press('Shift+Enter');await p.keyboard.type('new line');
       await p.waitForFunction(()=>rt.read().includes('abc\\nnew line')).catch(async error=> {
         console.log(await p.evaluate(()=>({source:rt.read(),cell:document.querySelector('iframe').contentDocument.activeElement.outerHTML.slice(0,700)})));
         throw error;
       });
       assert(await firstInput.evaluate(el=>el===document.activeElement),'same editor stays focused after multiline save');
       await p.keyboard.type('!');
       await p.locator('#out').click();
       await p.waitForFunction(()=>rt.read().includes('abc\\nnew line!')).catch(async error=> {
         console.log(await p.evaluate(()=>({source:rt.read(),notices:rt.notices()})));
         throw error;
       });
       assert(await p.locator('#out').evaluate(el=>el===document.activeElement),'autosave must not steal focus after clicking out');
       await p.evaluate(()=>{if(rt.isEditing())rt.endEditing();rt.render();});
       assert.equal(await cell.innerText(),'abc\nnew line!');
       const {saved,above,below,notices}=await p.evaluate(()=>({saved:rt.saved(),above:rt.above,below:rt.below,notices:rt.notices()}));
       assert(saved.startsWith(above+'\n'));assert(saved.endsWith('\n'+below));
       assert.deepEqual(notices,[]);assert.deepEqual(errors,[]);
       console.log(mode+' retained the caret through forced refreshes, pause, multiline typing, and click-outside');
       await p.close();continue;
     }
     if(mode==='iframe-nested'){
       const cell=p.frameLocator('#card-editor-frame').locator('.real-table-cell').first();
       if(await p.locator('.real-table-canvas-input').count()) await p.keyboard.press('Escape');
       await cell.click();await p.keyboard.type('Nested edit');await p.locator('#out').click();
       await p.waitForFunction(()=>rt.read().includes('| Nested edit |'));
       await p.evaluate(()=>{rt.endEditing();rt.render();});
       const {saved,above,below,notices}=await p.evaluate(()=>({saved:rt.saved(),above:rt.above,below:rt.below,notices:rt.notices()}));
       assert(saved.startsWith(above+'\n'));assert(saved.endsWith('\n'+below));
       assert.equal(await cell.textContent(),'Nested edit');
       assert.deepEqual(notices,[]);assert.deepEqual(errors,[]);
       console.log(mode+' passed slash insertion, Markdown list rendering, edit, click-outside, and reopen without changing surrounding bullets');
       await p.close();continue;
     }
     if(mode.startsWith('iframe-')){
       const cells=p.frameLocator('#card-editor-frame').locator('.real-table-cell');
       assert.equal(await cells.count(),16);
       await cells.nth(4).click();await p.keyboard.press('Control+a');await p.keyboard.type('Edited cell');
       if(process.env.RT_EXPECT_FAILURE){
         await p.waitForFunction(()=>rt.notices().some((n)=>n.includes('edits are not saved')));
         assert.equal(await p.evaluate(()=>rt.read().includes('| Edited cell |')),false);
         console.log('Reproduced the unsaved edits warning in the previous release');
         await p.close();continue;
       }
       await p.waitForFunction(()=>rt.read().includes('| Edited cell | Above (+) |'));
       await cells.nth(5).click();await p.keyboard.press('End');await p.keyboard.type('!');
       await p.locator('#out').click();
       await p.waitForFunction(()=>rt.read().includes('| Edited cell | Above (+)! |'));
       if(mode==='iframe-editor')await p.evaluate(()=>rt.endEditing());
       await p.evaluate(()=>rt.render());
       assert.match(await p.evaluate(()=>rt.saved()),/Card text above[\s\S]*- Sample table[\s\S]*\| Edited cell \| Above \(\+\)! \|[\s\S]*Card text below/);
       assert.equal(await cells.nth(5).textContent(),'Above (+)!');
       assert.deepEqual(await p.evaluate(()=>rt.notices()),[]);
       assert.deepEqual(errors,[]);
       console.log(mode+' passed paste/edit, autosave while typing, save on exit, and reopen');
       await p.close();continue;
     }
     const cells=p.locator('.real-table-cell');
     if(await p.locator('.real-table-canvas-input').count()) await p.keyboard.press('Escape');
     await cells.nth(0).click();await p.keyboard.type('first');
     await p.waitForFunction(()=>rt.read().includes('| first |'));
     assert(await p.locator('.real-table-canvas-input').evaluate(el=>el===document.activeElement),'auto save should not require leaving the cell');
     // Immediately leave after the only character typed in this cell.
     await cells.nth(1).click();await p.keyboard.type('Z');await p.locator('#out').click();
     await p.waitForFunction(()=>rt.read().includes('| first | Z |'));
     assert(await p.locator('#out').evaluate(el=>el===document.activeElement),'save should not steal focus');
     if(mode==='active-editor')await p.evaluate(()=>rt.endEditing());
     await p.evaluate(()=>rt.render());
     assert.match(await p.evaluate(()=>rt.saved()),/Card text above[\s\S]*\| first \| Z \|[\s\S]*Card text below/);
     assert.equal(await cells.nth(1).textContent(),'Z');
     assert.deepEqual(await p.evaluate(()=>rt.notices()),[]);
     if(mode==='native-unmapped'){
       await cells.nth(1).click();await p.keyboard.type('2');
       await p.evaluate(()=>rt.unload());
       await p.waitForFunction(()=>rt.saved().includes('| first | Z2 |'));
     }
     if(mode==='native-conflict'){
       await p.evaluate(()=>rt.externalEdit());
       await cells.nth(1).click();await p.keyboard.type('X');await p.locator('#out').click();
       const copy=p.getByRole('textbox',{name:'Unsaved table Markdown'});
       await copy.waitFor();assert.match(await copy.inputValue(),/Z[X]/);
       assert.match(await p.evaluate(()=>rt.read()),/EXTERNAL/);
       assert(!((await p.evaluate(()=>rt.read())).includes('ZX')));
       await p.evaluate(()=>rt.render());
       await copy.waitFor();assert.match(await copy.inputValue(),/ZX/);
     }
     assert.deepEqual(errors,[]);
     console.log(mode+' passed slash insertion, in-cell autosave, click-outside, correct persisted owner and reload');
     await p.close();
   }
 } finally{await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
