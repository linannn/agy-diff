(()=>{(()=>{let _={cursor:{name:"Cursor",jumpCmd:'cursor --goto "{{filename}}:{{line}}:{{column}}"',diffCmd:'cursor --diff "{{oldFile}}" "{{newFile}}"'},windsurf:{name:"Windsurf",jumpCmd:'windsurf --goto "{{filename}}:{{line}}:{{column}}"',diffCmd:'windsurf --diff "{{oldFile}}" "{{newFile}}"'},sublime:{name:"Sublime",jumpCmd:'subl "{{filename}}:{{line}}:{{column}}"',diffCmd:""},neovide:{name:"Neovide",jumpCmd:'neovide +"call cursor({{line}},{{column}})" "{{filename}}"',diffCmd:'neovide -d "{{oldFile}}" "{{newFile}}"'}},S=!1,x=0,M=null,B=null,E=!1,j={scopeInfo:null,fileByPath:new Map},le=typeof navigator<"u"&&/Mac|iPhone|iPad/i.test(navigator.platform||navigator.userAgent||""),re=[{id:"vscode",label:"VS Code",fallbackPlaceholder:"code"},{id:"cursor",label:"Cursor",fallbackPlaceholder:"cursor"},{id:"windsurf",label:"Windsurf",fallbackPlaceholder:"windsurf"},{id:"zed",label:"Zed",fallbackPlaceholder:"zed"},{id:"idea",label:"IntelliJ IDEA",fallbackPlaceholder:"idea"},{id:"webstorm",label:"WebStorm",fallbackPlaceholder:"webstorm"},{id:"pycharm",label:"PyCharm",fallbackPlaceholder:"pycharm"},{id:"goland",label:"GoLand",fallbackPlaceholder:"goland"},{id:"clion",label:"CLion",fallbackPlaceholder:"clion"},{id:"rustrover",label:"RustRover",fallbackPlaceholder:"rustrover"},{id:"rider",label:"Rider",fallbackPlaceholder:"rider"},{id:"sublime",label:"Sublime Text",fallbackPlaceholder:"subl"}],e={workspace:"",clientWorkspace:"",selectedIde:"",savedIde:"",mode:"cli",jetbrainsProjectArg:"auto",autoRefresh:!0,scope:"auto",selectedTurn:null,viewMode:"diff",hideNoise:!0,filterQuery:"",showSettings:!1,showCliOverrides:!1,settingsDraft:null,showWsEditor:!1,loading:!1,etag:"",data:null,collapsedByUser:new Set,expandedByUser:new Set,openOutlines:new Set,fileDiffCache:new Map,toast:null,commentTarget:null};function o(t){return String(t??"").replace(/[&<>"']/g,s=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[s])}function q(t){let s=String(t||"").replace(/^file:\/\//,"");try{let n=decodeURIComponent(s);return/^\/[A-Za-z]:\//.test(n)?n.slice(1):n}catch{return s}}function G(t){let s=String(t||"").replace(/\\/g,"/"),n=/^[A-Za-z]:\//.test(s)?`/${s}`:s;return`file://${encodeURIComponent(n).replace(/%2F/g,"/").replace(/%3A/gi,":")}`}function K(t,s){let n=s&&s.message?s.message:String(s||"Unknown error");if(!S){let i=document.getElementById("root");if(i){i.textContent="";let a=document.createElement("pre");a.className="boot-error",a.textContent=`${t}: ${n}`,i.appendChild(a)}return}g({ok:!1,text:`${t}: ${n}`,cmd:""})}window.addEventListener("error",t=>{K("Runtime Error",t?.error||t?.message||t)}),window.addEventListener("unhandledrejection",t=>{K("Unhandled Error",t?.reason||t)});function F(t){document.documentElement.dataset.theme!==t&&(document.documentElement.dataset.theme=t)}function de(t){if(!t||t==="transparent")return null;try{let i=document.createElement("canvas");i.width=1,i.height=1;let a=i.getContext("2d",{willReadFrequently:!0});if(a){a.clearRect(0,0,1,1),a.fillStyle=t,a.fillRect(0,0,1,1);let r=a.getImageData(0,0,1,1).data;return r[3]===0?null:[r[0]/255,r[1]/255,r[2]/255]}}catch{}if(/rgba\([^)]*,\s*0(?:\.0+)?\s*\)/i.test(t))return null;let s=(String(t||"").match(/[\d.]+/g)||[]).map(Number);if(s.length<3)return null;let n=String(t).startsWith("color(")?1:255;return s.slice(0,3).map(i=>i/n)}function R(){let t=!!(window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);if(!getComputedStyle(document.documentElement).getPropertyValue("--background").trim()){F(t?"dark":"light");return}let n=document.createElement("span");n.style.cssText="position:absolute;visibility:hidden;color:var(--background)",document.documentElement.appendChild(n);let i=getComputedStyle(n).color;n.remove();let a=de(i);if(!a){F(t?"dark":"light");return}let[r,f,d]=a,m=.2126*r+.7152*f+.722*d;F(m<.5?"dark":"light")}R(),new MutationObserver(R).observe(document.documentElement,{attributes:!0,attributeFilter:["style","class","data-theme"]});try{window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change",R)}catch{}function z(t,s){return(window.sidecar?.fetch?window.sidecar.fetch.bind(window.sidecar):fetch)(t,s)}async function Q(t){let s=await z(t,{method:"GET"});if(!s.ok)throw new Error(`HTTP ${s.status}`);return s.json()}async function L(t,s){let n=await z(t,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(s)});if(!n.ok)throw new Error(`HTTP ${n.status}`);return n.json()}function T(){let t=document.getElementById("toast-host");if(t){if(!e.toast){t.innerHTML="";return}t.innerHTML=`<div class="toast ${e.toast.ok?"ok":"err"}">
      <div class="toast-body">
        <div>${o(e.toast.text)}</div>
        ${e.toast.cmd?`<code title="${o(e.toast.cmd)}">${o(e.toast.cmd)}</code>`:""}
      </div>
      <button class="toast-close" id="btn-toast-close" title="\u5173\u95ED\u63D0\u793A">\xD7</button>
    </div>`,t.querySelector("#btn-toast-close")?.addEventListener("click",()=>{clearTimeout(M),e.toast=null,T()})}}function g(t,{autoHideMs:s=0}={}){clearTimeout(M),e.toast=t,T(),s>0&&(M=setTimeout(()=>{e.toast=null,T()},s))}function ce(){let t=document.activeElement;if(!t)return!1;let s=t.tagName;return s==="INPUT"||s==="TEXTAREA"||s==="SELECT"}function J(){try{return!!(window.getSelection&&window.getSelection().toString().trim())}catch{return!1}}function Z(){return e.autoRefresh&&!e.showSettings&&!e.showWsEditor&&!e.commentTarget&&!E&&!ce()&&!J()}function Y(t,s){if(!Array.isArray(t)||t.length===0)return;if(!t.some(i=>i.id===e.selectedIde&&i.installed)){let i=!!(s&&t.some(a=>a.id===s&&a.installed));e.selectedIde=i?s:t.find(a=>a.installed)?.id||"vscode"}}function ue(){let t=e.data?.prefs||{},s={...t.customCliPaths||{}};e.settingsDraft={defaultMode:t.defaultMode||e.mode||"cli",jetbrainsProjectArg:t.jetbrainsProjectArg||e.jetbrainsProjectArg||"auto",customCliPaths:s,customIde:{enabled:!!t.customIde?.enabled,name:t.customIde?.name||"\u81EA\u5B9A\u4E49 IDE",jumpCmd:t.customIde?.jumpCmd||"",diffCmd:t.customIde?.diffCmd||""}},e.showCliOverrides=Object.values(s).some(n=>!!String(n||"").trim()),e.commentTarget=null,e.showSettings=!0,k()}function fe(){return e.scope!=="auto"?e.scope:e.data?.turnView?.hasTurns?"turn":"git"}function X(){return e.selectedTurn||e.data?.turnView?.selectedTurn?.turnNumber||null}function A(t,s){let n=t==="turn"?String(X()||"latest"):"0";return`${t}:${n}:${s}`}function H(t,s){if(e.viewMode==="outline")return e.expandedByUser.has(A(t,s.path));let n=A(t,s.path);return e.collapsedByUser.has(n)?!1:e.expandedByUser.has(n)?!0:!!(s.previewDiff&&!s.isGenerated&&!s.isDeleted)}function N(t,s){let n=A(t,s.path),i=e.fileDiffCache.get(n);return i||(s.previewDiff?s.previewDiff:null)}async function O(t,s,{full:n=!1,oldPath:i=""}={}){if(!e.workspace||!s)return;let a=e.workspace,r=t==="turn"?X():null,f=`${t}:${t==="turn"?String(r||"latest"):"0"}:${s}`,d=window.sidecar?.conversationId||new URLSearchParams(location.search).get("conversationId")||"",m=e.fileDiffCache.get(f)||j.fileByPath.get(s)?.previewDiff||null,w=!!m?.hunks?.length;e.fileDiffCache.set(f,{...m||{},loading:!w,loadingFull:w&&n,error:""}),y();try{let u=new URLSearchParams({workspace:a,path:s,scope:t,...i?{oldPath:i}:{},...d?{conversationId:d}:{},...r?{turn:String(r)}:{},...n?{full:"1"}:{}}),p=await Q(`/api/file-diff?${u.toString()}`);if(e.workspace!==a)return;e.fileDiffCache.set(f,{loading:!1,loadingFull:!1,error:p.ok?"":p.error||"\u52A0\u8F7D\u5931\u8D25",hunks:p.hunks||[],truncated:!!p.truncated,omittedLines:p.omittedLines||0,totalLines:p.totalLines||0,reason:p.reason||""})}catch(u){if(e.workspace!==a)return;e.fileDiffCache.set(f,{...m||{},loading:!1,loadingFull:!1,error:u?.message||"\u52A0\u8F7D\u5931\u8D25",hunks:m?.hunks||[]})}y()}async function pe(t,s){let n=A(t,s.path);if(H(t,s)){e.expandedByUser.delete(n),e.collapsedByUser.add(n),e.commentTarget&&e.commentTarget.absPath===s.absPath&&(e.commentTarget=null),y();return}e.collapsedByUser.delete(n),e.expandedByUser.add(n),N(t,s)?y():await O(t,s.path,{full:!1,oldPath:s.oldPath||""})}async function I({workspaceOverride:t,force:s=!1}={}){let n=++x;t!==void 0&&t!==e.workspace&&(e.selectedTurn=null,e.etag=""),s&&(e.loading=!0,D());try{let a=t!==void 0?t:e.workspace||e.clientWorkspace,r=window.sidecar?.conversationId||new URLSearchParams(location.search).get("conversationId")||"",f=new URLSearchParams;a&&f.set("workspace",a),r&&f.set("conversationId",r),e.selectedTurn&&f.set("turn",String(e.selectedTurn)),!s&&e.etag&&t===void 0&&f.set("etag",e.etag);let d=await Q(`/api/diff?${f.toString()}`);if(n!==x)return;if(e.loading=!1,d.unchanged){e.etag=d.etag||e.etag,s&&D();return}let m=e.workspace,w=e.data?.diff?.etag||"",u=e.data?.turnView?.etag||"";e.data=d,e.etag=d.etag||"",e.workspace=d.workspace||a||"",e.savedIde=d.savedIde||"",d.prefs&&(e.mode=d.prefs.defaultMode||"cli",e.jetbrainsProjectArg=d.prefs.jetbrainsProjectArg||"auto",e.autoRefresh=d.prefs.autoRefresh!==!1),(!e.selectedIde||m!==e.workspace)&&(e.selectedIde=d.recommendedIde||"vscode"),Y(d.ides||[],d.recommendedIde);let p=m!==e.workspace||w!==d.diff?.etag||u!==d.turnView?.etag;if(p&&(e.fileDiffCache.clear(),m!==e.workspace&&(e.selectedTurn=null,e.collapsedByUser.clear(),e.expandedByUser.clear(),e.openOutlines.clear(),e.commentTarget=null)),D(),p&&m===e.workspace){let l=U(),$=l.allFiles.filter(h=>H(l.scope,h)&&!N(l.scope,h));for(let h of $.slice(0,4))O(l.scope,h.path,{full:!1,oldPath:h.oldPath||""})}}catch(a){if(n!==x)return;e.loading=!1,g({ok:!1,text:`\u5237\u65B0\u5931\u8D25: ${a?.message||a}`,cmd:""}),D()}}async function me(t){if(e.selectedIde=t,e.savedIde=t,D(),e.workspace)try{await L("/api/prefs",{workspaceIde:{[e.workspace]:t}})}catch{}}async function ge(t,s,n){let i=e.selectedIde||"vscode";g({ok:!0,text:`\u6B63\u5728\u8DF3\u8F6C\u5230 ${i.toUpperCase()} (${n})\u2026`,cmd:""});try{let a=await L("/api/jump",{ide:i,file:t,line:s,column:1,workspace:e.workspace,mode:e.mode,jetbrainsProjectArg:e.jetbrainsProjectArg});a.ok?g({ok:!0,text:`\u5DF2\u8DF3\u8F6C\u5230 ${a.ideName} \u2192 L${a.line}`,cmd:a.command||""},{autoHideMs:4e3}):g({ok:!1,text:`\u8DF3\u8F6C\u5931\u8D25: ${a.error||"\u672A\u77E5\u9519\u8BEF"}`,cmd:a.command||""})}catch(a){g({ok:!1,text:`\u8DF3\u8F6C\u5F02\u5E38: ${a?.message||a}`,cmd:""})}}async function he(t,s=""){let n=e.selectedIde||"vscode";g({ok:!0,text:`\u6B63\u5728\u6253\u5F00 ${n.toUpperCase()} \u539F\u751F\u5BF9\u6BD4 (${t})\u2026`,cmd:""});try{let i=await L("/api/open-diff",{ide:n,workspace:e.workspace,relPath:t,...s?{oldPath:s}:{}});i.ok?g({ok:!0,text:`\u5DF2\u5728 ${i.ideName} \u6253\u5F00\u539F\u751F\u5BF9\u6BD4`,cmd:i.command||""},{autoHideMs:4500}):g({ok:!1,text:`\u6253\u5F00\u539F\u751F\u5BF9\u6BD4\u5931\u8D25: ${i.error||"\u672A\u77E5\u9519\u8BEF"}`,cmd:i.command||""})}catch(i){g({ok:!1,text:`\u8C03\u7528\u5F02\u5E38: ${i?.message||i}`,cmd:""})}}function be(t){window.sidecar?.ui?.toggleAuxPane?(window.sidecar.ui.toggleAuxPane({tabType:"fileView",uri:G(t)}),g({ok:!0,text:"\u5DF2\u5728 Agy \u4FA7\u8FB9\u680F\u6253\u5F00\u5185\u7F6E\u6587\u4EF6\u9884\u89C8",cmd:t},{autoHideMs:3e3})):g({ok:!1,text:"\u5F53\u524D\u72EC\u7ACB\u9884\u89C8\u73AF\u5883\u4E0D\u652F\u6301 Agy \u5185\u7F6E\u9884\u89C8\uFF0C\u8BF7\u5728 Agy \u4FA7\u8FB9\u680F\u4E2D\u4F7F\u7528",cmd:""},{autoHideMs:3500})}function ee(t){let s=e.commentTarget;if(!s||!t.trim())return;let n=s.codeLine?`${s.relPath}:${s.line} (${s.label})
${s.codeLine}`:`${s.relPath}:${s.line} (${s.label})`;window.sidecar?.ui?.addArtifactComment?(window.sidecar.ui.addArtifactComment({uri:G(s.absPath),comment:t.trim(),selection:n,pageTitle:`${s.relPath}:L${s.line}`}),g({ok:!0,text:`\u5DF2\u9644\u52A0\u6279\u6CE8\u5230\u4E0B\u4E00\u6761 Agy \u6D88\u606F (${s.relPath}:L${s.line})`,cmd:t.trim()},{autoHideMs:4500})):window.sidecar?.agent?.sendMessage?(window.sidecar.agent.sendMessage(`\u5173\u4E8E \`${s.relPath}:${s.line}\` (${s.label}):
${t.trim()}`),g({ok:!0,text:"\u5DF2\u53D1\u9001\u6279\u6CE8\u5230\u5F53\u524D\u5BF9\u8BDD",cmd:""},{autoHideMs:3500})):g({ok:!1,text:"\u5F53\u524D\u72EC\u7ACB\u9884\u89C8\u73AF\u5883\u65E0\u5BBF\u4E3B\u5BF9\u8BDD\uFF0C\u8BF7\u5728 Agy \u4FA7\u8FB9\u680F\u5185\u4F7F\u7528\u6279\u6CE8\u529F\u80FD",cmd:""}),e.commentTarget=null,y()}function ve(t){let s=String(t||"").replace(/\\/g,"/"),n=s.lastIndexOf("/");return n<0?{dir:"",name:s}:{dir:s.slice(0,n),name:s.slice(n+1)}}function $e(t){if(!t||t.length<=22)return t;let s=t.split("/").filter(Boolean);return s.length<=2?t:`${s[0]}/\u2026/${s[s.length-1]}`}function we(t){let s=String(t||"M").trim();return s==="??"?{letter:"U",cls:"status-U",tip:"\u672A\u8DDF\u8E2A\u65B0\u6587\u4EF6"}:s.includes("D")?{letter:"D",cls:"status-D",tip:"\u5DF2\u5220\u9664"}:s.includes("R")?{letter:"R",cls:"status-R",tip:"\u5DF2\u91CD\u547D\u540D"}:s.includes("A")?{letter:"A",cls:"status-A",tip:"\u65B0\u589E\u6587\u4EF6"}:{letter:"M",cls:"status-M",tip:"\u5DF2\u4FEE\u6539"}}function U(){let t=fe();if(t==="turn"){let n=e.data?.turnView||{files:[],totalAdded:0,totalRemoved:0,totalFiles:0};return{scope:t,allFiles:n.files||[],totalAdded:n.totalAdded||0,totalRemoved:n.totalRemoved||0,hiddenNoiseCount:0,emptyText:"\u5F53\u524D\u5BF9\u8BDD\u8FD8\u6CA1\u6709 Agent \u4FEE\u6539\u5DE5\u4F5C\u533A\u6587\u4EF6\u7684\u8BB0\u5F55\u3002\u53EF\u4EE5\u5207\u5230\u300CGit \u53D8\u66F4\u300D\u67E5\u770B\u4ED3\u5E93 Diff\u3002"}}if(t==="session"){let n=e.data?.sessionView||{files:[],totalAdded:0,totalRemoved:0,totalFiles:0};return{scope:t,allFiles:n.files||[],totalAdded:n.totalAdded||0,totalRemoved:n.totalRemoved||0,hiddenNoiseCount:0,emptyText:"\u672C\u6B21\u5BF9\u8BDD\u4E2D Agent \u5C1A\u672A\u4FEE\u6539\u4EFB\u4F55\u6587\u4EF6\u3002\u53EF\u4EE5\u5207\u5230\u300CGit \u53D8\u66F4\u300D\u67E5\u770B\u4ED3\u5E93 Diff\u3002"}}let s=e.data?.diff||{files:[],totalAdded:0,totalRemoved:0,hiddenNoiseCount:0};return{scope:"git",allFiles:s.files||[],totalAdded:s.totalAdded||0,totalRemoved:s.totalRemoved||0,hiddenNoiseCount:s.hiddenNoiseCount||0,emptyText:s?.ok===!1?s.error:"\u5F53\u524D\u4ED3\u5E93\u6682\u65E0\u672A\u63D0\u4EA4\u7684 Git \u53D8\u66F4\uFF08\u5DE5\u4F5C\u533A\u5E72\u51C0\uFF09\u3002"}}function ye(t){let s=e.filterQuery.trim().toLowerCase(),n=e.data?.diff,i=t.scope==="git"&&e.hideNoise&&!s&&(n?.codeFilesCount||0)>0;return t.allFiles.filter(a=>i&&(a.isGenerated||a.isDeleted)?!1:!s||a.path.toLowerCase().includes(s)?!0:(a.methods||[]).some(r=>r.name.toLowerCase().includes(s)||(r.className||"").toLowerCase().includes(s)||(r.params||"").toLowerCase().includes(s)))}function ke(){let t=e.settingsDraft;if(!t)return"";let n=(e.data?.ides||[]).filter(u=>u.id!=="custom"),i=n.filter(u=>u.installed).length,a=n.some(u=>u.family==="jetbrains"&&u.installed),r=new Map(n.map(u=>[u.id,u])),f=t.defaultMode==="cli"?"\u7CBE\u51C6\u590D\u7528\u5DF2\u5F00\u7A97\u53E3\uFF0C\u652F\u6301\u539F\u751F\u5DE6\u53F3\u5BF9\u6BD4\uFF08\u63A8\u8350\uFF09":"\u901A\u8FC7 vscode:// / cursor:// / idea:// / zed:// \u534F\u8BAE\u76F4\u63A5\u5524\u8D77",d={auto:"\u8FD0\u884C\u4E2D\u7701\u7565\u5DE5\u7A0B\u76EE\u5F55\uFF0C\u51B7\u542F\u52A8\u9644\u5E26\uFF08\u9002\u5408\u5355/\u591A\u5DE5\u7A0B\uFF09",always:"\u603B\u662F\u9644\u5E26\u5DE5\u7A0B\u76EE\u5F55\uFF0C\u907F\u514D\u5DF2\u5F00\u5176\u4ED6\u5DE5\u7A0B\u65F6\u8BEF\u5165 LightEdit",never:"\u4EC5\u4F20 --line \u4E0E\u6587\u4EF6\u8DEF\u5F84\uFF0C\u5B8C\u5168\u4EA4\u7531 IDE \u81EA\u884C\u8DEF\u7531"},m=new Map;for(let u of n)m.set(u.id,{id:u.id,label:u.name,fallbackPlaceholder:u.cliPath||u.id});for(let u of re)m.has(u.id)||m.set(u.id,u);let w=[...m.values()];return`<div class="settings-panel" id="settings-panel">
      <div class="settings-head">
        <div class="settings-head-left">
          <span class="settings-title">\u504F\u597D\u8BBE\u7F6E</span>
          <span class="version-tag">v1.5</span>
        </div>
        <button class="btn btn-ghost" id="btn-close-settings" title="\u5173\u95ED\u8BBE\u7F6E">\u2715</button>
      </div>

      <div class="settings-section">
        <div class="setting-item">
          <span class="setting-label">\u5916\u90E8 IDE \u8DF3\u8F6C\u65B9\u5F0F</span>
          <div class="seg-control seg-2">
            <button class="seg-btn ${t.defaultMode==="cli"?"active":""}" data-set-mode="cli">CLI \u547D\u4EE4\u884C</button>
            <button class="seg-btn ${t.defaultMode==="url"?"active":""}" data-set-mode="url">URL \u534F\u8BAE</button>
          </div>
          <span class="hint">${f}</span>
        </div>

        ${a?`<div class="setting-item">
          <span class="setting-label">JetBrains \u5DE5\u7A0B\u76EE\u5F55\u4F20\u53C2</span>
          <div class="seg-control seg-3">
            <button class="seg-btn ${t.jetbrainsProjectArg==="auto"?"active":""}" data-set-jb="auto">\u81EA\u52A8</button>
            <button class="seg-btn ${t.jetbrainsProjectArg==="always"?"active":""}" data-set-jb="always">\u603B\u5E26\u5DE5\u7A0B</button>
            <button class="seg-btn ${t.jetbrainsProjectArg==="never"?"active":""}" data-set-jb="never">\u4EC5\u6587\u4EF6</button>
          </div>
          <span class="hint">${d[t.jetbrainsProjectArg]||d.auto}</span>
        </div>`:""}
      </div>

      <div class="settings-accordion ${e.showCliOverrides?"open":""}">
        <button class="accordion-btn" id="btn-toggle-cli-overrides">
          <span class="accordion-left">
            <span class="chevron">${e.showCliOverrides?"\u25BE":"\u25B8"}</span>
            <span>\u672C\u673A IDE CLI \u8DEF\u5F84</span>
          </span>
          <span class="accordion-badge">\u5DF2\u68C0\u6D4B ${i} \u4E2A</span>
        </button>
        ${e.showCliOverrides?`<div class="accordion-body">
          ${w.map(u=>{let l=r.get(u.id)?.cliPath||"";return`<div class="ide-override-row">
              <div class="ide-override-head">
                <span>${o(u.label)}</span>
                ${l?'<span class="ide-found-tag">\u25CF \u81EA\u52A8\u63A2\u6D4B\u6210\u529F</span>':'<span class="ide-missing-tag">\u672A\u81EA\u52A8\u627E\u5230</span>'}
              </div>
              <input class="text-input" data-draft-cli="${o(u.id)}" value="${o(t.customCliPaths[u.id]||"")}" placeholder="${o(l||u.fallbackPlaceholder)}" />
            </div>`}).join("")}
        </div>`:""}
      </div>

      <div>
        <div class="switch-row" id="btn-toggle-custom-ide" role="switch" aria-checked="${t.customIde.enabled?"true":"false"}">
          <div class="switch-meta">
            <span class="setting-label">\u81EA\u5B9A\u4E49 IDE \u547D\u4EE4\u6A21\u677F</span>
            <span class="hint">\u652F\u6301 Cursor / Windsurf / Sublime / Neovide \u7B49</span>
          </div>
          <span class="toggle-switch ${t.customIde.enabled?"on":""}"></span>
        </div>
        ${t.customIde.enabled?`<div class="custom-ide-body">
          <div class="preset-row">
            <span class="hint">\u5FEB\u901F\u5957\u7528\uFF1A</span>
            <button class="preset-chip" data-preset-ide="cursor">Cursor</button>
            <button class="preset-chip" data-preset-ide="windsurf">Windsurf</button>
            <button class="preset-chip" data-preset-ide="sublime">Sublime</button>
            <button class="preset-chip" data-preset-ide="neovide">Neovide</button>
          </div>
          <div class="field">
            <label>\u663E\u793A\u540D\u79F0</label>
            <input class="text-input" data-draft-custom="name" value="${o(t.customIde.name)}" placeholder="\u81EA\u5B9A\u4E49 IDE" />
          </div>
          <div class="field">
            <label>\u8DF3\u8F6C\u547D\u4EE4\u6A21\u677F</label>
            <input class="text-input" data-draft-custom="jumpCmd" value="${o(t.customIde.jumpCmd)}" placeholder='cursor --goto "{{filename}}:{{line}}:{{column}}"' />
          </div>
          <div class="field">
            <label>\u539F\u751F\u5BF9\u6BD4\u6A21\u677F\uFF08\u53EF\u9009\uFF09</label>
            <input class="text-input" data-draft-custom="diffCmd" value="${o(t.customIde.diffCmd)}" placeholder='cursor --diff "{{oldFile}}" "{{newFile}}"' />
          </div>
          <div class="var-pills">
            <span class="var-pill">{{filename}}</span>
            <span class="var-pill">{{line}}</span>
            <span class="var-pill">{{column}}</span>
            <span class="var-pill">{{oldFile}}</span>
            <span class="var-pill">{{newFile}}</span>
          </div>
        </div>`:""}
      </div>

      <div class="settings-foot">
        <button class="btn btn-ghost" id="btn-reset-settings">\u6062\u590D\u9ED8\u8BA4</button>
        <div class="row">
          <button class="btn btn-ghost" id="btn-cancel-settings">\u53D6\u6D88</button>
          <button class="btn btn-primary" id="btn-save-settings">\u4FDD\u5B58\u8BBE\u7F6E</button>
        </div>
      </div>
    </div>`}function te(){let t=e.commentTarget;return`<div class="comment-composer">
      <div class="hint">\u6279\u6CE8\u76EE\u6807\uFF1A<strong>${o(t.label)}</strong>\uFF08\u5C06\u6302\u5230\u4F60\u7684\u4E0B\u4E00\u6761 Agy \u6D88\u606F\uFF09</div>
      <textarea id="comment-textarea" placeholder="\u5199\u4E0B\u4FEE\u6539\u610F\u89C1\uFF0C\u4F8B\u5982\uFF1A\u8FD9\u91CC\u8FB9\u754C\u6761\u4EF6\u9700\u8981\u5904\u7406\u3001\u6216\u62C6\u6210\u72EC\u7ACB\u51FD\u6570\u2026"></textarea>
      <div class="row-between">
        <span class="hint">${le?"\u2318+Enter":"Ctrl+Enter"} \u63D0\u4EA4 \xB7 Esc \u53D6\u6D88</span>
        <div class="row">
          <button class="btn btn-ghost" id="btn-comment-cancel">\u53D6\u6D88</button>
          <button class="btn btn-primary" id="btn-comment-send">\u9644\u52A0\u5230 Agy</button>
        </div>
      </div>
    </div>`}function se(t,s,n){let i=t.kind==="constructor"?"\u24D2":t.kind==="class"?"\u25C7":"\u0192",a=t.displayClass?`${t.displayClass}.${t.name}`:t.name,r=t.kind!=="class"?`(${t.params||""})`:"",f=`${t.fullName||a}${r} \xB7 L${t.jumpLine}\uFF0C\u70B9\u51FB\u76F4\u8DF3 IDE`;return`<div class="${s}" ${n.isDeleted?"":`data-jump-file="${o(n.absPath)}" data-jump-line="${t.jumpLine}" data-jump-label="${o(a)}()"`} title="${o(f)}">
      <span class="hunk-sym-left">
        <span class="method-sym">${i}</span>
        ${t.displayClass?`<span class="hunk-cls">${o(t.displayClass)}.</span>`:""}<span class="hunk-fn">${o(t.name)}</span>${r?`<span class="hunk-params">${o(r)}</span>`:""}
      </span>
      <span class="hunk-meta">L${t.jumpLine} <span class="jump-hint">\u2197</span></span>
    </div>`}function Ce(t){let n=(t.lines||[]).map(d=>d.newLine).filter(d=>typeof d=="number"),i=n.length?n[0]:t.newStart||1,a=n.length?n[n.length-1]:i,r=a>i?`L${i}\u2013${a}`:`L${i}`,f=String(t.header||"").replace(/^@@[^@]*@@\s*/,"").trim();return f?`${r} \xB7 ${f}`:r}function Pe(t,s,n,i){let a=N(t,s);if(!a||a.loading&&!a.hunks?.length)return`<div class="diff-box" data-diff-card="${o(s.path)}"><div class="diff-loading">\u52A0\u8F7D\u4EE3\u7801 Diff \u4E2D\u2026</div></div>`;if(a.error&&!a.hunks?.length)return`<div class="diff-box" data-diff-card="${o(s.path)}"><div class="diff-loading" style="color:var(--jp-del-fg)">\u52A0\u8F7D\u5931\u8D25: ${o(a.error)}</div></div>`;if(a.reason)return`<div class="diff-box" data-diff-card="${o(s.path)}"><div class="diff-loading">${o(a.reason)}</div></div>`;if(!a.hunks?.length)return`<div class="diff-box" data-diff-card="${o(s.path)}"><div class="diff-loading">\u65E0\u6587\u672C\u5DEE\u5F02\u5185\u5BB9</div></div>`;let r=a.hunks.map((d,m)=>{let w=d.symbol?se(d.symbol,"hunk-head",s):`<div class="hunk-head" ${s.isDeleted?"":`data-jump-file="${o(s.absPath)}" data-jump-line="${d.newStart}" data-jump-label="${o(n)}:L${d.newStart}"`} title="${o(d.header||"")}">
            <span class="hunk-range">${o(Ce(d))}</span>
            <span class="hunk-meta"><span class="jump-hint">\u2197</span></span>
          </div>`,u=(d.lines||[]).map((p,l)=>{let $=p.methodDivider?se(p.methodDivider,"method-divider",s):"",h=p.newLine??p.anchorNewLine??d.newStart,C=p.type==="add"?"+":p.type==="del"?"-":" ",c=`${n}:L${h}`,v=`diff:${s.absPath}:${m}:${l}`,P=e.commentTarget&&e.commentTarget.rowKey===v,b=p.html!==void 0?p.html:o(p.text);return`${$}<div class="diff-line ${p.type}" ${s.isDeleted?"":`data-jump-file="${o(s.absPath)}" data-jump-line="${h}" data-jump-label="${o(c)}"`} title="${s.isDeleted?"\u5DF2\u5220\u9664\u6587\u4EF6":`\u70B9\u51FB\u8DF3\u5230\u7B2C ${h} \u884C`}">
          <span class="diff-gutter">
            <button class="gutter-comment" data-comment-row="${o(v)}" data-comment-file="${o(s.absPath)}" data-comment-rel="${o(s.path)}" data-comment-line="${h}" data-comment-label="${o(c)}" data-comment-code="${o(p.text)}" title="\u5BF9\u6B64\u884C\u6DFB\u52A0\u6279\u6CE8\u5230 Agy">+</button>
            <span class="ln">${p.newLine??""}</span>
            <span class="sign">${C}</span>
          </span>
          <span class="code-text">${b}</span>
        </div>
        ${P?te():""}`}).join("");return`${w}${u}`}).join(""),f=a.truncated?`<div class="diff-footer">
          <span>\u8FD8\u6709 ${a.omittedLines} \u884C\u672A\u5C55\u5F00\uFF08\u5171 ${a.totalLines} \u884C\uFF09</span>
          <div class="row">
            <button class="btn" data-load-full="${o(s.path)}" data-load-old="${o(s.oldPath||"")}" ${a.loadingFull?"disabled":""}>${a.loadingFull?"\u5C55\u5F00\u4E2D\u2026":"\u5C55\u5F00\u5269\u4F59"}</button>
            ${i?.supportsNativeDiff?`<button class="btn btn-primary" data-ide-diff-rel="${o(s.path)}" data-ide-diff-old="${o(s.oldPath||"")}">\u5728 ${o(i.shortName)} \u770B\u5B8C\u6574 Diff</button>`:""}
          </div>
        </div>`:"";return`<div class="diff-box" data-diff-card="${o(s.path)}">${r}${f}</div>`}function je(t,s){return!s.methods?.length||!(e.viewMode==="outline"||e.openOutlines.has(A(t,s.path)))?"":`<div class="methods-list">
      ${s.methods.map((i,a)=>{let r=i.className?`${i.className}.${i.name}(${i.params||""})`:`${i.name}(${i.params||""})`,f=i.displayClass?`${i.displayClass}.${i.name}()`:`${i.name}()`,d=`method:${s.absPath}:${a}:${i.jumpLine}`,m=e.commentTarget&&e.commentTarget.rowKey===d;return`<div class="method-row" data-jump-file="${o(s.absPath)}" data-jump-line="${i.jumpLine}" data-jump-label="${o(f)}" title="${o(r)} \xB7 \u53D8\u66F4\u884C L${i.jumpLine}">
          <div class="method-main">
            <span class="method-sym">${i.kind==="constructor"?"\u24D2":"\u0192"}</span>
            ${i.displayClass?`<span class="method-cls">${o(i.displayClass)}.</span>`:""}<span class="method-name">${o(i.name)}</span><span class="method-params">(${o(i.params||"")})</span>
          </div>
          <div class="method-right">
            <span class="add">+${i.added}</span>
            ${i.removed?`<span class="del">-${i.removed}</span>`:""}
            <span>L${i.jumpLine}</span>
            <button class="comment-trigger" data-comment-row="${o(d)}" data-comment-file="${o(s.absPath)}" data-comment-rel="${o(s.path)}" data-comment-line="${i.jumpLine}" data-comment-label="${o(f)}" title="\u5BF9\u6B64\u51FD\u6570/\u65B9\u6CD5\u6DFB\u52A0\u6279\u6CE8\u5230 Agy">\u{1F4AC}</button>
            <span class="jump-hint">\u2197</span>
          </div>
        </div>
        ${m?te():""}`}).join("")}
    </div>`}function ae(){let t=document.getElementById("root");return t?(S||(t.innerHTML=`<div class="shell">
        <div id="chrome-host"></div>
        <div class="filter-bar">
          <input class="filter-input" id="filter-input" placeholder="\u8FC7\u6EE4\u6587\u4EF6 / \u51FD\u6570 / \u65B9\u6CD5\u2026" />
          <div id="filter-chips-host" style="display:flex;align-items:center;gap:5px;flex-shrink:0"></div>
        </div>
        <div id="files-host"></div>
      </div>`,S=!0,Ee(t)),t):null}function Ie(t){let s=new Map;return t&&t.querySelectorAll(".diff-box[data-diff-card]").forEach(n=>{n.scrollLeft>0&&s.set(n.getAttribute("data-diff-card"),n.scrollLeft)}),s}function De(t,s){!t||s.size===0||t.querySelectorAll(".diff-box[data-diff-card]").forEach(n=>{let i=s.get(n.getAttribute("data-diff-card"));i&&(n.scrollLeft=i)})}function Ae(t){let s=document.getElementById("filter-chips-host");s&&(s.innerHTML=`
      <button class="chip ${e.viewMode==="diff"?"active":""}" id="btn-view-mode" title="\u5207\u6362\u9ED8\u8BA4\u5C55\u5F00\u4EE3\u7801 Diff \u6216\u4EC5\u770B\u6587\u4EF6/\u51FD\u6570\u5927\u7EB2">${e.viewMode==="diff"?"\u4EE3\u7801\u89C6\u56FE":"\u5927\u7EB2\u89C6\u56FE"}</button>
      ${t.scope==="git"&&t.hiddenNoiseCount>0?`<button class="chip ${e.hideNoise?"active":""}" id="btn-hide-noise" title="\u9690\u85CF lockfiles / \u751F\u6210\u6587\u4EF6 / \u5DF2\u5220\u9664\u6587\u4EF6">\u4EC5\u4EE3\u7801</button>`:""}
    `)}function y(){ae();let t=document.getElementById("files-host");if(!t)return;let s=window.scrollY,n=Ie(t),a=(e.data?.ides||[]).find(l=>l.id===e.selectedIde),r=U(),f=ye(r);j={scopeInfo:r,fileByPath:new Map(f.map(l=>[l.path,l]))},Ae(r);let d=e.data?f.length===0?`<div class="empty">${r.allFiles.length>0?"\u6CA1\u6709\u7B26\u5408\u5F53\u524D\u7B5B\u9009\u6761\u4EF6\u7684\u6587\u4EF6\u6216\u7B26\u53F7\u3002":o(r.emptyText)}</div>`:f.map(l=>{let $=H(r.scope,l),h=e.openOutlines.has(A(r.scope,l.path)),C=$||l.methods?.length>0&&(e.viewMode==="outline"||h),{dir:c,name:v}=ve(l.path),P=$e(c),b=we(l.status),V=e.viewMode==="diff"&&!l.isDeleted&&l.methods?.length>0?`<button class="outline-link ${h?"active":""}" data-toggle-outline="${o(l.path)}" title="\u5C55\u5F00/\u6536\u8D77\u672C\u6587\u4EF6 ${l.methods.length} \u4E2A\u53D8\u66F4\u51FD\u6570\u5927\u7EB2"><span class="outline-fn">\u0192</span>${l.methods.length}</button>`:"",Le=l.isDeleted?`<span class="muted-badge">\u5DF2\u5220\u9664</span>
               <div class="file-stats">${l.removed?`<span class="del">-${l.removed}</span>`:""}</div>`:`<div class="file-stats">
                 ${l.added?`<span class="add">+${l.added}</span>`:""}
                 ${l.removed?`<span class="del">-${l.removed}</span>`:""}
               </div>
               <button class="quick-jump-icon" data-jump-file="${o(l.absPath)}" data-jump-line="${l.firstChangedLine}" data-jump-label="${o(v)}:L${l.firstChangedLine}" title="\u5728 ${o(a?.name||"IDE")} \u4E2D\u6253\u5F00">\u2197</button>`,ie=!!a?.supportsNativeDiff,Te=l.isDeleted&&!ie,oe=l.isDeleted?ie?`<span class="muted-badge">\u5DF2\u5220\u9664</span>
                   <button class="action-ghost" data-ide-diff-rel="${o(l.path)}" data-ide-diff-old="${o(l.oldPath||"")}" title="\u5728 ${o(a.name)} \u4E2D\u67E5\u770B\u88AB\u5220\u9664\u7684\u5185\u5BB9">Diff</button>`:"":`${V}
               <button class="action-ghost" data-agy-file="${o(l.absPath)}" title="\u5728 Agy \u4FA7\u8FB9\u680F\u6253\u5F00\u5185\u7F6E\u6587\u4EF6\u9884\u89C8">\u9884\u89C8</button>
               ${a?.supportsNativeDiff?`<button class="action-ghost" data-ide-diff-rel="${o(l.path)}" data-ide-diff-old="${o(l.oldPath||"")}" title="\u5728 ${o(a.name)} \u4E2D\u6253\u5F00\u539F\u751F\u5DE6\u53F3\u5BF9\u6BD4">Diff</button>`:""}
               <button class="action-primary" data-jump-file="${o(l.absPath)}" data-jump-line="${l.firstChangedLine}" data-jump-label="${o(v)}:L${l.firstChangedLine}" title="\u5728 ${o(a?.name||"IDE")} \u4E2D\u6253\u5F00\u5E76\u5B9A\u4F4D\u5230\u9996\u4E2A\u53D8\u66F4\u884C">\u6253\u5F00 \u2197</button>`;return`<div class="file-card ${l.isDeleted?"is-deleted":""} ${C?"":"is-collapsed"} ${h?"has-outline-open":""} ${Te?"no-hover-actions":""}">
            <div class="file-head" data-toggle-file="${o(l.path)}" title="${o(l.path)}\uFF08\u70B9\u51FB\u5C55\u5F00/\u6536\u8D77\u5185\u8054 Diff\uFF09">
              <div class="file-title-group">
                <span class="chevron">${$?"\u25BE":"\u25B8"}</span>
                <span class="status-letter ${b.cls}" title="${b.tip}">${b.letter}</span>
                <span class="file-name">${o(v)}</span>
                ${P?`<span class="file-dir-inline" title="${o(c)}">${o(P)}</span>`:""}
                ${r.scope==="git"&&l.touchedByAgent?'<span class="agent-tag" title="\u7531 Agent \u4FEE\u6539">AI</span>':""}
                ${l.isGenerated?'<span class="muted-badge">\u751F\u6210</span>':""}
              </div>
              <div class="file-rest-right">${Le}</div>
              ${oe?`<div class="file-hover-actions">${oe}</div>`:""}
            </div>
            ${je(r.scope,l)}
            ${$?Pe(r.scope,l,v,a):""}
          </div>`}).join(""):'<div class="empty">\u6B63\u5728\u626B\u63CF\u4ED3\u5E93\u4E0E\u53D8\u66F4\u2026</div>',m=e.filterQuery.trim().length>0,w=m?f.reduce((l,$)=>l+($.added||0),0):r.totalAdded,u=m?f.reduce((l,$)=>l+($.removed||0),0):r.totalRemoved,p=r.scope==="git"&&e.data?.diff?.diffTooLarge?'<div class="hint" style="padding:4px 6px;margin-bottom:6px;border-radius:6px;background:var(--jp-bg-2);border:1px solid var(--jp-border)">\u4ED3\u5E93\u53D8\u66F4\u8D85\u8FC7 12 MB\uFF0C\u5DF2\u5207\u6362\u6309\u6587\u4EF6\u61D2\u52A0\u8F7D\u6A21\u5F0F\uFF08\u70B9\u51FB\u4EFB\u610F\u6587\u4EF6\u67E5\u770B Diff\uFF09\u3002</div>':"";t.innerHTML=`
      ${p}
      <div class="summary-bar" style="margin-bottom:8px">
        <span>${f.length}${f.length!==r.allFiles.length?` / ${r.allFiles.length}`:""} \u4E2A\u6587\u4EF6 \xB7 \u60AC\u505C\u6587\u4EF6\u680F\u53EF\u9884\u89C8/Diff</span>
        <span><span class="add">+${w}</span> <span class="del">-${u}</span></span>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">${d}</div>
    `,De(t,n),s>0&&window.scrollTo(0,s)}function k(){ae();let t=document.getElementById("chrome-host");if(!t)return;let s=e.data?.ides||[],n=e.data?.diff||null,i=e.data?.turnView||null,a=e.data?.sessionView||null,r=U(),f=e.data?.recentWorkspaces||[],d=s.find(c=>c.id===e.selectedIde),m=e.workspace?e.workspace.split(/[\\/]/).filter(Boolean).pop():"\u672A\u9009\u62E9\u4ED3\u5E93",w=d?.running?"running":d?.installed?"installed":"",u=s.length?s.map(c=>{let v=c.running?" \xB7 \u8FD0\u884C\u4E2D":c.installed?"":" (\u672A\u88C5)";return`<option value="${o(c.id)}" ${e.selectedIde===c.id?"selected":""} ${c.installed?"":"disabled"}>${o(c.shortName||c.name)}${v}</option>`}).join(""):'<option value="">\u68C0\u6D4B IDE \u4E2D\u2026</option>',p=i?.totalFiles||0,l=a?.totalFiles||0,$=n?.codeFilesCount??n?.totalFiles??0,h=r.scope==="turn"&&i?.turnsMeta?.length>0?`<div class="turn-bar">
          <select class="turn-select" id="sel-turn" title="\u5207\u6362\u67E5\u770B\u672C\u6B21\u5BF9\u8BDD\u4E2D\u4E0D\u540C\u8F6E\u6B21\u7684 Agent \u6539\u52A8">
            ${[...i.turnsMeta].reverse().map((c,v)=>{let P=i.selectedTurn?.turnNumber===c.turnNumber,b=v===0?"\u6700\u65B0\u4E00\u8F6E":`\u7B2C ${c.turnNumber} \u8F6E`;return`<option value="${c.turnNumber}" ${P?"selected":""}>${b} \xB7 ${o(c.prompt)} (${c.fileCount} \u6587\u4EF6)</option>`}).join("")}
          </select>
        </div>`:"";t.innerHTML=`<div style="display:flex;flex-direction:column;gap:8px">
      <div class="topbar">
        <div class="topbar-left">
          <div class="ide-picker" title="${o(d?`${d.name} \xB7 ${d.cliPath||d.appPath||""}`:"\u9009\u62E9\u5916\u90E8 IDE")}">
            <span class="status-dot ${w}"></span>
            <select class="ide-select" id="sel-ide" aria-label="\u9009\u62E9\u76EE\u6807 IDE">${u}</select>
          </div>
          <span class="branch-pill" title="${o(e.workspace)}">${o(m)}${n?.branch?` \xB7 ${o(n.branch)}`:""}</span>
        </div>
        <div class="topbar-actions">
          <button class="icon-btn ${e.autoRefresh?"active":""}" id="btn-auto" title="${e.autoRefresh?"\u81EA\u52A8\u8F6E\u8BE2\u53D8\u66F4\u4E2D\uFF08\u70B9\u51FB\u6682\u505C\uFF09":"\u81EA\u52A8\u8F6E\u8BE2\u5DF2\u6682\u505C\uFF08\u70B9\u51FB\u5F00\u542F\uFF09"}">
            <span class="live-dot ${e.autoRefresh?"on":""}"></span>
          </button>
          <button class="icon-btn ${e.showWsEditor?"active":""}" id="btn-toggle-ws" title="\u5207\u6362\u4ED3\u5E93\u8DEF\u5F84">\u{1F4C1}</button>
          <button class="icon-btn ${e.showSettings?"active":""}" id="btn-toggle-settings" title="\u504F\u597D\u8BBE\u7F6E\u4E0E IDE \u6A21\u677F">\u2699</button>
          <button class="icon-btn" id="btn-refresh" ${e.loading?"disabled":""} title="\u7ACB\u5373\u5237\u65B0">\u21BB</button>
        </div>
      </div>

      ${e.showWsEditor?`<div class="card">
        <div class="ws-bar">
          <input class="ws-input" id="ws-input" value="${o(e.workspace)}" placeholder="/path/to/your/repo" list="ws-datalist" />
          <datalist id="ws-datalist">${f.map(c=>`<option value="${o(c)}"></option>`).join("")}</datalist>
          <button class="btn btn-primary" id="btn-ws-apply">\u5207\u6362</button>
        </div>
      </div>`:""}

      <div class="scope-tabs">
        <button class="scope-tab ${r.scope==="turn"?"active":""}" data-scope="turn" title="\u4EC5\u770B\u672C\u8F6E\u5BF9\u8BDD Agent \u521A\u6539\u7684\u4EE3\u7801">
          <span>\u672C\u8F6E\u6539\u52A8</span>
          <span class="scope-count">${p}</span>
        </button>
        <button class="scope-tab ${r.scope==="session"?"active":""}" data-scope="session" title="\u67E5\u770B\u672C\u6B21\u5BF9\u8BDD\u4E2D Agent \u4FEE\u6539\u8FC7\u7684\u6240\u6709\u6587\u4EF6">
          <span>\u672C\u6B21\u5BF9\u8BDD</span>
          <span class="scope-count">${l}</span>
        </button>
        <button class="scope-tab ${r.scope==="git"?"active":""}" data-scope="git" title="\u67E5\u770B\u6574\u4E2A\u4ED3\u5E93\u5F53\u524D\u7684 Git \u672A\u63D0\u4EA4 Diff">
          <span>Git \u53D8\u66F4</span>
          <span class="scope-count">${$}</span>
        </button>
      </div>

      ${h}
      ${e.showSettings?ke():""}
    </div>`;let C=document.getElementById("filter-input");C&&!E&&C.value!==e.filterQuery&&(C.value=e.filterQuery)}function D(){k(),y(),T()}function Ee(t){let s=t.querySelector("#filter-input");s&&(s.addEventListener("compositionstart",()=>{E=!0}),s.addEventListener("compositionend",n=>{E=!1,clearTimeout(B),e.filterQuery=n.target.value,y()}),s.addEventListener("input",n=>{n.isComposing||E||(e.filterQuery=n.target.value,clearTimeout(B),B=setTimeout(()=>y(),90))})),t.addEventListener("input",n=>{let i=n.target;if(!(i instanceof Element)||!e.settingsDraft)return;let a=i.getAttribute("data-draft-cli");if(a){e.settingsDraft.customCliPaths[a]=i.value;return}let r=i.getAttribute("data-draft-custom");r&&(e.settingsDraft.customIde[r]=i.value)}),t.addEventListener("change",n=>{let i=n.target;i&&(i.id==="sel-ide"&&i.value?me(i.value):i.id==="sel-turn"&&(e.selectedTurn=Number(i.value)||null,e.commentTarget=null,e.etag="",I({force:!0})))}),t.addEventListener("keydown",n=>{let i=n.target;if(i)if(i.id==="ws-input"&&n.key==="Enter"){let a=i.value.trim();a&&(e.showWsEditor=!1,I({workspaceOverride:a,force:!0}))}else i.id==="comment-textarea"&&((n.metaKey||n.ctrlKey)&&n.key==="Enter"?(n.preventDefault(),ee(i.value||"")):n.key==="Escape"&&(e.commentTarget=null,y()))}),t.addEventListener("click",async n=>{let i=n.target;if(!(i instanceof Element))return;let a=i.closest('button, [role="switch"], [data-toggle-file], [data-jump-file]');if(!a)return;if(a.id==="btn-refresh"){I({force:!0});return}if(a.id==="btn-auto"){e.autoRefresh=!e.autoRefresh,k();try{await L("/api/prefs",{autoRefresh:e.autoRefresh})}catch{}return}if(a.id==="btn-toggle-ws"){e.showWsEditor=!e.showWsEditor,k(),e.showWsEditor&&document.getElementById("ws-input")?.focus();return}if(a.id==="btn-toggle-settings"){e.showSettings?(e.showSettings=!1,e.settingsDraft=null,k()):ue();return}if(a.id==="btn-close-settings"||a.id==="btn-cancel-settings"){e.showSettings=!1,e.settingsDraft=null,k();return}if(a.id==="btn-toggle-cli-overrides"){e.showCliOverrides=!e.showCliOverrides,k();return}if(a.id==="btn-toggle-custom-ide"&&e.settingsDraft){e.settingsDraft.customIde.enabled=!e.settingsDraft.customIde.enabled,k();return}if(a.id==="btn-reset-settings"&&e.settingsDraft){let c={};for(let v of Object.keys(e.settingsDraft.customCliPaths||{}))c[v]="";for(let v of Object.keys(e.data?.prefs?.customCliPaths||{}))c[v]="";e.settingsDraft={defaultMode:"cli",jetbrainsProjectArg:"auto",customCliPaths:c,customIde:{enabled:!1,name:"\u81EA\u5B9A\u4E49 IDE",jumpCmd:"",diffCmd:""}},k(),g({ok:!0,text:"\u5DF2\u91CD\u7F6E\u4E3A\u9ED8\u8BA4\u914D\u7F6E\uFF0C\u70B9\u51FB\u300C\u4FDD\u5B58\u8BBE\u7F6E\u300D\u751F\u6548",cmd:""},{autoHideMs:3e3});return}if(a.id==="btn-save-settings"&&e.settingsDraft){let c=e.settingsDraft,v={};for(let[b,V]of Object.entries(c.customCliPaths||{}))v[b]=String(V||"").trim();let P={defaultMode:c.defaultMode,jetbrainsProjectArg:c.jetbrainsProjectArg,customCliPaths:v,customIde:{enabled:!!c.customIde.enabled,name:(c.customIde.name||"").trim()||"\u81EA\u5B9A\u4E49 IDE",jumpCmd:(c.customIde.jumpCmd||"").trim(),diffCmd:(c.customIde.diffCmd||"").trim()}};try{let b=await L("/api/prefs",P);e.mode=P.defaultMode,e.jetbrainsProjectArg=P.jetbrainsProjectArg,e.showSettings=!1,e.settingsDraft=null,e.data&&b.ides&&(e.data.ides=b.ides,e.data.prefs=b.prefs,Y(b.ides,e.data.recommendedIde)),b.invalidCliPaths?.length?g({ok:!1,text:`\u8BBE\u7F6E\u5DF2\u4FDD\u5B58\uFF0C\u4F46\u4EE5\u4E0B CLI \u8DEF\u5F84\u4E0D\u5B58\u5728\u6216\u4E0D\u53EF\u6267\u884C: ${b.invalidCliPaths.join(", ")}`,cmd:""},{autoHideMs:5500}):g({ok:!0,text:"\u8BBE\u7F6E\u5DF2\u4FDD\u5B58\u5E76\u7ACB\u5373\u751F\u6548",cmd:""},{autoHideMs:3e3}),D(),I({force:!0})}catch(b){g({ok:!1,text:`\u4FDD\u5B58\u5931\u8D25: ${b?.message||b}`,cmd:""})}return}let r=a.getAttribute("data-set-mode");if(r&&e.settingsDraft){e.settingsDraft.defaultMode=r,k();return}let f=a.getAttribute("data-set-jb");if(f&&e.settingsDraft){e.settingsDraft.jetbrainsProjectArg=f,k();return}let d=a.getAttribute("data-preset-ide");if(d&&_[d]&&e.settingsDraft){e.settingsDraft.customIde={...e.settingsDraft.customIde,enabled:!0,..._[d]},k();return}if(a.id==="btn-ws-apply"){let c=document.getElementById("ws-input")?.value?.trim();c&&(e.showWsEditor=!1,I({workspaceOverride:c,force:!0}));return}if(a.id==="btn-view-mode"){e.viewMode=e.viewMode==="diff"?"outline":"diff",e.collapsedByUser.clear(),e.expandedByUser.clear(),e.openOutlines.clear(),e.commentTarget=null,y();return}if(a.id==="btn-hide-noise"){e.hideNoise=!e.hideNoise,y();return}if(a.id==="btn-comment-cancel"){e.commentTarget=null,y();return}if(a.id==="btn-comment-send"){ee(document.getElementById("comment-textarea")?.value||"");return}let m=a.getAttribute("data-scope");if(m){e.scope=m,e.commentTarget=null,D();return}let w=a.getAttribute("data-comment-file");if(w){n.stopPropagation(),e.commentTarget={rowKey:a.getAttribute("data-comment-row")||"",absPath:w,relPath:a.getAttribute("data-comment-rel")||"",line:Number(a.getAttribute("data-comment-line"))||1,label:a.getAttribute("data-comment-label")||"",codeLine:a.getAttribute("data-comment-code")||""},y(),document.getElementById("comment-textarea")?.focus();return}let u=a.getAttribute("data-toggle-outline");if(u&&j.scopeInfo){n.stopPropagation();let c=A(j.scopeInfo.scope,u);e.openOutlines.has(c)?e.openOutlines.delete(c):e.openOutlines.add(c),y();return}let p=a.getAttribute("data-load-full");if(p&&j.scopeInfo){n.stopPropagation(),O(j.scopeInfo.scope,p,{full:!0,oldPath:a.getAttribute("data-load-old")||""});return}let l=a.getAttribute("data-ide-diff-rel");if(l){n.stopPropagation(),he(l,a.getAttribute("data-ide-diff-old")||"");return}let $=a.getAttribute("data-agy-file");if($){n.stopPropagation(),be($);return}let h=a.getAttribute("data-toggle-file");if(h&&j.scopeInfo){if(i.closest(".file-hover-actions"))return;let c=j.fileByPath.get(h);c&&pe(j.scopeInfo.scope,c);return}let C=a.getAttribute("data-jump-file");if(C){if(a.classList.contains("diff-line")&&J())return;n.stopPropagation(),ge(C,Number(a.getAttribute("data-jump-line"))||1,a.getAttribute("data-jump-label")||"")}})}typeof window.sidecar?.onWorkspaceChange=="function"&&window.sidecar.onWorkspaceChange(t=>{let s=Array.isArray(t)&&t[0]?q(t[0]):"";s&&s!==e.clientWorkspace&&(e.clientWorkspace=s,e.selectedTurn=null,e.etag="",I({workspaceOverride:s,force:!0}))});let ne=null;function W(){clearTimeout(ne);let t=document.hidden?15e3:2500;ne=setTimeout(async()=>{Z()&&await I({force:!1}),W()},t)}document.addEventListener("visibilitychange",()=>{!document.hidden&&Z()&&I({force:!1}),W()}),D(),(async()=>{try{if(typeof window.sidecar?.getWorkspaceUris=="function"){let t=await Promise.race([window.sidecar.getWorkspaceUris(),new Promise(s=>setTimeout(()=>s([]),500))]);Array.isArray(t)&&t[0]&&(e.clientWorkspace=q(t[0]))}}catch{}await I({workspaceOverride:e.clientWorkspace||void 0,force:!0}),W()})()})();})();
