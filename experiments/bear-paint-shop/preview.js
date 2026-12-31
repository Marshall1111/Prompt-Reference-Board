(() => {
  const flow = window.BearShop;
  const assets = 'miniprogram/assets/';
  const live = location.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(location.hostname);
  const stage = document.getElementById('stage');
  const stageShell = stage.parentElement;
  const scene = stage.querySelector('.scene');
  const walker = stage.querySelector('.walker');
  const glow = stage.querySelector('.glow');
  const doorway = stage.querySelector('.open-door');
  const portal = stageShell.querySelector('.portal');
  const card = portal.querySelector('.portal-card');
  const parcel = card.querySelector('img');
  const dialogue = document.getElementById('dialogue');
  const controls = document.getElementById('controls');
  const input = document.getElementById('photo-input');
  const dialog = document.getElementById('preview-dialog');
  const large = document.getElementById('large-painting');
  let state = 'welcome', styleIndex = 0, turn = 0;
  let photo = '', result = '', heldScene = '', error = '', demo = false;
  let ticket = '', pendingFile = null, styleId = '', styleName = '', retryStyle, catalog = null, catalogError = '';
  const choreography = { send: 1660, receipt: 820, walk: flow.WALK_MS, lamp: 320, return: 740, receive: 1450 };
  for (const [name, duration] of Object.entries(choreography)) stageShell.style.setProperty('--' + name + '-ms', duration + 'ms');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const motion = (beat) => delay(reducedMotion.matches ? (beat === 'receipt' ? 380 : 35) : choreography[beat]);
  const liveFrames = {
    'photo-ready': 'welcome', sending: 'welcome', received: 'recommendation',
    returning: 'walking', ready: 'delivery', receiving: 'delivery-hold',
    delivery: 'delivery-hold', library: 'delivery-hold',
  };

  if (live) {
    stageShell.dataset.live = '';
    portal.hidden = false;
    document.getElementById('mode-badge').textContent = '真实 API';
    document.getElementById('mode-note').textContent = '联机试玩 · 点击发送或重画才会把原照发给图像生成服务。不调用正式小程序的订单或支付。';
  }
  parcel.addEventListener('error', () => { parcel.hidden = true; });

  function dropTicket(id) {
    if (id) fetch(`/api/shop/session/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
  }

  async function shopRequest(path, options) {
    let response;
    try { response = await fetch(`/api/shop/${path}`, options); }
    catch { throw new Error('没连上本机画店，请确认试玩服务还在运行。'); }
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw Object.assign(new Error(body.message || '小熊暂时没有连上服务，请重试。'), { status: response.status });
    }
    return response;
  }

  const loadImage = async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  };

  function animateRoom(image) {
    function layer(selector, left, top) {
      const canvas = stage.querySelector(selector);
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.imageSmoothingEnabled = false;
      return { ctx, left, top, clear: () => ctx?.clearRect(0, 0, canvas.width, canvas.height) };
    }
    const plant = layer('.plant-motion', 8, 10);
    const trees = layer('.tree-motion', 125, 126);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let clock = 0, last = -Infinity;

    // Remap three slices of each row so the leaf cluster moves with the
    // breeze, but each side meets its original pixels at a fixed boundary.
    function bend({ ctx, left, top }, x0, x1, x2, x3, y0, peak, y1, amount) {
      if (!ctx) return;
      for (let y = y0; y < y1; y++) {
        const taper = y < peak ? (y - y0) / (peak - y0) : (y1 - y) / (y1 - peak);
        const dx = Math.round(amount * taper * taper * (3 - 2 * taper));
        if (!dx) continue;
        const row = y - top;
        ctx.drawImage(image, x0, y, x1 - x0, 1, x0 - left, row, x1 - x0 + dx, 1);
        ctx.drawImage(image, x1, y, x2 - x1, 1, x1 - left + dx, row, x2 - x1, 1);
        ctx.drawImage(image, x2, y, x3 - x2, 1, x2 - left + dx, row, x3 - x2 - dx, 1);
      }
    }

    function swayTrees(phase) {
      const wind = Math.sin(phase);
      const next = Math.sin(phase - .8);
      bend(trees, 128, 136, 154, 174, 128, 139, 148, 2.8 * wind);
      // Only move the visible trees. The bear can cover much of the two
      // lower panes at the counter, and the crossbars never move.
      if (['welcome', 'photo-ready', 'sending', 'received', 'peeking', 'failed', 'recommendation'].includes(state)) {
        bend(trees, 247, 254, 266, 275, 158, 169, 182, 2.7 * next);
        return;
      }
      bend(trees, 128, 136, 178, 193, 158, 167, 183, 3.2 * wind);
      bend(trees, 213, 229, 259, 275, 158, 173, 183, 3.1 * next);
      bend(trees, 128, 138, 176, 193, 195, 207, 225, 1.9 * next);
      bend(trees, 213, 222, 252, 273, 195, 209, 225, 2.1 * wind);
    }

    function animate(time) {
      if (image.complete && image.naturalWidth === 480 && image.naturalHeight === 375 && time - last >= 72) {
        const breeze = time * Math.PI * 2 / 6200;
        plant.clear();
        trees.clear();
        bend(plant, 8, 16, 82, 92, 10, 21, 43, 2.5 * Math.sin(breeze)); // Leaf crown
        bend(plant, 65, 73, 83, 92, 38, 52, 63, 2 * Math.sin(breeze - .55)); // Right branch
        bend(plant, 8, 17, 30, 39, 43, 80, 96, 3.5 * Math.sin(breeze - 1)); // Trailing vine
        swayTrees(time * Math.PI * 2 / 5300 - .6);
        last = time;
      }
      clock = requestAnimationFrame(animate);
    }

    function refresh() {
      cancelAnimationFrame(clock);
      plant.clear();
      trees.clear();
      last = -Infinity;
      if (!reduced.matches && !document.hidden) clock = requestAnimationFrame(animate);
    }

    image.addEventListener('load', refresh);
    reduced.addEventListener('change', refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
  }

  animateRoom(scene);

  const holdSources = location.protocol === 'file:' ? window.BearShopOfflineLayers :
    ['delivery-hold.webp', 'delivery-grip.png'].map((path) => assets + path);
  const holdAssets = Promise.all(holdSources.map(loadImage)).catch(() => null);
  for (const path of ['recommendation.webp', 'walking.webp', 'drawing.webp', 'delivery.webp', 'photo.webp', ...flow.STYLES.map((style) => style.sample)]) {
    const image = new Image();
    image.src = assets + path;
  }

  const el = (tag, cls, content) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (content) node.textContent = content;
    return node;
  };
  const button = (label, cls, handler) => {
    const node = el('button', cls, label);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  };
  const picture = (url, alt) => {
    const node = el('img');
    node.src = url;
    node.alt = alt;
    return node;
  };
  const figure = (url, label) => {
    const node = el('figure');
    node.append(picture(url, ''), el('figcaption', '', label));
    return node;
  };

  function repairPanel() {
    if (!error) return;
    const issue = el('p', 'error', error);
    issue.setAttribute('role', 'alert');
    controls.append(issue);
    if (ticket) controls.append(button('重试这次转绘', 'secondary full', () => paintLive(retryStyle)));
  }

  async function openLibrary() {
    const job = turn;
    catalogError = '';
    show('library', true);
    if (catalog) return;
    try {
      const payload = await shopRequest('styles').then((response) => response.json());
      if (!Array.isArray(payload.items)) throw new Error('暂时打不开风格库，请重试。');
      catalog = payload.items;
    } catch (problem) {
      if (job === turn) catalogError = problem.message;
    }
    if (job === turn && state === 'library') show('library', true);
  }

  function styleLibrary() {
    const heading = el('h2', 'library-title', catalog ? `抽卡风格库 · ${catalog.length} 款` : '抽卡风格库');
    heading.dataset.focus = '';
    heading.tabIndex = -1;
    const back = button('返回画作', 'text-button', () => show('delivery', true));
    controls.append(heading);
    if (!catalog) {
      controls.append(el('p', catalogError ? 'error' : 'service-note', catalogError || '小熊在翻风格册……'));
      if (catalogError) controls.append(button('重新打开风格库', 'secondary full', openLibrary));
      controls.append(back);
      return;
    }

    let picked = null;
    const search = el('input', 'style-search');
    search.type = 'search';
    search.placeholder = '搜风格名或标签，比如「水彩」';
    search.setAttribute('aria-label', '搜索风格');
    const count = el('p', 'service-note');
    count.setAttribute('role', 'status');
    const grid = el('div', 'style-grid');
    grid.setAttribute('aria-label', '参与抽卡的风格');
    const selected = el('p', 'style-selection', '先挑一款喜欢的，再开始重画。');
    selected.setAttribute('role', 'status');
    const draw = button('用这个风格重画', 'primary full', () => { if (picked) paintLive(picked.id); });
    draw.disabled = true;
    const subjects = { both: '通用', person: '人像', pet: '宠物' };

    function renderStyles() {
      const query = search.value.trim().toLocaleLowerCase();
      const matches = catalog.filter((style) => !query || [style.name, ...style.tags, subjects[style.subject]].some((value) => value?.toLocaleLowerCase().includes(query)));
      count.textContent = query ? `找到 ${matches.length} / ${catalog.length} 款` : '展示所有参与抽卡的风格。';
      const cards = matches.map((style) => {
        const card = button('', 'style-card', () => {
          picked = style;
          grid.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
          card.setAttribute('aria-pressed', 'true');
          selected.textContent = `已选：${style.name}`;
          draw.disabled = false;
        });
        card.setAttribute('aria-pressed', String(picked?.id === style.id));
        card.setAttribute('aria-label', style.name);
        const sample = style.sample ? picture(style.sample, '') : el('span', 'style-placeholder', '暂无样图');
        if (style.sample) { sample.loading = 'lazy'; sample.decoding = 'async'; }
        card.append(sample, el('span', 'style-name', style.name), el('span', 'style-kind', style.id === styleId ? '当前画风' : subjects[style.subject]));
        return card;
      });
      grid.replaceChildren(...(cards.length ? cards : [el('p', 'service-note', '没有匹配的风格，试试别的词。')]));
      grid.scrollTop = 0;
    }
    search.addEventListener('input', renderStyles);
    controls.append(search, count, grid, selected, draw, back);
    renderStyles();
  }

  function show(screen, focus = false) {
    state = screen;
    const view = flow.describe(state === 'library' ? 'delivery' : state === 'failed' ? 'peeking' : state, live ? 0 : styleIndex);
    stage.dataset.state = state;
    stageShell.dataset.phase = state;
    const showingHeldArt = live ? screen === 'ready' : screen === 'delivery';
    const frame = showingHeldArt && heldScene ? heldScene : assets + ((live && liveFrames[screen]) || view.frame) + '.webp';
    if (scene.getAttribute('src') !== frame) scene.src = frame;
    walker.hidden = state !== 'walking' && state !== 'returning';
    doorway.hidden = state !== 'returning';
    glow.hidden = state !== 'drawing';
    const parcelSource = state === 'receiving' ? result : ['photo-ready', 'sending'].includes(state) ? photo : '';
    card.hidden = !parcelSource;
    if (parcelSource !== (parcel.getAttribute('src') || '')) {
      parcel.hidden = false;
      if (parcelSource) parcel.src = parcelSource;
      else parcel.removeAttribute('src');
    }
    dialogue.textContent = view.line || '';
    controls.replaceChildren();

    if (state === 'welcome') {
      const drop = button('把照片交给我', 'drop', () => input.click());
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('viewBox', '0 0 32 27');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '<path d="M3 3h25v21H3z M4 20l7-8 5 4 4-3 7 7" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="22" cy="9" r="2.1" fill="currentColor"/>';
      drop.prepend(icon);
      if (live) controls.append(el('p', 'upload-note', '先选一张照片，准备好再发给小熊。'));
      controls.append(drop, button('选择照片', 'primary full', () => input.click()),
        button(live ? '用小猫照片试画' : '先用小猫照片试试', 'text-button', () =>
          live ? stagePhoto() : admit(assets + 'photo.webp', true)));
      if (error) controls.append(el('p', 'error', error));
    } else if (state === 'photo-ready') {
      dialogue.textContent = '照片准备好啦，按一下就能送到柜台。';
      controls.append(el('p', 'upload-note', '已选照片 · 尚未发送'), button('发给小熊', 'primary full', () => paintLive(undefined, true)),
        button('换一张照片', 'text-button', () => input.click()));
      repairPanel();
    } else if (state === 'sending') {
      dialogue.textContent = '传送口打开啦！';
      controls.append(el('p', 'portal-note', '正在把照片送进画店……'));
    } else if (state === 'received') {
      dialogue.textContent = '收到，交给我吧！';
      controls.append(el('p', 'portal-note', '小熊接住了你的照片。'));
    } else if (state === 'returning') {
      dialogue.textContent = '听，有脚步声！';
      controls.append(el('p', 'portal-note', '小熊从后屋跑出来了……'));
    } else if (state === 'ready') {
      dialogue.textContent = '画好啦，你看看！';
      controls.append(el('p', 'portal-note', '小熊把画带出来了，按一下就能接收。'),
        button('接收', 'primary full', receivePainting));
    } else if (state === 'receiving') {
      dialogue.textContent = '小心接好哦！';
      controls.append(el('p', 'portal-note', '画作正在从传送口出来……'));
    } else if (state === 'failed') {
      dialogue.textContent = '这张画还没画好。';
      repairPanel();
      controls.append(button('换一张照片', 'text-button', reset));
    } else if (state === 'library') {
      dialogue.textContent = '自己挑呀？来翻翻店里的风格册。';
      styleLibrary();
    } else if (state === 'recommendation') {
      const { style } = view;
      const samples = el('div', 'samples');
      samples.append(figure(photo, '你的照片'), figure(assets + style.sample, '画风示例 · ' + style.name));
      const options = el('div', 'options');
      const changeStyle = button('换个画风', 'secondary', () => {
        styleIndex = (styleIndex + 1) % flow.STYLES.length;
        error = '';
        show('recommendation');
        controls.querySelector('.secondary').focus();
      });
      options.append(changeStyle, button('就画这个', 'primary', confirm));
      controls.append(samples, options, button('换一张照片', 'text-button', reset));
      if (error) controls.append(el('p', 'error', error));
    } else if (state === 'delivery') {
      if (live) dialogue.textContent = '这张画归你啦！';
      const art = button('', 'painting', () => { large.src = result; dialog.showModal(); });
      art.setAttribute('aria-label', '放大画作');
      const painting = picture(result, '小熊画好的画');
      const fitFrame = () => {
        if (painting.naturalWidth && painting.naturalHeight) art.style.setProperty('--painting-ratio', painting.naturalWidth / painting.naturalHeight);
      };
      painting.addEventListener('load', fitFrame);
      fitFrame();
      art.append(painting);
      const options = el('div', 'options');
      const link = el('a', 'action-link primary', '保存画作');
      link.href = demo && !live ? window.BearShopDemoDownloads[flow.demoResult(view.style.id)] : result;
      link.download = '小熊画店-画作.' + (demo && !live ? 'webp' : 'png');
      controls.append(art);
      if (live) {
        link.classList.add('result-save');
        const caption = el('p', 'style-caption', `这次的画风 · ${styleName}`);
        caption.dataset.focus = '';
        caption.tabIndex = -1;
        controls.append(caption);
        if (ticket) {
          options.append(button('换种风格', 'secondary', () => paintLive()), button('我自己选', 'secondary', openLibrary));
          controls.append(options);
        }
        controls.append(link, button('换一张照片', 'text-button', reset));
        repairPanel();
      } else {
        options.append(button('再画一张', 'secondary', reset), link);
        controls.append(options);
      }
    } else {
      const wait = el('div', 'waiting');
      if (live && state === 'walking') dialogue.textContent = '我去后屋啦！';
      if (state === 'drawing') wait.append(el('div', '', '听，刷刷刷……'));
      if (live && state === 'drawing') wait.append(el('p', 'note', '正在真实转绘，完成后小熊会开门。'));
      const dots = el('div', 'dots');
      dots.setAttribute('aria-hidden', 'true');
      dots.append(el('span'), el('span'), el('span'));
      wait.append(dots);
      controls.append(wait);
    }
    if (focus) controls.querySelector('[data-focus], .primary')?.focus({ preventScroll: true });
  }

  function stagePhoto(file = null) {
    if (state !== 'welcome' && state !== 'photo-ready') return;
    if (photo.startsWith('blob:')) URL.revokeObjectURL(photo);
    photo = file ? URL.createObjectURL(file) : assets + 'photo.webp';
    pendingFile = file;
    demo = !file;
    error = '';
    show('photo-ready', true);
  }

  function reset(message = '') {
    turn++;
    dropTicket(ticket);
    if (photo.startsWith('blob:')) URL.revokeObjectURL(photo);
    if (result.startsWith('blob:')) URL.revokeObjectURL(result);
    if (heldScene) URL.revokeObjectURL(heldScene);
    photo = result = heldScene = ticket = styleId = styleName = '';
    retryStyle = undefined;
    pendingFile = null;
    error = typeof message === 'string' ? message : '';
    demo = false;
    styleIndex = 0;
    input.value = '';
    show('welcome', true);
  }

  async function admit(path, usingDemo) {
    if (state !== 'welcome') return;
    if (photo !== path && photo.startsWith('blob:')) URL.revokeObjectURL(photo);
    photo = path;
    demo = usingDemo;
    error = '';
    const job = ++turn;
    show('peeking');
    await delay(flow.PEEK_MS);
    if (job === turn) show('recommendation', true);
  }

  async function renderLocal(style) {
    const image = new Image();
    image.src = photo;
    await image.decode();
    const [width, height] = flow.paintingSize(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    flow.paint(canvas.getContext('2d', { willReadFrequently: true }), image, width, height, style);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not render local painting');
    return URL.createObjectURL(blob);
  }

  async function renderDelivery(art, style) {
    const layers = await holdAssets;
    if (!layers) return '';
    try {
      // File:// bundled art would taint a canvas; use the embedded copy for
      // the offline sample only. Real and local custom results are blobs.
      const source = demo && !live ? window.BearShopDemoDownloads[flow.demoResult(style)] : art;
      const image = await loadImage(source);
      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 375;
      flow.renderHeldPainting(canvas.getContext('2d', { willReadFrequently: true }), image, ...layers);
      const sceneBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      return sceneBlob ? URL.createObjectURL(sceneBlob) : '';
    } catch { return ''; }
  }

  const delay = (duration) => new Promise((resolve) => setTimeout(resolve, duration));
  function present(art, composition) {
    if (result.startsWith('blob:')) URL.revokeObjectURL(result);
    if (heldScene) URL.revokeObjectURL(heldScene);
    result = art;
    heldScene = composition;
    show(live ? 'ready' : 'delivery', true);
  }

  async function receivePainting() {
    if (state !== 'ready') return;
    const job = turn;
    show('receiving');
    await motion('receive');
    if (job === turn && state === 'receiving') show('delivery', true);
  }

  async function stageEntrance(job, sending, upload) {
    if (sending) {
      await Promise.all([motion('send'), upload]);
      if (job !== turn || state !== 'sending') return;
      show('received');
      await motion('receipt');
      if (job !== turn || state !== 'received') return;
    }
    show('walking');
    await motion('walk');
    if (job === turn && state === 'walking') {
      show('drawing');
      await motion('lamp');
    }
  }

  async function uploadPhoto(job) {
    const body = new FormData();
    if (demo) body.set('sample', 'cat');
    else body.set('photo', pendingFile);
    const received = await shopRequest('photo', { method: 'POST', body }).then((response) => response.json());
    if (job !== turn) { dropTicket(received.ticket); return; }
    if (!received.ticket) throw new Error('没收到这张照片，请重试。');
    ticket = received.ticket;
    pendingFile = null;
  }

  function requestPainting(picked) {
    return shopRequest('paint', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, ...(picked === undefined ? {} : { styleId: picked }) }),
    });
  }

  async function paintLive(picked, sending = false) {
    if (sending ? state !== 'photo-ready' : !ticket || !['delivery', 'library', 'failed'].includes(state)) return;
    const job = ++turn;
    retryStyle = picked;
    error = '';
    if (sending) show('sending');
    // Upload, then start the edit as soon as the ticket arrives; the
    // choreography only gates when the completed painting can be shown.
    let art = '', composition = '';
    try {
      const upload = sending ? uploadPhoto(job) : Promise.resolve();
      const [response] = await Promise.all([
        upload.then(() => job === turn ? requestPainting(picked) : null),
        stageEntrance(job, sending, upload),
      ]);
      if (job !== turn || !response) return;
      const chosen = response.headers.get('X-Bear-Style-Id');
      const name = response.headers.get('X-Bear-Style-Name');
      if (!chosen || !name) throw new Error('小熊没收到完整的画作，请重试。');
      const nextStyleId = decodeURIComponent(chosen);
      const nextStyleName = decodeURIComponent(name);
      art = URL.createObjectURL(await response.blob());
      composition = await renderDelivery(art);
      if (job === turn) {
        show('returning');
        await motion('return');
      }
      if (job !== turn) {
        URL.revokeObjectURL(art);
        if (composition) URL.revokeObjectURL(composition);
        return;
      }
      styleId = nextStyleId;
      styleName = nextStyleName;
      present(art, composition);
    } catch (problem) {
      if (art) URL.revokeObjectURL(art);
      if (composition) URL.revokeObjectURL(composition);
      if (job !== turn) return;
      ++turn; // Cancel any unfinished entrance timeline after an error.
      if (problem.status === 410) ticket = '';
      error = problem.message;
      show(result ? 'delivery' : sending && (pendingFile || demo) && !ticket && problem.status !== 410 ? 'photo-ready' : 'failed', true);
    }
  }

  async function confirm() {
    if (live || state !== 'recommendation') return;
    const job = turn;
    const style = flow.STYLES[styleIndex].id;
    show('walking');
    await delay(flow.WALK_MS);
    if (turn !== job) return;
    show('drawing');
    try {
      const [art] = await Promise.all([demo ? assets + flow.demoResult(style) : renderLocal(style), delay(flow.PAINT_MS)]);
      const composition = await renderDelivery(art, style);
      if (turn !== job) {
        if (art.startsWith('blob:')) URL.revokeObjectURL(art);
        if (composition) URL.revokeObjectURL(composition);
        return;
      }
      present(art, composition);
    } catch (problem) {
      if (turn === job) {
        error = '这张照片没画成，换一张试试？';
        show('recommendation', true);
      }
    }
  }

  input.addEventListener('change', async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    if (live) return stagePhoto(file);
    if (state !== 'welcome') return;
    const path = URL.createObjectURL(file);
    try {
      const check = new Image();
      check.src = path;
      await check.decode();
      if (state === 'welcome') admit(path, false);
      else URL.revokeObjectURL(path);
    } catch {
      URL.revokeObjectURL(path);
      if (state === 'welcome') { error = '这张照片打不开，试试 JPG、PNG 或 WebP。'; show('welcome', true); }
    }
  });

  if (live) window.addEventListener('pagehide', (event) => { if (!event.persisted) dropTicket(ticket); });
  show('welcome');
})();
