import {
  generateChallenge,
  renderTilePng,
  tileRng,
  verifySelection,
  type Challenge,
  type ChallengeMode,
} from "./challenge.ts";
import { generatePhotoChallenge, renderPhotoTile } from "./coco.ts";

const PORT = Number(process.env.CAPTCHA_PORT ?? 4319);
const DEFAULT_MODE: ChallengeMode =
  process.env.CAPTCHA_MODE === "photo" ? "photo" : "shapes";

// id is the seed in hex → regenerate deterministically per mode, no state.
function challengeFromId(id: string, mode: ChallengeMode): Challenge {
  const seed = parseInt(id, 16);
  if (!Number.isFinite(seed)) throw new Error(`bad challenge id: ${id}`);
  return mode === "photo" ? generatePhotoChallenge(seed) : generateChallenge(seed);
}

const HTML = `<!doctype html>
<html><head><meta charset="utf-8"/>
<title>Toy Captcha</title>
<style>
  body { font-family: system-ui, sans-serif; background:#222; color:#eee;
         display:flex; flex-direction:column; align-items:center; padding:24px; }
  #goal { font-size:18px; margin:12px 0 18px; max-width:420px; text-align:center; }
  #grid { display:grid; grid-template-columns:repeat(3,140px); gap:8px; }
  .tile { width:140px; height:140px; padding:0; border:3px solid #555;
          border-radius:6px; background:#fff; cursor:pointer; overflow:hidden; }
  .tile img { width:100%; height:100%; display:block; }
  .tile.sel { border-color:#2ecc71; box-shadow:0 0 0 2px #2ecc71 inset; }
  #bar { margin-top:20px; display:flex; gap:12px; align-items:center; }
  button.act { padding:10px 18px; font-size:15px; border:none; border-radius:6px;
               cursor:pointer; background:#3498db; color:#fff; }
  button.act:disabled { opacity:.5; cursor:default; }
  #status { font-size:15px; min-height:20px; }
  .ok { color:#2ecc71; } .bad { color:#e74c3c; }
</style></head>
<body>
  <h2>Select all matching tiles</h2>
  <div id="goal">loading…</div>
  <div id="grid"></div>
  <div id="bar">
    <button class="act" id="verify">Verify</button>
    <button class="act" id="new" style="background:#666">New challenge</button>
    <span id="status"></span>
  </div>
<script>
let cur=null, sel=new Set();
const goalEl=document.getElementById('goal'), grid=document.getElementById('grid'),
      status=document.getElementById('status'),
      verifyBtn=document.getElementById('verify');
window.lastResult=null;
function render(){
  goalEl.textContent='Select '+cur.goal+'.';
  grid.innerHTML=''; sel.clear(); window.lastResult=null;
  for(const t of cur.tiles){
    const b=document.createElement('button'); b.className='tile';
    b.dataset.r=t.r; b.dataset.c=t.c;
    const img=document.createElement('img');
    img.src='/tile/'+cur.mode+'/'+cur.id+'/'+t.r+'/'+t.c+'.png';
    b.appendChild(img);
    b.onclick=()=>{ const k=t.r+','+t.c;
      if(sel.has(k)){sel.delete(k);b.classList.remove('sel')} else {sel.add(k);b.classList.add('sel')} };
    grid.appendChild(b);
  }
  status.textContent=''; status.className='';
}
async function load(seed){
  const u='/challenge'+(seed?('?seed='+seed):'');
  cur=window.cur=await (await fetch(u)).json(); render();
}
verifyBtn.onclick=async()=>{
  const res=await fetch('/verify',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({id:cur.id,mode:cur.mode,selection:[...sel]})}).then(r=>r.json());
  window.lastResult=res;
  status.textContent=res.passed?'✓ Passed':'✗ '+res.reason;
  status.className=res.passed?'ok':'bad';
};
document.getElementById('new').onclick=()=>load();
const p=new URLSearchParams(location.search); load(p.get('seed'));
</script>
</body></html>`;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function modeOf(url: URL): ChallengeMode {
  const m = url.searchParams.get("mode");
  return m === "photo" || m === "shapes" ? m : DEFAULT_MODE;
}

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname } = url;

    if (pathname === "/" || pathname === "/index.html") {
      return new Response(HTML, { headers: { "content-type": "text/html" } });
    }

    if (pathname === "/challenge") {
      const seedParam = url.searchParams.get("seed");
      const seed = seedParam ? parseInt(seedParam, 16) : undefined;
      const mode = modeOf(url);
      const ch = mode === "photo" ? generatePhotoChallenge(seed) : generateChallenge(seed);
      return json(ch);
    }

    // mode is part of the route so /tile can regenerate without extra state.
    const tileMatch = pathname.match(/^\/tile\/(shapes|photo)\/([0-9a-f]+)\/(\d)\/(\d)\.png$/);
    if (tileMatch) {
      const mode = tileMatch[1] as ChallengeMode;
      const id = tileMatch[2];
      const r = Number(tileMatch[3]);
      const c = Number(tileMatch[4]);
      const seed = parseInt(id!, 16);
      let png: Buffer;
      if (mode === "photo") {
        png = await renderPhotoTile(seed, r, c);
      } else {
        const ch = challengeFromId(id!, mode);
        const tile = ch.tiles.find((t) => t.r === r && t.c === c);
        if (!tile) return new Response("no such tile", { status: 404 });
        png = await renderTilePng(tile, tileRng(seed, r, c));
      }
      return new Response(new Uint8Array(png), {
        headers: { "content-type": "image/png" },
      });
    }

    if (pathname === "/verify") {
      const body = (await req.json()) as {
        id?: string;
        mode?: ChallengeMode;
        selection?: string[];
      };
      if (!body.id || !Array.isArray(body.selection)) {
        return json({ passed: false, reason: "bad request" }, 400);
      }
      const mode = body.mode ?? DEFAULT_MODE;
      try {
        const ch = challengeFromId(body.id, mode);
        const result = verifySelection(ch, body.selection);
        return json({ ...result, expected: ch.solution });
      } catch (e) {
        return json({ passed: false, reason: String(e) }, 400);
      }
    }

    return new Response("not found", { status: 404 });
  },
});

console.log(`captcha server: http://localhost:${server.port} (mode=${DEFAULT_MODE})`);
