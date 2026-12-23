/* ==========================================================================
   FlowScape — Pure Stage Keynote Controller
   Auto-scales 1600×900 stage cleanly to any projector · Zero web chrome
   ========================================================================== */

(() => {
  const deck = document.getElementById('deck');
  const slides = Array.from(document.querySelectorAll('.slide'));
  const total = slides.length;
  const progressEl = document.getElementById('stage-progress');
  const numEl = document.getElementById('slide-num');
  const videoEl = document.getElementById('demo-video');
  const gridModal = document.getElementById('rehearsal-grid');
  const gridCards = document.getElementById('rg-cards');

  const params = new URLSearchParams(location.search);
  const staticMode = params.get('static') === '1';

  let current = 0;
  let initialized = false;
  let mosaicTimers = [];

  /* ==================== Crisp 16:9 Stage Scaling ==================== */

  function fitStage() {
    const scale = Math.min(window.innerWidth / 1600, window.innerHeight / 900);
    deck.style.transform = `scale(${scale})`;
  }
  window.addEventListener('resize', fitStage);
  fitStage();

  /* ==================== P1 40-GPU Bauhaus Mosaic ==================== */

  const mosaicEl = document.getElementById('gpu-mosaic');
  const gpuSpecs = [
    ...Array(8).fill('var(--blue)'),
    ...Array(8).fill('var(--violet)'),
    ...Array(8).fill('#a78bfa'),
    ...Array(4).fill('var(--yellow-bright)'),
    ...Array(8).fill('var(--mint)'),
    ...Array(4).fill('var(--coral)'),
  ];
  const gpuTiles = gpuSpecs.map((bg) => {
    const tile = document.createElement('div');
    tile.className = 'gpu-tile';
    tile.style.background = bg;
    mosaicEl.appendChild(tile);
    return tile;
  });

  function lightMosaic() {
    mosaicTimers.forEach((t) => clearTimeout(t));
    mosaicTimers = [];
    const reduced = staticMode || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    gpuTiles.forEach((tile, i) => {
      tile.classList.remove('lit');
      if (reduced) {
        tile.classList.add('lit');
      } else {
        mosaicTimers.push(setTimeout(() => tile.classList.add('lit'), 18 * i + 120));
      }
    });
  }

  /* ==================== P11 Clean Swiss Horizontal Bar Chart ==================== */

  const barData = [
    { name: '普通工作日', hcfs: 0.784, base: 0.742, bLabel: 'DRF', fcfs: 0.441, win: true },
    { name: 'NLP 刷屏', hcfs: 0.759, base: 0.714, bLabel: 'Stride', fcfs: 0.288, win: true },
    { name: 'DDL 来袭', hcfs: 0.794, base: 0.711, bLabel: 'DRF', fcfs: 0.497, win: true },
    { name: '昼夜潮汐', hcfs: 0.722, base: 0.668, bLabel: 'Fair', fcfs: 0.359, win: true },
    { name: '节点故障', hcfs: 0.769, base: 0.741, bLabel: 'DRF', fcfs: 0.430, win: true },
    { name: '异构集群*', hcfs: 0.277, base: 0.289, bLabel: 'DRF', fcfs: 0.235, win: false },
  ];

  function buildBarChart() {
    const host = document.getElementById('swiss-bar-chart');
    const rowH = 68;
    const h = barData.length * rowH + 14;
    const maxW = 540;
    let svg = `<svg viewBox="0 0 820 ${h}" style="width:100%; height:auto;">`;
    barData.forEach((d, idx) => {
      const y = 10 + idx * rowH;
      const wH = Math.round(d.hcfs * maxW);
      const wB = Math.round(d.base * maxW);
      const wF = Math.round(d.fcfs * maxW);
      const hFill = d.win ? '#00b377' : '#ffb800';
      svg += `<text x="128" y="${y + 32}" text-anchor="end" fill="#111318" font-size="18" font-weight="800">${d.name}</text>`;
      svg += `<rect x="146" y="${y + 4}" width="${maxW}" height="52" rx="10" fill="#f1ece3"/>`;
      // HCFS bar
      svg += `<rect class="bar-anim" style="animation-delay:${idx * 0.06}s" x="146" y="${y + 7}" width="${wH}" height="16" rx="6" fill="${hFill}"/>`;
      svg += `<text x="${156 + wH}" y="${y + 20}" fill="${d.win ? '#008c5c' : '#b87d00'}" font-size="16" font-weight="900" class="mono">${d.hcfs.toFixed(3)}</text>`;
      // Best baseline bar
      svg += `<rect class="bar-anim" style="animation-delay:${idx * 0.06 + 0.08}s" x="146" y="${y + 26}" width="${wB}" height="12" rx="5" fill="#1d4ed8"/>`;
      svg += `<text x="${156 + wB}" y="${y + 37}" fill="#1d4ed8" font-size="14" font-weight="700" class="mono">${d.base.toFixed(3)} ${d.bLabel}</text>`;
      // FCFS bar
      svg += `<rect class="bar-anim" style="animation-delay:${idx * 0.06 + 0.14}s" x="146" y="${y + 41}" width="${wF}" height="11" rx="5" fill="#ff4d2e"/>`;
      svg += `<text x="${156 + wF}" y="${y + 51}" fill="#d9381e" font-size="13.5" font-weight="700" class="mono">${d.fcfs.toFixed(3)}</text>`;
    });
    svg += `</svg>`;
    host.innerHTML = svg;
  }
  buildBarChart();

  /* ==================== Slide Transitions ==================== */

  function goTo(oneBased) {
    const idx = Math.max(0, Math.min(total - 1, oneBased - 1));
    if (initialized && idx === current) return;
    initialized = true;

    slides.forEach((s, i) => {
      s.classList.remove('active', 'prev');
      if (i < idx) s.classList.add('prev');
      if (i === idx) s.classList.add('active');
    });
    current = idx;

    if (idx !== 2 && videoEl && !videoEl.paused) {
      videoEl.pause();
    }

    const active = slides[current];
    const isDark = active.dataset.theme === 'dark';
    numEl.className = `slide-num ${isDark ? 'on-dark' : 'on-light'}`;
    numEl.textContent = `${String(current + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
    progressEl.style.width = `${((current + 1) / total) * 100}%`;
    try { history.replaceState(null, '', `#slide-${current + 1}`); } catch {}

    if (current === 0) lightMosaic();
  }

  /* ==================== Presenter Navigation (Invisible & Natural) ==================== */

  function toggleGrid() {
    if (gridModal.classList.contains('open')) {
      gridModal.classList.remove('open');
      return;
    }
    gridCards.innerHTML = '';
    slides.forEach((s, i) => {
      const b = document.createElement('button');
      b.className = `rg-card${i === current ? ' current' : ''}`;
      b.innerHTML = `<div class="mono" style="font-size:13px; color:#ffd43b; font-weight:800;">P${String(i + 1).padStart(2, '0')}</div>
        <div style="font-size:15px; font-weight:700; margin-top:6px; line-height:1.4;">${s.dataset.title || ''}</div>`;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        gridModal.classList.remove('open');
        goTo(i + 1);
      });
      gridCards.appendChild(b);
    });
    gridModal.classList.add('open');
  }

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') { gridModal.classList.remove('open'); return; }
    if (e.key === 'g' || e.key === 'G') { toggleGrid(); return; }
    if (gridModal.classList.contains('open')) return;

    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'Enter') {
      e.preventDefault();
      goTo(current + 2);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Backspace') {
      e.preventDefault();
      goTo(current);
    } else if (e.key === ' ') {
      if (e.target?.tagName === 'VIDEO') return;
      e.preventDefault();
      if (current === 2 && videoEl) {
        if (videoEl.paused) videoEl.play().catch(() => {});
        else videoEl.pause();
      } else {
        goTo(current + 2);
      }
    } else if (e.key === 'p' || e.key === 'P') {
      if (current === 2 && videoEl) {
        if (videoEl.paused) videoEl.play().catch(() => {});
        else videoEl.pause();
      }
    } else if (e.key === 'f' || e.key === 'F') {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
      else document.exitFullscreen?.().catch(() => {});
    } else if (['1', '2', '3', '4', '5'].includes(e.key)) {
      const jump = { 1: 1, 2: 4, 3: 8, 4: 13, 5: 15 };
      goTo(jump[e.key]);
    }
  });

  // Click right/left edge on empty canvas to advance/back (like Keynote)
  deck.addEventListener('click', (e) => {
    if (e.target.closest('video') || gridModal.classList.contains('open')) return;
    const rect = deck.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    if (relX < 0.22) goTo(current);
    else goTo(current + 2);
  });

  /* ==================== Init ==================== */

  if (staticMode) deck.classList.add('instant');

  const m = location.hash.match(/slide-(\d+)/);
  const startSlide = m ? Number(m[1]) : 1;
  if (!staticMode) {
    deck.classList.add('instant');
    goTo(startSlide);
    requestAnimationFrame(() => deck.classList.remove('instant'));
  } else {
    goTo(startSlide);
  }
})();
