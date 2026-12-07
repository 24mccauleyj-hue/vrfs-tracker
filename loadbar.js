/* VRFS Tracker loading bar.
   Drop this next to index.html (index.html already has <script src="/loadbar.js"></script>).
   - Shows a themed bar while a club is loading.
   - Reads the server's /api/status for REAL warm-up progress (done / total standings loaded).
   - Waits through the server's 503 "Warming up" replies instead of showing an error.
   - Until the server reports a total (or while a sleeping host wakes up), it eases toward ~92% as an estimate. */
(function () {
  const css = `
#loadbox{position:relative;overflow:hidden;margin:22px 0;padding:18px 20px 20px;border-radius:16px;border:1px solid var(--line);
  background:linear-gradient(180deg,rgba(24,31,44,.8),rgba(13,18,27,.8));backdrop-filter:blur(6px);box-shadow:0 18px 40px -26px #000;animation:drop .3s ease-out}
#loadbox[hidden]{display:none}
#loadbox::before{content:"";position:absolute;left:0;top:18px;bottom:18px;width:3px;border-radius:0 3px 3px 0;background:var(--red)}
#loadbox .lb-top{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:12px}
#loadbox .lb-label{font:italic 800 clamp(22px,4vw,30px)/1 var(--disp);display:flex;align-items:center;gap:10px}
#loadbox .lb-pct{font:italic 800 30px/1 var(--disp);color:#ff5050;text-shadow:0 0 24px rgba(255,45,45,.5);font-variant-numeric:tabular-nums}
#loadbox .lb-track{position:relative;height:16px;border-radius:9px;background:#1a2230;overflow:hidden;border:1px solid var(--line)}
#loadbox .lb-fill{position:relative;height:100%;width:0;border-radius:9px;background:linear-gradient(90deg,#c40000,#ff4d4d);box-shadow:0 0 18px rgba(255,45,45,.6);overflow:hidden}
#loadbox .lb-fill::after{content:"";position:absolute;inset:0;background:linear-gradient(110deg,transparent 30%,rgba(255,255,255,.4) 50%,transparent 70%);transform:translateX(-120%);animation:lbshine 1.4s linear infinite}
#loadbox .lb-note{margin:10px 0 0;color:var(--mute);font-size:14px}
@keyframes lbshine{to{transform:translateX(120%)}}
`;
  const st = document.createElement("style");
  st.textContent = css;
  document.head.appendChild(st);

  const orig = window.fetch.bind(window);
  let box = null, cur = null;

  function ensureBox() {
    if (box) return box;
    const out = document.getElementById("out");
    box = document.createElement("div");
    box.id = "loadbox";
    box.hidden = true;
    box.setAttribute("role", "progressbar");
    box.setAttribute("aria-valuemin", "0");
    box.setAttribute("aria-valuemax", "100");
    box.innerHTML =
      '<div class="lb-top"><span class="lb-label"><span class="dot"></span><span class="lb-text">Loading</span></span><span class="lb-pct">0%</span></div>' +
      '<div class="lb-track"><div class="lb-fill"></div></div>' +
      '<p class="lb-note">Fetching live data from the VRFS servers. This can take up to a minute.</p>';
    out.parentNode.insertBefore(box, out);
    return box;
  }

  // Only show for a real club load (not the silent 30s refresh, not the "compare" box)
  function shouldShow(id) {
    const out = document.getElementById("out");
    if (!out) return false;
    let cid = null, loaded = null;
    try { cid = clubId; } catch (e) {}
    try { loaded = D && D.clubId; } catch (e) {}
    if (String(cid) !== String(id)) return false;         // compare lookup, leave alone
    if (!out.children.length) return true;                 // first load
    return String(loaded) !== String(id);                  // switching to another club
  }

  function startBar(id) {
    if (cur) cur.stop();
    const b = ensureBox();
    const out = document.getElementById("out");
    out.innerHTML = "";
    out.classList.remove("go");
    const fill = b.querySelector(".lb-fill"), pctEl = b.querySelector(".lb-pct"), txt = b.querySelector(".lb-text");
    b.hidden = false;

    let p = 0, real = false, realP = 0, realLabel = "", stageName = "", finished = false, raf = 0, poll = 0;
    const t0 = performance.now();

    function stageLabel(v) {
      if (real && realLabel) return realLabel;
      if (stageName) return stageName;
      if (v < 20) return "Connecting to VRFS servers";
      if (v < 55) return "Fetching tournaments";
      if (v < 85) return "Crunching the stats";
      return "Almost there";
    }

    function frame() {
      const t = (performance.now() - t0) / 1000;
      let target;
      if (finished) target = 100;
      else if (real) target = realP;
      else target = 92 * (1 - Math.exp(-t / 14));        // eases toward 92% over ~30-40s
      p += (target - p) * (finished ? 0.35 : 0.1);
      if (p > 99.6) p = 100;
      fill.style.width = p + "%";
      pctEl.textContent = Math.round(p) + "%";
      b.setAttribute("aria-valuenow", Math.round(p));
      txt.textContent = finished ? "Done" : stageLabel(p);
      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);

    poll = setInterval(() => {
      if (finished) return;
      orig("/api/status", { cache: "no-store" })
        .then(r => r.json())
        .then(j => {
          const pr = j && j.progress;
          if (!pr || j.ready) return;
          if (pr.stage && pr.stage !== "ready" && pr.stage !== "starting") stageName = pr.stage;
          if (pr.total > 0) {
            real = true;
            realP = Math.min(97, (pr.done / pr.total) * 100);
            realLabel = (pr.stage || "Loading") + " (" + pr.done + " of " + pr.total + ")";
          }
        })
        .catch(() => { /* host may still be waking up, keep trying */ });
    }, 500);

    function stop() {
      cancelAnimationFrame(raf);
      clearInterval(poll);
      b.hidden = true;
      if (cur === api) cur = null;
    }
    const api = {
      stop,
      finish() {
        finished = true;
        clearInterval(poll);
        return new Promise(res => setTimeout(() => { res(); setTimeout(stop, 250); }, 450));
      },
    };
    cur = api;
    return api;
  }

  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const m = url.match(/^\/api\/team\/([^/?#]+)/);
    if (!m || !shouldShow(decodeURIComponent(m[1]))) return orig(input, init);
    const bar = startBar(decodeURIComponent(m[1]));
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    return (async () => {
      try {
        let r = await orig(input, init);
        // Server is still warming up (503): keep the bar going and retry until it is ready
        const t0 = Date.now();
        while (r.status === 503 && Date.now() - t0 < 180000) {
          let warming = false;
          try { warming = !!(await r.clone().json()).warming; } catch (e) {}
          if (!warming) break;
          await sleep(1500);
          r = await orig(input, init);
        }
        await bar.finish();
        return r;
      } catch (e) {
        bar.stop();
        throw e;
      }
    })();
  };
})();