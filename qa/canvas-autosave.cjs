const { chromium } = require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES ? process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES + '/playwright' : 'playwright');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');

function fixture({mode,source}) {
  HTMLElement.prototype.addClass = function(cls){this.classList.add(cls);};
  HTMLElement.prototype.empty = function(){this.replaceChildren();};
  HTMLElement.prototype.createEl = function(tag, opt={}){
    const x=document.createElement(tag);
    if(opt.cls)x.className=opt.cls;if(opt.text)x.textContent=opt.text;
    for(const [k,v] of Object.entries(opt.attr||{}))x.setAttribute(k,v);
    this.append(x);return x;
  };
  HTMLElement.prototype.createDiv=function(opt){return this.createEl('div',opt);};
  const card=document.querySelector('#card'), host=document.querySelector('#table');
  const slash='/real table', above='Card text above', below='Card text below';
  const code=new window.CM.EditorView({doc:above+'\n'+slash+'\n'+below,parent:document.querySelector('#source')});
  const pos=(o)=>{const l=code.state.doc.lineAt(o);return {line:l.number-1,ch:o-l.from};};
  const off=(p)=>code.state.doc.line(p.line+1).from+p.ch;
  const editor={getValue:()=>code.state.doc.toString(),getLine:l=>code.state.doc.line(l+1).text,getCursor:()=>pos(code.state.selection.main.head),setCursor:p=>code.dispatch({selection:{anchor:off(p)}}),replaceRange:(insert,a,b=a)=>code.dispatch({changes:{from:off(a),to:off(b),insert}})};
  let nativeText='',savedText='',saves=0,lastWriteAt=0,notices=[],child;
  const node={id:'first',type:'text',isEditing:true,nodeEl:card,getData(){return {id:this.id,type:'text',text:nativeText,color:'4'};},setData(data){if(data.color!=='4')throw Error('lost card metadata');nativeText=data.text;},};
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
  const bodyOf=(v)=>v.match(/\x60\x60\x60realtable\s*\n([\s\S]*?)\n\x60\x60\x60/)[1];
  const read=()=>node.isEditing?editor.getValue():nativeText;
  function render() {
    child?.onunload();host.replaceChildren();
    plugin.processor(bodyOf(read()),host,{sourcePath:mode.startsWith('native-')?'':'Quant.canvas',addChild(c){child=c;c.onload();}});
  }
  window.rt= {
    async boot(){
      await plugin.onload();
      code.focus();editor.setCursor({line:1,ch:slash.length});
      const info=plugin.suggest.onTrigger(editor.getCursor(),editor);
      if(!info)throw Error('slash suggestion did not trigger');
      plugin.suggest.context={...info,editor};plugin.suggest.selectSuggestion();
      if(!editor.getValue().includes('\x60\x60\x60realtable'))throw Error('slash insertion did not create realtable');
      nativeText=savedText=editor.getValue();
      if(mode.startsWith('native-')){
        node.isEditing=false;code.destroy();delete node.nodeEl;card.removeAttribute('data-node-id');
      }
      render();
    },
    read, saved:()=>savedText, saves:()=>saves, notices:()=>notices, render,
    endEditing(){nativeText=editor.getValue();node.isEditing=false;code.destroy();canvas.requestSave();},
    externalEdit(){nativeText=nativeText.replace('first','EXTERNAL');},
    unload(){card.remove();child.onunload();},
    lastWriteAt:()=>lastWriteAt
  };
}

(async()=>{
 const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']});
 const source=readFileSync(path.join(__dirname,'../main.js'),'utf8');
 const css=readFileSync(path.join(__dirname,'../styles.css'),'utf8');
 const cm=readFileSync(process.env.RT_CM_BUNDLE,'utf8');
 try{
   for(const mode of ['active-editor','native-unmapped','native-conflict']){
     const p=await b.newPage({viewport:{width:760,height:680}});
     p.setDefaultTimeout(5000);
     const errors=[];p.on('pageerror',e=>errors.push(e.message));
     await p.setContent('<button id="out">Outside table</button><main id="canvas"><article class="canvas-node" id="card" data-node-id="first"><div id="source"></div><div id="table"></div></article><article id="neighbor" class="canvas-node" data-node-id="other"></article></main>');
     await p.addStyleTag({content:css});await p.addScriptTag({content:cm});
     await p.evaluate(fixture,{mode,source});await p.evaluate(()=>rt.boot());
     const cells=p.locator('.real-table-cell');
     await cells.nth(0).click();await p.keyboard.type('first');
     await p.waitForFunction(()=>rt.read().includes('| first |'));
     assert(await cells.nth(0).evaluate(el=>el===document.activeElement),'auto save should not require leaving the cell');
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
