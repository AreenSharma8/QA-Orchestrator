/** Injected into the page (watch mode always; otherwise only while a panel screenshot is taken).
 *  Right-hand "tester view" on wide windows, bottom strip on narrow (tablet/mobile) viewports.
 *  Tabs: steps / network / console / bugs. State comes from localStorage.__qa (pushed by the runner). */
export const PANEL_JS = `(function(){
  function esc(t){return String(t==null?"":t).replace(/[&<>]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;"}[c];});}
  function col(s){return s==="ok"?"#3fb950":s==="fail"?"#f85149":s==="warn"?"#d29922":"#58a6ff";}
  function stat(n){return n===0?"#f85149":n>=500?"#f85149":n>=400?"#d29922":n<0?"#8b949e":"#3fb950";}
  function render(){
    try{
      var raw=localStorage.getItem("__qa"); var s=raw?JSON.parse(raw):null;
      var p=document.getElementById("__qa_panel"); var root=document.documentElement;
      if(!s||!s.show){ if(p) p.remove(); root.style.marginRight=""; root.style.marginBottom=""; return; }
      var wide=window.innerWidth>=1000;
      if(!p){p=document.createElement("div");p.id="__qa_panel";root.appendChild(p);}
      p.style.cssText="position:fixed;z-index:2147483647;background:#0d1117;color:#e6edf3;font:12px/1.45 system-ui,sans-serif;overflow:auto;box-sizing:border-box;padding:8px 10px;"+
        (wide?"top:0;right:0;width:360px;height:100vh;border-left:3px solid #2f81f7;":"left:0;right:0;bottom:0;height:190px;border-top:3px solid #2f81f7;");
      root.style.marginRight=wide?"360px":""; root.style.marginBottom=wide?"":"190px";
      var tabs=["steps","network","console","bugs"], tab=s.tab||"steps";
      var h='<div style="font-weight:700;color:#58a6ff">QA TESTER VIEW</div><div style="margin:4px 0"><b style="color:#d2a8ff">'+esc(s.tc)+'</b> '+esc(s.title)+'</div>';
      if(s.decision) h+='<div style="background:#1f6feb44;padding:5px;border-radius:4px;margin:4px 0"><b>Decision:</b> '+esc(s.decision)+'</div>';
      h+='<div style="margin:6px 0">'+tabs.map(function(t){var n=t==="network"?(s.net||[]).length:t==="console"?(s.con||[]).length:t==="bugs"?(s.bugs||[]).length:(s.steps||[]).length;
        return '<span style="padding:2px 8px;margin-right:4px;border-radius:10px;'+(t===tab?'background:#2f81f7;color:#fff;font-weight:700':'background:#21262d;color:#8b949e')+'">'+t.toUpperCase()+' '+n+'</span>';}).join("")+'</div>';
      if(tab==="steps"){ (s.steps||[]).slice(-12).forEach(function(x){h+='<div style="margin:2px 0"><span style="color:'+col(x.s)+';font-weight:700">'+(x.s==="ok"?"PASS":x.s==="fail"?"FAIL":x.s==="warn"?"SKIP":"...")+'</span> '+esc(x.t)+'</div>';}); }
      if(tab==="network"){ h+='<div style="color:#8b949e">STATUS METHOD URL (ms)</div>'; (s.net||[]).slice(-18).forEach(function(r){h+='<div style="margin:2px 0;word-break:break-all"><b style="color:'+stat(r.status)+'">'+(r.status===0?"FAILED":r.status===-1?"BLOCKED":r.status===-2?"ABORTED":r.status)+'</b> '+esc(r.method)+' '+esc(r.url)+' <span style="color:#8b949e">'+r.ms+'ms</span></div>';}); }
      if(tab==="console"){ var c=s.con||[]; if(!c.length) h+='<div style="color:#8b949e">no console errors or warnings</div>'; c.slice(-12).forEach(function(m){h+='<div style="margin:3px 0;word-break:break-word;border-left:3px solid '+(m.t==="warning"?"#d29922":"#f85149")+';padding-left:6px"><b>'+esc(m.t)+'</b> '+esc(m.m)+'</div>';}); }
      if(tab==="bugs"){ var b=s.bugs||[]; if(!b.length) h+='<div style="color:#8b949e">no bugs found yet</div>'; b.slice(-14).forEach(function(x){h+='<div style="margin:3px 0;border-left:3px solid '+(x.sev==="high"||x.sev==="critical"?"#f85149":x.sev==="medium"?"#d29922":"#58a6ff")+';padding-left:6px"><b>'+esc(x.sev)+'</b> '+esc(x.t)+'</div>';}); }
      p.innerHTML=h;
    }catch(e){}
  }
  window.__qaRender=render; document.addEventListener("DOMContentLoaded",render); setInterval(render,700); window.addEventListener("resize",render);
})();`;
